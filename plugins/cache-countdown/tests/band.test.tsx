import { expect, test } from 'claude-code/testing'

const AT = 1_800_000_000_000
const MIN = 60_000

const band = (surface: 'desktop' | 'terminal') =>
  ({
    plugin: 'cache-countdown',
    component: 'AbovePrompt',
    surface,
    props: { hasSurvey: false },
  }) as any

const seed = (on: any, minutesLater: number, ttl: '1h' | '5m' = '1h') => {
  on('state.get', (_: unknown, e: any) => ({
    value: {
      value:
        e.key === 'last'
          ? { at: AT, ttl, contextTokens: 160_000 }
          : e.key === 'now'
            ? AT + minutesLater * MIN
            : null,
      version: 1,
    },
  }))
  on('clock.now', () => ({ value: AT + minutesLater * MIN }))
  on('ui.render', ($: any, e: any) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
}

test('no band while the 1h cache has more than 5 minutes', async ($, on) => {
  seed(on, 30)
  const ui = await $.ui.mount(band('desktop'))
  expect((await ui.find({ type: 'Text' }))?.text).toBe('engine')
  await ui.unmount()
})

test('band with the summary button 5 minutes before expiry', async ($, on) => {
  seed(on, 56)
  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount(band(surface))
    expect((await ui.find({ type: 'Text', text: /expires in 4:00/ }))?.text).toMatch(/160K tokens/)
    expect(await ui.find({ type: 'Button', key: 'summary' })).toBeTruthy()
    await ui.unmount()
  }
})

test('the 5-minute cache warns 1 minute ahead', async ($, on) => {
  seed(on, 4.5, '5m')
  const ui = await $.ui.mount(band('desktop'))
  expect((await ui.find({ type: 'Text', text: /expires in 0:30/ }))).toBeTruthy()
  await ui.unmount()
})

test('after expiry the band says so', async ($, on) => {
  seed(on, 75)
  const ui = await $.ui.mount(band('desktop'))
  expect((await ui.find({ type: 'Text', text: /expired 15m ago/ }))).toBeTruthy()
  await ui.unmount()
})

test('a saved handoff on a warm cache shows no band', async ($, on) => {
  on('state.get', (_: unknown, e: any) => ({
    value: {
      value:
        e.key === 'last'
          ? { at: AT, ttl: '1h', contextTokens: 160_000 }
          : e.key === 'handoffPath'
            ? '/home/me/.claude/handoffs/-repo/h.md'
            : null,
      version: 1,
    },
  }))
  on('clock.now', () => ({ value: AT + 30 * MIN }))
  on('ui.render', ($: any, e: any) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  const ui = await $.ui.mount(band('desktop'))
  expect((await ui.find({ type: 'Text' }))?.text).toBe('engine')
  await ui.unmount()
})

// Mounts the band 72 minutes after a 390K-token request, over the given state.
const coldBand = async ($: any, on: any, extra: Record<string, unknown>) => {
  const state: Record<string, unknown> = {
    last: { at: AT, ttl: '1h', contextTokens: 390_000 },
    now: AT + 72 * MIN,
    inputUsdPerToken: 5 / 1_000_000,
    cacheReadX: 0.05,
    ...extra,
  }
  on('state.get', (_: unknown, e: any) => ({ value: { value: state[e.key] ?? null, version: 1 } }))
  on('clock.now', () => ({ value: AT + 72 * MIN }))
  on('ui.render', ($: any, e: any) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  const ui = await $.ui.mount(band('desktop'))
  const text = (await ui.find({ type: 'Text', text: /expired/ }))?.text ?? ''
  await ui.unmount()
  return text
}

test('a cold band sizes the new session from setup and the handoff, not the conversation', async ($, on) => {
  const text = await coldBand($, on, {
    handoffPath: '/home/me/.claude/handoffs/-repo/h.md',
    handoffAt: AT - 10 * MIN,
    turnsSinceHandoff: 0,
    setupTokens: 51_000,
    handoffTokens: 3_200,
  })
  expect(text).toMatch(/handoff \(~3K tokens\) from/)
  expect(text).toMatch(/New session \(~54K tokens: ~51K setup \+ ~3K handoff\): ~\$0\.54 now instead of ~\$3\.90/)
})

test('a measured first request sizes the new session ahead of the breakdown', async ($, on) => {
  const text = await coldBand($, on, { startTokens: 58_000, setupTokens: 51_000 })
  expect(text).toMatch(/New session \(~60K tokens: ~58K setup \+ about ~2K handoff\)/)
})
