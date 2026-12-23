import { expect, test } from 'claude-code/testing'

const AT = 1_800_000_000_000
const MIN = 60_000

const setup = (
  on: any,
  minutesLater: number,
  answer: string,
  extra: Record<string, unknown> = {},
  session: Record<string, unknown> = { sessionId: 'local_old', title: 'Cache mod', cwd: '/repo', originCwd: '/repo' },
) => {
  const asked: string[] = []
  const tools: { tool: string; [k: string]: unknown }[] = []
  let entered = false
  const state: Record<string, unknown> = {
    last: { at: AT, ttl: '1h', contextTokens: 330_000 },
    inputUsdPerToken: 5 / 1_000_000,
    ...extra,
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
  on('clock.now', () => ({ value: AT + minutesLater * MIN }))
  on('ui.toast', () => ({ value: undefined }))
  on('env.get', (_: unknown, e: any) => ({ value: e.name === 'HOME' ? '/home/me' : undefined }))
  on('fs.read', (_: unknown, e: any) => {
    if (e.path === '/home/me/.claude.json') {
      if (extra.globalConfig === undefined) throw new Error('ENOENT')
      return { value: JSON.stringify(extra.globalConfig) }
    }
    return { value: '# Handoff\n## Goal\nKeep going with the cache mod and its tests.' }
  })
  on('tool.call', (_: unknown, e: any) => {
    if (e.tool === 'AskUserQuestion') {
      const q = e.questions[0].question
      asked.push(q)
      return { result: { questions: e.questions, answers: { [q]: answer } } }
    }
    tools.push(e)
    if (e.tool === 'mcp__ccd_session_mgmt__get_session') {
      return { result: {}, text: JSON.stringify(session) }
    }
    if (e.tool === 'mcp__ccd_session__start_session') {
      if (extra.startRefused) return { result: {}, text: "Start sessions only on the user's own words." }
      return { result: {}, text: 'Started session local_new123 ("Cache mod").' }
    }
    return { result: {}, text: 'ok' }
  })
  on('prompt.submit', (_: unknown, e: any) => {
    entered = true
    return { text: e.text }
  })

  return { asked, tools, wasEntered: () => entered }
}

const typed = { text: 'next step please', wait: false, origin: { kind: 'composer' } } as any

test('a warm cache sends without asking', async ($, on) => {
  const s = setup(on, 30, 'Cancel')
  await $.prompt.submit(typed)
  expect(s.asked.length).toBe(0)
  expect(s.wasEntered()).toBe(true)
})

test('a cold cache asks with the estimated cost, and Cancel drops the message', async ($, on) => {
  const s = setup(on, 75, 'Cancel')
  const r: any = await $.prompt.submit(typed)
  expect(s.asked[0]).toMatch(/~330K tokens uncached \(about \$3\.30 API-equivalent\)/)
  expect(r.drop).toMatch(/Not sent/)
  expect(s.wasEntered()).toBe(false)
})

test('an older handoff is offered with its age, and the savings are shown', async ($, on) => {
  const s = setup(on, 75, 'Cancel', {
    handoffPath: '/home/me/.claude/handoffs/-repo/h.md',
    handoffAt: AT - 120 * MIN,
    turnsSinceHandoff: 1,
  })
  await $.prompt.submit(typed)
  expect(s.asked[0]).toMatch(/handoff from 3h 15m ago \(1 message since\) is available/)
  // here: 330K at 2x of $5/M = $3.30; new: (40K + 1.5K) at 2x = $0.415
  expect(s.asked[0]).toMatch(/New session \(~42K tokens: ~40K setup \+ ~2K handoff\): ~\$0\.42 now instead of ~\$3\.30/)
})

test('without a handoff it offers a Sonnet-written one, priced at Sonnet rates', async ($, on) => {
  const s = setup(on, 75, 'Cancel')
  await $.prompt.submit(typed)
  expect(s.asked[0]).toMatch(/Sonnet can write one from the transcript/)
  // Sonnet reads 330K at $2/M = $0.66, plus the new session's (40K + 1.5K) at 2x of $5/M = $0.415
  expect(s.asked[0]).toMatch(/~\$1\.0[78] now instead of ~\$3\.30/)
})

test('with the guard turned off a cold cache sends without asking', { options: { coldCacheGuard: false } }, async ($, on) => {
  const s = setup(on, 75, 'Cancel')
  await $.prompt.submit(typed)
  expect(s.asked.length).toBe(0)
  expect(s.wasEntered()).toBe(true)
})

test('Send here anyway passes the message on', async ($, on) => {
  const s = setup(on, 75, 'Send here anyway')
  await $.prompt.submit(typed)
  expect(s.wasEntered()).toBe(true)
})

test('in a plain folder the new session opens the same folder, is detached, and nothing is archived', async ($, on) => {
  const s = setup(on, 75, 'New session from handoff (3h 15m old)', {
    handoffPath: '/home/me/.claude/handoffs/-repo/h.md',
    handoffAt: AT - 120 * MIN,
    turnsSinceHandoff: 1,
  })
  const r: any = await $.prompt.submit(typed)
  const start = s.tools.find(t => t.tool === 'mcp__ccd_session__start_session')!
  expect(String(start.prompt)).toMatch(/^next step please/)
  expect(String(start.prompt)).toMatch(/Continues session local_old in `\/repo`/)
  expect(String(start.background)).toMatch(/# Handoff/)
  expect(start.use_worktree).toBeUndefined()
  expect(s.tools.find(t => t.tool === 'mcp__ccd_session_mgmt__detach_session')?.session_id).toBe('local_new123')
  expect(s.tools.some(t => t.tool === 'mcp__ccd_session_mgmt__archive_session')).toBe(false)
  expect(r.drop).toMatch(/Started local_new123 in the same folder/)
  expect(s.wasEntered()).toBe(false)
  const titled = s.tools.find(t => t.tool === 'mcp__ccd_session_mgmt__set_session_title')
  expect(titled?.title).toBe('↪️ Cache mod')
})

test('in a worktree the new session joins the same worktree and stays linked', async ($, on) => {
  const s = setup(
    on,
    75,
    'New session from handoff (3h 15m old)',
    { handoffPath: '/home/me/.claude/handoffs/-repo--claude-worktrees-x/h.md', handoffAt: AT - 120 * MIN, turnsSinceHandoff: 1 },
    { sessionId: 'local_old', title: 'Cache mod', cwd: '/repo/.claude/worktrees/x', originCwd: '/repo', branch: 'feat/x' },
  )
  const r: any = await $.prompt.submit(typed)
  const start = s.tools.find(t => t.tool === 'mcp__ccd_session__start_session')!
  expect(start.use_worktree).toBe(false)
  expect(String(start.prompt)).toMatch(/on branch `feat\/x`/)
  expect(s.tools.some(t => t.tool === 'mcp__ccd_session_mgmt__detach_session')).toBe(false)
  expect(s.tools.some(t => t.tool === 'mcp__ccd_session_mgmt__archive_session')).toBe(false)
  expect(r.drop).toMatch(/on this session's worktree/)
})

test('a plugin-sent prompt is never held', async ($, on) => {
  const s = setup(on, 75, 'Cancel')
  await $.prompt.submit({ ...typed, origin: { kind: 'scheduled-trigger' } })
  expect(s.asked.length).toBe(0)
  expect(s.wasEntered()).toBe(true)
})

test('a start the app refuses keeps the message instead of losing it', async ($, on) => {
  const s = setup(on, 75, 'New session from handoff (3h 15m old)', {
    handoffPath: '/home/me/.claude/handoffs/-repo/h.md',
    handoffAt: AT - 120 * MIN,
    turnsSinceHandoff: 1,
    startRefused: true,
  })
  const r: any = await $.prompt.submit(typed)
  expect(r.drop).toMatch(/still in the prompt history/)
})

const fromHandoff = { handoffPath: '/home/me/.claude/handoffs/-repo/h.md', handoffAt: AT - 120 * MIN, turnsSinceHandoff: 1 }

test('an untrusted folder starts no session and says how to trust it', async ($, on) => {
  const s = setup(on, 75, 'New session from handoff (3h 15m old)', {
    ...fromHandoff,
    globalConfig: { projects: { '/repo': { hasTrustDialogAccepted: false }, '/repo/.claude/worktrees/y': { hasTrustDialogAccepted: true } } },
  })
  const r: any = await $.prompt.submit(typed)
  expect(s.tools.some(t => t.tool === 'mcp__ccd_session__start_session')).toBe(false)
  expect(r.drop).toMatch(/still in the prompt history/)
  expect(s.wasEntered()).toBe(false)
})

test('a folder under a trusted one starts the session', async ($, on) => {
  const s = setup(
    on,
    75,
    'New session from handoff (3h 15m old)',
    { ...fromHandoff, globalConfig: { projects: { '/repo': { hasTrustDialogAccepted: true } } } },
    { sessionId: 'local_old', title: 'Cache mod', cwd: '/repo/.claude/worktrees/x', originCwd: '/repo', branch: 'feat/x' },
  )
  const r: any = await $.prompt.submit(typed)
  expect(s.tools.some(t => t.tool === 'mcp__ccd_session__start_session')).toBe(true)
  expect(r.drop).toMatch(/on this session's worktree/)
})
