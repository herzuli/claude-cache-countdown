import { expect, test } from 'claude-code/testing'

const AT = 1_800_000_000_000
const MIN = 60_000

const setup = (on: any, minutesLater: number, firesTimers = true) => {
  const statuses: string[] = []
  const timers: number[] = []
  const writes: { path: string; text: string }[] = []
  const titles: string[] = []
  let title = 'Reduce token usage'
  const state: Record<string, unknown> = {
    last: { at: AT, ttl: '1h', contextTokens: 160_000 },
  }

  const versions: Record<string, number> = {}
  on('state.get', (_: unknown, e: any) => ({
    value: { value: state[e.key] ?? null, version: versions[e.key] ?? 0 },
  }))
  on('state.set', (_: unknown, e: any) => {
    const v = versions[e.key] ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== v) return { value: { isSet: false, version: v } }
    state[e.key] = e.value
    versions[e.key] = v + 1
    return { value: { isSet: true, version: v + 1 } }
  })
  on('ui.log', () => ({ value: undefined }))
  on('clock.now', () => ({ value: AT + minutesLater * MIN }))
  on('clock.after', (_: unknown, e: any) => {
    timers.push(e.ms)
    return firesTimers ? { value: {} } : new Promise(() => {}) // at once, or never
  })
  on('clock.every', () => new Promise(() => {})) // never ticks
  on('ui.status', (_: unknown, e: any) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', () => ({ value: undefined }))
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('env.get', (_: unknown, e: any) => ({ value: e.name === 'HOME' ? '/home/me' : undefined }))
  on('session.id', () => ({ value: 'abcdef1234567890' }))
  on('session.surfaces', () => ({ value: ['desktop'] }))
  on('ui.notify', () => ({ value: { isSent: true, channel: 'client' } }))
  const models: string[] = []
  on('session.messages', () => ({
    value: [
      { role: 'user', content: 'Build the cache mod' },
      { role: 'assistant', content: [{ type: 'text', text: 'Done, tests pass.' }] },
    ],
  }))
  on('session.usage', () => ({ value: { startedAt: AT, context: {}, rateLimits: [], cost: { usd: 1 } } }))
  on('store.get', () => ({ value: null }))
  on('store.set', () => ({ value: undefined }))
  on('model.complete', (_: unknown, e: any) => {
    models.push(e.model)
    return {
      value: {
        isAnswered: true,
        text: '# Cache mod (Sonnet)\n## Goal\nTest.',
        usage: { input_tokens: 300, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    }
  })
  on('model.fork', () => ({
    value: {
      isAnswered: true,
      text: '# Cache mod\n## Goal\nTest.',
      usage: { input_tokens: 10, output_tokens: 50, cache_read_input_tokens: 160_000, cache_creation_input_tokens: 0 },
    },
  }))
  on('fs.write', (_: unknown, e: any) => {
    writes.push({ path: e.path, text: e.text })
    return { value: undefined }
  })
  on('tool.call', (_: unknown, e: any) => {
    if (e.tool === 'mcp__ccd_session_mgmt__get_session') {
      return { result: {}, text: JSON.stringify({ sessionId: 'x', title }) }
    }
    if (e.tool === 'mcp__ccd_session_mgmt__set_session_title') {
      title = e.title
      titles.push(e.title)
      return { result: {}, text: 'ok' }
    }
    return { result: {} }
  })

  return { writes, titles, state, models, statuses, timers }
}

test('5 minutes before expiry it writes a handoff and marks the title', async ($, on) => {
  const { writes, titles, state } = setup(on, 55.5)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await new Promise(r => setTimeout(r, 50))

  expect(writes.length).toBe(1)
  expect(writes[0]?.path).toMatch(/^\/home\/me\/\.claude\/handoffs\/-repo\/.*-abcdef12\.md$/)
  expect(writes[0]?.text).toMatch(/# Cache mod/)
  expect(titles).toEqual(['⏳ Reduce token usage', '📝 Reduce token usage'])
  expect(state.handoffPath).toBe(writes[0]?.path)
})

test('a timer that slept past its moment writes nothing and marks the title cold', async ($, on) => {
  const { writes, titles } = setup(on, 70)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await new Promise(r => setTimeout(r, 50))

  expect(writes.length).toBe(0)
  expect(titles).toEqual(['❄️ Reduce token usage'])
})

test('once the cache is cold, /handoff has Sonnet write it from the transcript', async ($, on) => {
  const { writes, models } = setup(on, 75)
  on('command.register', () => ({ value: { command: 'handoff' } }))
  on('command.run', () => ({ text: '' }))
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await new Promise(r => setTimeout(r, 50))
  await $.command.run({ command: 'handoff', args: '' } as any)

  expect(models).toEqual(['sonnet'])
  expect(writes.at(-1)?.text).toMatch(/# Cache mod \(Sonnet\)/)
})

test('after an app restart the kept countdown is shown and its window goes on', async ($, on) => {
  const { state, titles, statuses, timers } = setup(on, 30, false)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await new Promise(r => setTimeout(r, 50))

  expect(statuses.at(-1)).toBe('Prompt cache: 30m left')
  expect(timers).toEqual([25 * MIN])
  expect((state.last as any).at).toBe(AT)
  expect(titles).toEqual([])
})

test('a title renamed while the app was closed is not overwritten with the old one', async ($, on) => {
  const { state, titles } = setup(on, 70)
  Object.assign(state, { titleMark: 'cold', titleOriginal: 'Old name' })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await new Promise(r => setTimeout(r, 50))

  expect(titles).toEqual(['❄️ Reduce token usage'])
})
