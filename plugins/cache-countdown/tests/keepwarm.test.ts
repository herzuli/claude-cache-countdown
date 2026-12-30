import { expect, test } from 'claude-code/testing'

const AT = 1_800_000_000_000
const MIN = 60_000

type Opts = {
  minutesLater: number
  ttl?: '1h' | '5m'
  state?: Record<string, unknown>
  /** How many timers fire (at once); later ones never do. */
  fires?: number
  fork?: { read: number; wrote: number } | 'fail'
}

const setup = (on: any, o: Opts) => {
  const forks: string[] = []
  let ledger: any = null
  let timers = 0
  const state: Record<string, unknown> = {
    last: { at: AT, ttl: o.ttl ?? '1h', contextTokens: 350_000 },
    inputUsdPerToken: 4 / 1_000_000,
    cacheReadX: 0.05,
    handoffPath: '/home/me/.claude/handoffs/-repo/h.md',
    handoffAt: AT,
    turnsSinceHandoff: 0,
    ...o.state,
  }
  const versions: Record<string, number> = {}
  let usd = 10

  on('state.get', (_: unknown, e: any) => ({ value: { value: state[e.key] ?? null, version: versions[e.key] ?? 0 } }))
  on('state.set', (_: unknown, e: any) => {
    const v = versions[e.key] ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== v) return { value: { isSet: false, version: v } }
    state[e.key] = e.value
    versions[e.key] = v + 1
    return { value: { isSet: true, version: v + 1 } }
  })
  on('clock.now', () => ({ value: AT + o.minutesLater * MIN }))
  // By default the first timer fires at once; later ones never, so a renewal does not loop.
  on('clock.after', () => (timers++ < (o.fires ?? 1) ? { value: {} } : new Promise(() => {})))
  on('clock.every', () => new Promise(() => {}))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('ui.notify', () => ({ value: { isSent: true, channel: 'client' } }))
  on('session.surfaces', () => ({ value: ['desktop'] }))
  on('session.usage', () => ({ value: { startedAt: AT, context: {}, rateLimits: [], cost: { usd } } }))
  on('store.get', (_: unknown, e: any) => ({ value: e.key === 'ledger' ? ledger : undefined }))
  on('store.set', (_: unknown, e: any) => {
    if (e.key === 'ledger') ledger = e.value
    return { value: undefined }
  })
  on('tool.call', (_: unknown, e: any) => {
    if (e.tool === 'mcp__ccd_session_mgmt__get_session') return { result: {}, text: JSON.stringify({ title: 'Cache mod' }) }
    return { result: {}, text: 'ok' }
  })
  on('model.fork', (_: unknown, e: any) => {
    forks.push(e.prompt)
    usd += 0.07
    if (o.fork === 'fail') return { value: { isAnswered: false, reason: 'api-error' } }
    const f = o.fork ?? { read: 350_000, wrote: 20 }
    return {
      value: {
        isAnswered: true,
        text: 'OK',
        usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: f.read, cache_creation_input_tokens: f.wrote },
      },
    }
  })
  on('command.register', (_: unknown, e: any) => ({ value: { command: e.name } }))
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))

  return { forks, state, ledger: () => ledger }
}

const run = ($: any, args: string) => $.command.run({ command: 'keepwarm', args } as any)
const settle = () => new Promise(r => setTimeout(r, 50))

test('on the 5-minute cache /keepwarm does nothing and says why', async ($, on) => {
  const s = setup(on, { minutesLater: 2, ttl: '5m' })
  const r: any = await run($, '3h')
  expect(r.text).toMatch(/5-minute cache \(overage\)/)
  expect(s.state.keepWarm ?? null).toBeNull()
  expect(s.forks.length).toBe(0)
})

test('a renewal reads the cache, renews it from that moment and is counted', async ($, on) => {
  const s = setup(on, { minutesLater: 59 })
  const r: any = await run($, '3h')
  await settle()
  expect(r.text).toMatch(/Keeping the cache warm until/)
  expect(s.forks).toEqual(['Reply with OK and nothing else.'])
  expect((s.state.last as any).at).toBe(AT + 59 * MIN)
  expect((s.state.keepWarm as any).pings).toBe(1)
  expect(s.ledger().pings).toBe(1)
})

test('a renewal that finds the cache gone stops keep-warm', async ($, on) => {
  const s = setup(on, { minutesLater: 59, fork: { read: 0, wrote: 350_000 } })
  await run($, '3h')
  await settle()
  expect(s.state.keepWarm ?? null).toBeNull()
  expect(String(s.state.skipNote)).toMatch(/cache had already expired/)
})

test('a timer that fires after expiry (lid closed) sends nothing and stops', async ($, on) => {
  // The timer was due at minute 59; the Mac woke at minute 61.
  const s = setup(on, { minutesLater: 61, state: { keepWarm: { until: AT + 600 * MIN, pings: 1, spentUsd: 0.07, budgetUsd: 2.5 } } })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await settle()
  expect(s.forks.length).toBe(0)
  expect(s.state.keepWarm ?? null).toBeNull()
  expect(String(s.state.skipNote)).toMatch(/computer was asleep or Claude was closed/)
})

test('renewals stop once they cost about one full re-send', async ($, on) => {
  const s = setup(on, { minutesLater: 59, state: { keepWarm: { until: AT + 6000 * MIN, pings: 36, spentUsd: 2.6, budgetUsd: 2.52 } } })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await settle()
  expect(s.forks.length).toBe(0)
  expect(String(s.state.skipNote)).toMatch(/about one full re-send/)
})

test('a long window is capped at the break-even point', async ($, on) => {
  const s = setup(on, { minutesLater: 10, state: { turnsSinceHandoff: 3 } })
  const r: any = await run($, '100h')
  // 350K: re-send 350K x $8/M = $2.80; renewal 350K x $0.20/M = $0.07; 90% budget = 36 renewals
  expect(r.text).toMatch(/capped/)
  expect(Math.round((s.state.keepWarm as any).budgetUsd * 100)).toBe(252)
})

test('/keepwarm off ends the window', async ($, on) => {
  const s = setup(on, { minutesLater: 20, state: { keepWarm: { until: AT + 600 * MIN, pings: 2, spentUsd: 0.14, budgetUsd: 2.5 } } })
  const r: any = await run($, 'off')
  expect(r.text).toMatch(/Keep-warm off\. 2 renewals cost \$0\.14/)
  expect(s.state.keepWarm ?? null).toBeNull()
})

test('an unknown argument changes nothing', async ($, on) => {
  const s = setup(on, { minutesLater: 20 })
  const r: any = await run($, 'tomorrow-ish')
  expect(r.text).toMatch(/didn't understand/)
  expect(s.state.keepWarm ?? null).toBeNull()
})

test('the title follows state: keep-warm outranks the handoff mark, and stopping it falls back to 📝', async ($, on) => {
  const s = setup(on, { minutesLater: 20 })
  await run($, '3h')
  expect(s.state.titleMark).toBe('warm')
  await run($, 'off')
  expect(s.state.titleMark).toBe('handoff')
})

test('keep-warm without a handoff ends when the app reopens after expiry', async ($, on) => {
  const s = setup(on, {
    minutesLater: 90,
    fires: 2, // the late warning, then the renewal it hands over to
    state: { handoffPath: null, keepWarm: { until: AT + 600 * MIN, pings: 0, spentUsd: 0, budgetUsd: 2.5 } },
  })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await settle()
  expect(s.forks.length).toBe(0)
  expect(s.state.keepWarm ?? null).toBeNull()
  expect(String(s.state.skipNote)).toMatch(/Claude was closed/)
})
