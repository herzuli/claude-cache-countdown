import { expect, test } from 'claude-code/testing'

const AT = 1_800_000_000_000
const MIN = 60_000
const DAY = 24 * 60 * MIN

type Opts = { slowFirstSave?: boolean; savedMeanwhile?: Record<string, any>; minutesLater: number; id?: string; store: Record<string, any>; state?: Record<string, unknown> }

// One process: its own `$.state`, over a store that outlives it.
const start = (on: any, o: Opts) => {
  const state: Record<string, unknown> = { ...o.state }
  const versions: Record<string, number> = {}
  const asked: string[] = []
  const titles: string[] = []
  const status: (string | undefined)[] = []
  const forks: string[] = []

  on('state.get', (_: unknown, e: any) => ({ value: { value: state[e.key], version: versions[e.key] ?? 0 } }))
  on('state.set', (_: unknown, e: any) => {
    state[e.key] = e.value
    versions[e.key] = (versions[e.key] ?? 0) + 1
    return { value: { isSet: true, version: versions[e.key] } }
  })
  const storeVersions: Record<string, number> = {}
  on('store.get', (_: unknown, e: any) => {
    if (!e.isVersioned) return { value: o.store[e.key] }
    const held = { value: o.store[e.key], version: storeVersions[e.key] ?? 1 }
    // Another process saves this session right after it was read.
    if (o.savedMeanwhile?.[e.key]) {
      o.store[e.key] = o.savedMeanwhile[e.key]
      storeVersions[e.key] = held.version + 1
    }
    return held
  })
  let saves = 0
  on('store.set', async (_: unknown, e: any) => {
    if (o.slowFirstSave && saves++ === 0) await new Promise(r => setTimeout(r, 100))
    o.store[e.key] = JSON.parse(JSON.stringify(e.value))
    return { value: undefined }
  })
  on('store.delete', (_: unknown, e: any) => {
    const version = storeVersions[e.key] ?? 1
    if (e.ifVersion !== undefined && e.ifVersion !== version) return { value: { isDeleted: false, version } }
    delete o.store[e.key]
    return { value: { isDeleted: true, version: 0 } }
  })
  on('store.keys', () => ({ value: Object.keys(o.store) }))
  on('session.id', () => ({ value: o.id ?? 'a' }))
  on('session.surfaces', () => ({ value: ['desktop'] }))
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('clock.now', () => ({ value: AT + o.minutesLater * MIN }))
  on('clock.every', () => new Promise(() => {}))
  on('clock.after', (_: unknown, e: any) => (e.ms > 0 ? new Promise(() => {}) : { value: {} }))
  on('command.register', (_: unknown, e: any) => ({ value: { command: e.name } }))
  on('model.fork', (_: unknown, e: any) => {
    forks.push(e.prompt)
    return { value: { isAnswered: false, reason: 'api-error' } }
  })
  on('ui.status', (_: unknown, e: any) => {
    status.push(e.text)
    return { value: undefined }
  })
  for (const quiet of ['ui.toast', 'ui.log', 'ui.notify'] as const) on(quiet, () => ({ value: undefined }))
  on('tool.call', (_: unknown, e: any) => {
    if (e.tool === 'AskUserQuestion') {
      const q = e.questions[0].question
      asked.push(q)
      return { result: { questions: e.questions, answers: { [q]: 'Cancel' } } }
    }
    if (e.tool === 'mcp__ccd_session_mgmt__set_session_title') titles.push(e.title)
    return { result: {}, text: JSON.stringify({ title: 'Cache mod' }) }
  })
  on('prompt.submit', (_: unknown, e: any) => ({ text: e.text }))
  return { state, asked, titles, status, forks }
}

const begin = async ($: any) => {
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await new Promise(r => setTimeout(r, 50))
}
const typed = { text: 'next step please', wait: false, origin: { kind: 'composer' } } as any

const saved = (over: Record<string, unknown> = {}) => ({
  usedAt: AT,
  last: { at: AT, ttl: '1h', contextTokens: 330_000 },
  dismissedAt: null,
  moved: false,
  handoffPath: '/repo/.claude/handoffs/h.md',
  handoffAt: AT,
  turnsSinceHandoff: 0,
  skipNote: null,
  cacheReadX: 0.05,
  continuedFromTokens: null,
  startTokens: null,
  setupTokens: null,
  handoffTokens: 1_000,
  keepWarm: null,
  titleOriginal: 'Cache mod',
  titleMark: 'handoff',
  inputUsdPerToken: 5 / 1_000_000,
  ...over,
})

test('a session saves its window and handoff under its own id', async ($, on) => {
  const store: Record<string, any> = {}
  const { last, handoffPath } = saved()
  start(on, { minutesLater: 20, store, state: { last, handoffPath, turnsSinceHandoff: 0 } })
  await begin($)
  expect(store['session:a'].last).toEqual(last)
  expect(store['session:a'].handoffPath).toBe(handoffPath)
  expect(store['session:a'].titleMark).toBe('handoff')
})

test('after a restart the countdown goes on from the last request', async ($, on) => {
  const s = start(on, { minutesLater: 20, store: { 'session:a': saved() } })
  await begin($)
  expect(s.status.at(-1)).toMatch(/40m left · handoff saved/)
})

test('after a restart into a cold cache the next message is still held', async ($, on) => {
  const s = start(on, { minutesLater: 400, store: { 'session:a': saved() } })
  await begin($)
  const r: any = await $.prompt.submit(typed)
  expect(s.asked[0]).toMatch(/~330K tokens uncached \(about \$3\.30/)
  expect(r.drop).toMatch(/Not sent/)
})

test('a restart after the warning was missed writes no handoff and says why', async ($, on) => {
  const s = start(on, {
    minutesLater: 400,
    store: { 'session:a': saved({ handoffPath: null, handoffAt: null, titleMark: null, titleOriginal: null }) },
  })
  await begin($)
  expect(s.forks.length).toBe(0)
  expect(String(s.state.skipNote)).toMatch(/Claude was closed/)
})

test('the unmarked title is known after a restart, so marks do not stack', async ($, on) => {
  const s = start(on, { minutesLater: 400, store: { 'session:a': saved({ turnsSinceHandoff: 1 }) } })
  await begin($)
  expect(s.titles.at(-1)).toBe('❄️ Cache mod')
})

test('another session, such as a fork, takes nothing over', async ($, on) => {
  const s = start(on, { minutesLater: 20, id: 'b', store: { 'session:a': saved() } })
  await begin($)
  expect(s.state.last ?? null).toBeNull()
  expect(s.titles.length).toBe(0)
})

test('a reload keeps its live state over the saved copy', async ($, on) => {
  const live = { at: AT + 10 * MIN, ttl: '1h', contextTokens: 340_000 }
  const s = start(on, { minutesLater: 20, store: { 'session:a': saved() }, state: { last: live } })
  await begin($)
  expect(s.state.last).toEqual(live)
})

test('sessions unused for 30 days leave the store, the ledger stays', async ($, on) => {
  const last = { at: AT - 31 * DAY, ttl: '1h', contextTokens: 1 }
  const store: Record<string, any> = {
    ledger: { handoffs: 3 },
    'session:old': saved({ last, usedAt: AT - 31 * DAY }),
    // Its last request is as old, but /handoff wrote a fresh handoff there.
    'session:c': saved({ last }),
  }
  start(on, { minutesLater: 20, store })
  await begin($)
  expect(Object.keys(store).sort()).toEqual(['ledger', 'session:c'])
})

test('a session past the 30 days is not restored', async ($, on) => {
  const s = start(on, { minutesLater: 20, store: { 'session:a': saved({ usedAt: AT - 31 * DAY }) } })
  await begin($)
  expect(s.state.last ?? null).toBeNull()
})

test('a restored keep-warm without a budget sends its renewal', async ($, on) => {
  const keepWarm = { until: AT + 600 * MIN, pings: 0, spentUsd: 0, budgetUsd: null }
  const s = start(on, { minutesLater: 59, store: { 'session:a': saved({ keepWarm, titleMark: 'warm' }) } })
  await begin($)
  expect(s.forks.length).toBe(1)
})

test('keep-warm ends when a restart finds the cache expired before any handoff', async ($, on) => {
  const keepWarm = { until: AT + 600 * MIN, pings: 0, spentUsd: 0, budgetUsd: 2.5 }
  const s = start(on, {
    minutesLater: 400,
    store: { 'session:a': saved({ keepWarm, titleMark: 'warm', handoffPath: null, handoffAt: null }) },
  })
  await begin($)
  expect(s.state.keepWarm).toBeNull()
  expect(s.titles.at(-1)).toBe('❄️ Cache mod')
  expect(String(s.state.skipNote)).toMatch(/Keep-warm stopped/)
})

test('a slow save does not overwrite a newer one', async ($, on) => {
  const store: Record<string, any> = {}
  const { last, handoffPath } = saved()
  start(on, { minutesLater: 20, store, slowFirstSave: true, state: { last, handoffPath, turnsSinceHandoff: 0 } })
  const starting = $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await new Promise(r => setTimeout(r, 40)) // the first save is under way
  await $.command.run({ command: 'keepwarm', args: '3h' } as any)
  await starting
  await new Promise(r => setTimeout(r, 150))
  expect(store['session:a'].keepWarm).toBeTruthy()
})

test('cleanup leaves a session that another process saves meanwhile', async ($, on) => {
  const store: Record<string, any> = { 'session:old': saved({ usedAt: AT - 31 * DAY }) }
  start(on, { minutesLater: 20, store, savedMeanwhile: { 'session:old': saved() } })
  await begin($)
  expect(store['session:old']?.usedAt).toBe(AT)
})
