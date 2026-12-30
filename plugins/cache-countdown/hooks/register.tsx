import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { CacheLedger, CacheWindow, KeepWarm, SavedSession, TitleMark } from '../types'

const last = atom({ plugin: 'cache-countdown', key: 'last' } as const, null)
const now = atom({ plugin: 'cache-countdown', key: 'now' } as const, 0)
const dismissedAt = atom({ plugin: 'cache-countdown', key: 'dismissedAt' } as const, null)
const handoffPath = atom({ plugin: 'cache-countdown', key: 'handoffPath' } as const, null)
const titleOriginal = atom({ plugin: 'cache-countdown', key: 'titleOriginal' } as const, null)
const titleMark = atom({ plugin: 'cache-countdown', key: 'titleMark' } as const, null)
const inputUsdPerToken = atom({ plugin: 'cache-countdown', key: 'inputUsdPerToken' } as const, null)
const handoffAt = atom({ plugin: 'cache-countdown', key: 'handoffAt' } as const, null)
const turnsSinceHandoff = atom({ plugin: 'cache-countdown', key: 'turnsSinceHandoff' } as const, 0)
const skipNote = atom({ plugin: 'cache-countdown', key: 'skipNote' } as const, null)
const cacheReadX = atom({ plugin: 'cache-countdown', key: 'cacheReadX' } as const, 0.1)
const continuedFromTokens = atom({ plugin: 'cache-countdown', key: 'continuedFromTokens' } as const, null)
const keepWarm = atom({ plugin: 'cache-countdown', key: 'keepWarm' } as const, null)
const moved = atom({ plugin: 'cache-countdown', key: 'moved' } as const, false)
const setupTokens = atom({ plugin: 'cache-countdown', key: 'setupTokens' } as const, null)
const startTokens = atom({ plugin: 'cache-countdown', key: 'startTokens' } as const, null)
const handoffTokens = atom({ plugin: 'cache-countdown', key: 'handoffTokens' } as const, null)

const MINUTE = 60_000
const TTL_MS = { '1h': 60 * MINUTE, '5m': 5 * MINUTE } as const
// Act 5 minutes ahead on the 1h cache; on the 5-minute cache (overage) 1 minute ahead.
const WARN_MS = { '1h': 5 * MINUTE, '5m': 1 * MINUTE } as const
// A warning timer that fires later than this slept through its moment (laptop lid):
// the cache is likely gone, so a handoff would pay the full price it exists to avoid.
const LATE_MS = 90_000
const TICK_MS = 15_000
const NOTIFY_KEY = 'cache-expiring'
// Below this a cold send is cheap enough not to ask about.
const GUARD_MIN_TOKENS = 30_000
// Price multipliers on the base input price (Anthropic list pricing).
const CACHE_WRITE_X = { '1h': 2, '5m': 1.25 } as const
// Cache reads as a share of the input price, by model (list prices). Older
// models read at 10%; the 5.5 generation at 5%; Fable and Mythos 5.1 and 5.2 at 2.5%.
const READ_X_BY_MODEL: [RegExp, number][] = [
  [/(fable|mythos)-5-[12]/, 0.025],
  [/(opus|sonnet)-5-5/, 0.05],
]
const readXFor = (model: string) => READ_X_BY_MODEL.find(([re]) => re.test(model))?.[1] ?? 0.1
// A cold handoff goes to Sonnet: reading the transcript there costs less than
// rewriting the cache on a larger model. List input price, USD per token.
const SONNET_MODEL = 'sonnet'
const SONNET_INPUT_USD = 2 / 1_000_000
// Long tool output adds little to a handoff; keep the start of each.
const TOOL_TEXT_MAX = 1_500
const LEDGER_KEY = 'ledger'
const SESSION_KEY_PREFIX = 'session:'
// A session nobody touched for this long is dropped from the store.
const SESSION_KEEP_MS = 30 * 24 * 60 * MINUTE
const EMPTY_LEDGER: CacheLedger = {
  handoffs: 0,
  handoffUsd: 0,
  newSessions: 0,
  switchSavedUsd: 0,
  ongoingSavedUsd: 0,
  ongoingRequests: 0,
  pings: 0,
  pingUsd: 0,
  resendsAvoided: 0,
  resendAvoidedUsd: 0,
}
const OUTPUT_X = 5
// A fresh session starts with the system prompt, tools, skills and memory
// (measured from the /context breakdown); the handoff goes on top. Until a
// handoff is written, assume about this much for it.
const HANDOFF_TOKENS = 1_500
const FALLBACK_BASE_TOKENS = 40_000
// Rough characters per token, to size a handoff file.
const CHARS_PER_TOKEN = 4
const HUMAN_ORIGINS = new Set(['composer', 'bridge', 'sdk', 'unclassified'])
const MARKS: Record<TitleMark, string> = { warning: '⏳ ', handoff: '📝 ', cold: '❄️ ', warm: '🔥 ', moved: '↪️ ' }
// Keep-warm renews one minute before expiry: the latest moment that still
// lands, so each renewal buys the most time. A lifetime counts from when a
// request is sent, and a renewal sent after expiry would rewrite everything.
const PING_BEFORE_MS = 1 * MINUTE
const PING_PROMPT = 'Reply with OK and nothing else.'
// Renewals stop once they have cost this share of one full re-send.
const KEEPWARM_BUDGET_SHARE = 0.9
const DEFAULT_KEEPWARM_HOUR = 9

const HANDOFF_PROMPT = [
  'This session has been idle and its prompt cache is about to expire.',
  'Write a handoff document so a fresh session can continue the work without this conversation.',
  'Reply with the markdown document only, no preamble, under 400 words, with these sections:',
  '# <one-line title of the work>, then ## Goal, ## Status (done / in progress, with PR, branch and file references),',
  '## Decisions (and why), ## Dead ends, ## Open questions, ## Next step (the exact first thing to do).',
  'Use only what is in this conversation; write "unknown" rather than guess.',
].join(' ')

const expiresAt = (w: CacheWindow) => w.at + TTL_MS[w.ttl]
const pingAt = (w: CacheWindow) => expiresAt(w) - PING_BEFORE_MS
const warnAt = (w: CacheWindow) => expiresAt(w) - WARN_MS[w.ttl]

const clock = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s >= 10 * 60) return `${Math.round(s / 60)}m`
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

const age = (ms: number) => {
  const m = Math.max(0, Math.round(ms / MINUTE))
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  return m % 60 === 0 ? `${h}h` : `${h}h ${m % 60}m`
}

const usd = (n: number) => (n >= 10 ? `$${Math.round(n)}` : `$${n.toFixed(2)}`)

const tokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}K` : `${n}`)

const stamp = (t: number) => new Date(t).toISOString().slice(0, 16).replace(/[:T]/g, '-')

const stripMarks = (title: string) => {
  let out = title
  for (const m of Object.values(MARKS)) if (out.startsWith(m)) out = out.slice(m.length)
  return out
}

const hhmm = (t: number) => {
  const d = new Date(t)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

const statusText = (w: CacheWindow | null, t: number, hasHandoff = false, kw: KeepWarm | null = null) => {
  if (w === null) return undefined
  const left = expiresAt(w) - t
  const ttl = w.ttl === '5m' ? ' (5-min cache)' : ''
  if (left <= 0) return `Prompt cache expired ${clock(-left)} ago${ttl}`
  const saved = hasHandoff ? ' · handoff saved' : ''
  const warm = kw === null ? '' : ` · warm until ${hhmm(kw.until)} (${usd(kw.spentUsd)})`
  return `Prompt cache: ${clock(left)} left${ttl}${saved}${warm}`
}

// Module state: starts over on a reload, which re-arms from `$.state` at session.start
// (after a restart, filled from the store).
let warnTimer: Timer | null = null
let isBusy = false
let isForking = false
let handedOffFor: number | null = null
let guardOn = true

// ---- sidebar title -------------------------------------------------------

async function currentTitle($: EngineInterface): Promise<string | null> {
  return (await selfInfo($)).title
}

async function setTitle($: EngineInterface, title: string) {
  await $.tool
    .call({ tool: 'mcp__ccd_session_mgmt__set_session_title', session_id: 'self', title } as any)
    .catch(() => undefined)
}

// The mark the title should carry, from the session's state alone, highest
// first: continued elsewhere, kept warm, handoff written, cache cold, cache
// about to expire. None while a turn runs: someone is here.
function wantedMark(
  w: CacheWindow | null,
  t: number,
  o: { isBusy: boolean; isMoved: boolean; isWarm: boolean; hasHandoff: boolean },
): TitleMark | null {
  if (o.isBusy) return null
  if (o.isMoved) return 'moved'
  if (o.isWarm) return 'warm'
  if (o.hasHandoff) return 'handoff'
  if (w === null) return null
  if (t >= expiresAt(w)) return 'cold'
  if (t >= warnAt(w)) return 'warning'
  return null
}

// Brings the title in line with wantedMark. Calls run one after another, so
// the tick and a timer never write the title at once.
let titleQueue: Promise<void> = Promise.resolve()

function reconcileTitle($: EngineInterface, mark: TitleMark | null): Promise<void> {
  titleQueue = titleQueue.then(() => applyMark($, mark)).catch(() => undefined)
  return titleQueue
}

async function applyMark($: EngineInterface, mark: TitleMark | null) {
  if ((await read($, titleMark)) === mark) return
  let original = await read($, titleOriginal)
  if (mark === null) {
    if (original !== null) await setTitle($, original)
    await update($, titleOriginal, () => null)
    await update($, titleMark, () => null)
    return
  }
  if (original === null) {
    const title = await currentTitle($)
    if (title === null) return
    original = stripMarks(title)
    await update($, titleOriginal, () => original)
  }
  await setTitle($, MARKS[mark] + original)
  await update($, titleMark, () => mark)
}

// A mark restored after a restart may no longer be on the title (renamed while
// the app was closed, say). Forget it then, so the old title is not written
// over the current one.
async function forgetStaleMark($: EngineInterface) {
  const mark = await read($, titleMark)
  if (mark === null) return
  const title = await currentTitle($)
  if (title === null || title.startsWith(MARKS[mark])) return
  await update($, titleOriginal, () => null)
  await update($, titleMark, () => null)
}

// ---- countdown -----------------------------------------------------------

// A handoff exists and nothing was said here since it was written.
async function hasCurrentHandoff($: EngineInterface): Promise<boolean> {
  return (await read($, handoffPath)) !== null && ((await read($, turnsSinceHandoff)) ?? 0) === 0
}

async function refresh($: EngineInterface) {
  const [t, w, isCurrent, kw, isMoved] = await Promise.all([
    $.clock.now(),
    read($, last),
    hasCurrentHandoff($),
    read($, keepWarm),
    read($, moved),
  ])
  // The band reads \`now\` to redraw; before the warning it draws nothing.
  if (w !== null && t >= warnAt(w)) await update($, now, () => t)
  $.ui.status(statusText(w, t, isCurrent, kw))
  await reconcileTitle($, wantedMark(w, t, { isBusy, isMoved, isWarm: kw !== null, hasHandoff: isCurrent }))
  await saveSession($)
}

// ---- across restarts -----------------------------------------------------

// `$.state` ends with the process, and an app restart ends every session's.
// The store keeps a copy per session id. Not `lasts: "transcript"`: that joins
// the conversation with a turn, and handoffs and renewals happen between turns;
// it would also hand a fork this session's title and keep-warm.
let savedAs: string | null = null

// Saves run one after another, each reading the state when its turn comes, so
// a tick's older copy never lands on top of a request's newer one.
let saveQueue: Promise<void> = Promise.resolve()

function saveSession($: EngineInterface): Promise<void> {
  saveQueue = saveQueue.then(() => writeSession($)).catch(() => undefined)
  return saveQueue
}

async function writeSession($: EngineInterface) {
  const w = await read($, last)
  if (w === null) return
  const saved: Omit<SavedSession, 'usedAt'> = {
    last: w,
    dismissedAt: await read($, dismissedAt),
    moved: await read($, moved),
    handoffPath: await read($, handoffPath),
    handoffAt: await read($, handoffAt),
    turnsSinceHandoff: await read($, turnsSinceHandoff),
    skipNote: await read($, skipNote),
    cacheReadX: await read($, cacheReadX),
    continuedFromTokens: await read($, continuedFromTokens),
    startTokens: await read($, startTokens),
    setupTokens: await read($, setupTokens),
    handoffTokens: await read($, handoffTokens),
    keepWarm: await read($, keepWarm),
    titleOriginal: await read($, titleOriginal),
    titleMark: await read($, titleMark),
    inputUsdPerToken: await read($, inputUsdPerToken),
  }
  const key = SESSION_KEY_PREFIX + (await $.session.id())
  const text = key + JSON.stringify(saved)
  if (text === savedAs) return
  await $.store.set(key, { ...saved, usedAt: await $.clock.now() })
  savedAs = text
}

const isOutdated = (saved: SavedSession, t: number) => t - saved.usedAt > SESSION_KEEP_MS

// Puts the saved values back after a restart. A reload of the mod still has its state.
async function restoreSession($: EngineInterface) {
  if ((await read($, last)) !== null) return
  const saved = (await $.store.get(SESSION_KEY_PREFIX + (await $.session.id()))) as SavedSession | null | undefined
  if (!saved?.last || isOutdated(saved, await $.clock.now())) return
  await update($, dismissedAt, () => saved.dismissedAt)
  await update($, moved, () => saved.moved)
  await update($, handoffPath, () => saved.handoffPath)
  await update($, handoffAt, () => saved.handoffAt)
  await update($, turnsSinceHandoff, () => saved.turnsSinceHandoff)
  await update($, skipNote, () => saved.skipNote)
  await update($, cacheReadX, () => saved.cacheReadX)
  await update($, continuedFromTokens, () => saved.continuedFromTokens)
  await update($, startTokens, () => saved.startTokens)
  await update($, setupTokens, () => saved.setupTokens)
  await update($, handoffTokens, () => saved.handoffTokens)
  await update($, keepWarm, () => saved.keepWarm)
  await update($, titleOriginal, () => saved.titleOriginal)
  await update($, titleMark, () => saved.titleMark)
  await update($, inputUsdPerToken, () => saved.inputUsdPerToken)
  // Last, so nothing acts on the window before the rest is back.
  await update($, last, () => saved.last)
}

async function dropOldSessions($: EngineInterface) {
  const t = await $.clock.now()
  for (const key of await $.store.keys()) {
    if (!key.startsWith(SESSION_KEY_PREFIX)) continue
    const saved = (await $.store.get(key)) as SavedSession | null | undefined
    if (!saved || !isOutdated(saved, t)) continue
    // Read again with its version: another process may be saving this session now.
    const held = await $.store.get(key, { isVersioned: true })
    const current = held.value as SavedSession | undefined
    if (current && isOutdated(current, t)) await $.store.delete(key, { ifVersion: held.version })
  }
}

// When a typed message would go into an expired cache costly enough to ask about.
const isGuarded = (w: CacheWindow | null, t: number): w is CacheWindow =>
  guardOn && w !== null && t >= expiresAt(w) && w.contextTokens >= GUARD_MIN_TOKENS

// Desktop and mobile raise native notifications; a terminal only rings.
async function inApp($: EngineInterface) {
  return (await $.session.surfaces()).some(s => s === 'desktop' || s === 'mobile')
}

// One timer per cache window. Before this absence has a handoff, it fires at
// the warning (minute 55) to write one. After that, while keep-warm is armed,
// it fires one minute before expiry to renew. A handoff that read the cache
// renewed it, so the next renewal counts from the handoff.
function armWarning($: EngineInterface, w: CacheWindow, t: number) {
  warnTimer?.cancel()
  armNext($, w, t).catch(() => undefined)
}

async function armNext($: EngineInterface, w: CacheWindow, t: number) {
  const hasHandoff = await hasCurrentHandoff($)
  const kw = await read($, keepWarm)
  if (!hasHandoff) {
    const due = warnAt(w)
    warnTimer = $.clock.after(Math.max(0, due - t), () => void onWarning($, w.at, due).catch(() => undefined))
  } else if (kw !== null && w.ttl === '1h') {
    const due = pingAt(w)
    warnTimer = $.clock.after(Math.max(0, due - t), () => void onPing($, w.at, due).catch(() => undefined))
  }
}

// Ends keep-warm if it is on, then brings the status line and title up to date.
async function stopKeepWarm($: EngineInterface, note: string | null) {
  const kw = await read($, keepWarm)
  if (kw === null) return refresh($)
  await update($, keepWarm, () => null)
  if (note !== null) {
    await update($, skipNote, () => note)
    $.ui.toast(note)
    if (await inApp($)) {
      await $.ui.notify(note, { title: 'Keep-warm stopped', key: NOTIFY_KEY }).catch(() => undefined)
    }
  }
  await refresh($)
}

async function onPing($: EngineInterface, windowAt: number, due: number) {
  const w = await read($, last)
  const kw = await read($, keepWarm)
  const t = await $.clock.now()
  if (w === null || w.at !== windowAt || isBusy || kw === null) return
  if (t >= kw.until) return stopKeepWarm($, `Keep-warm ended at ${hhmm(kw.until)} as planned.`)
  // Too late to land before expiry: the computer slept (lid closed).
  if (t >= expiresAt(w) - 5_000) {
    return stopKeepWarm(
      $,
      `Keep-warm stopped: the computer was asleep or Claude was closed when the cache needed renewing (the timer ran ${age(t - due)} late).`,
    )
  }
  if (kw.budgetUsd !== null && kw.spentUsd >= kw.budgetUsd) {
    return stopKeepWarm($, `Keep-warm stopped: renewals have cost ${usd(kw.spentUsd)}, about one full re-send, so letting the cache expire is now cheaper.`)
  }

  const { result: reply, cost } = await measured($, () => $.model.fork({ prompt: PING_PROMPT }))
  await addToLedger($, l => ({ ...l, pings: l.pings + 1, pingUsd: l.pingUsd + (cost ?? 0) }))

  if (!reply.isAnswered) return stopKeepWarm($, `Keep-warm stopped: the renewal failed (${reply.reason}).`)
  const u = reply.usage
  // Warm means it read the conversation back and wrote little: a renewal
  // that rewrote much of it found the cache already gone.
  if (u.cache_read_input_tokens === 0 || u.cache_creation_input_tokens > 0.1 * u.cache_read_input_tokens) {
    return stopKeepWarm($, `Keep-warm stopped: the cache had already expired (the renewal read ${tokens(u.cache_read_input_tokens)} and wrote ${tokens(u.cache_creation_input_tokens)} tokens).`)
  }

  const renewed: CacheWindow = { ...w, at: t }
  await update($, last, () => renewed)
  await update($, keepWarm, k => (k === null ? null : { ...k, pings: k.pings + 1, spentUsd: k.spentUsd + (cost ?? 0) }))
  await refresh($)
  armWarning($, renewed, t)
}

// "", "3h", "90m", "until 18:30", "off": the end of the window, or why not.
function parseWindow(arg: string, t: number): { until: number } | { off: true } | { error: string } {
  const a = arg.trim().toLowerCase()
  if (a === 'off' || a === 'stop') return { off: true }
  if (a === '') {
    const d = new Date(t)
    d.setHours(DEFAULT_KEEPWARM_HOUR, 0, 0, 0)
    if (d.getTime() <= t) d.setDate(d.getDate() + 1)
    return { until: d.getTime() }
  }
  const dur = /^(\d+(?:\.\d+)?)\s*(h|m)$/.exec(a)
  if (dur?.[1] && dur[2]) return { until: t + Number(dur[1]) * (dur[2] === 'h' ? 60 : 1) * MINUTE }
  const at = /^(?:until\s+)?(\d{1,2}):(\d{2})$/.exec(a)
  if (at?.[1] && at[2]) {
    const d = new Date(t)
    d.setHours(Number(at[1]), Number(at[2]), 0, 0)
    if (d.getTime() <= t) d.setDate(d.getDate() + 1)
    return { until: d.getTime() }
  }
  return { error: `I didn't understand "${arg}". Use /keepwarm, /keepwarm 3h, /keepwarm until 18:30 or /keepwarm off.` }
}

async function armKeepWarm($: EngineInterface, arg: string): Promise<string> {
  const w = await read($, last)
  const t = await $.clock.now()
  const parsed = parseWindow(arg, t)
  if ('error' in parsed) return parsed.error
  if ('off' in parsed) {
    const kw = await read($, keepWarm)
    if (kw === null) return 'Keep-warm is not on.'
    await stopKeepWarm($, null)
    return `Keep-warm off. ${kw.pings} renewal${kw.pings === 1 ? '' : 's'} cost ${usd(kw.spentUsd)}.`
  }
  if (w === null) return 'Nothing is cached yet: send a message first.'
  if (w.ttl === '5m') {
    return 'Not available: this session is on the 5-minute cache (overage), where renewing every few minutes costs more than one re-send after about 1.5 hours. Keep-warm works again once the 1-hour cache is back.'
  }
  if (t >= expiresAt(w)) return 'The cache has already expired, so there is nothing to keep warm.'

  const p = await read($, inputUsdPerToken)
  const readX = (await read($, cacheReadX)) ?? 0.1
  const resend = p === null ? null : p * CACHE_WRITE_X['1h'] * w.contextTokens
  const ping = p === null ? null : p * readX * w.contextTokens
  // Renewals past the budget cost more than the re-send they avoid.
  const maxPings = resend !== null && ping !== null && ping > 0 ? Math.floor((KEEPWARM_BUDGET_SHARE * resend) / ping) : 30
  const maxUntil = t + maxPings * (TTL_MS['1h'] - PING_BEFORE_MS)
  const until = Math.min(parsed.until, maxUntil)
  const capped = until < parsed.until ? ` (capped: beyond ${hhmm(until)} renewals would cost more than one re-send)` : ''
  await update($, keepWarm, () => ({ until, pings: 0, spentUsd: 0, budgetUsd: resend === null ? null : resend * KEEPWARM_BUDGET_SHARE }))
  armWarning($, w, t)
  await refresh($)
  const each = ping === null ? '' : `, about ${usd(ping)} per renewal, against ${usd(resend ?? 0)} for one re-send`
  return `Keeping the cache warm until ${hhmm(until)}${capped}: one renewal a minute before each expiry${each}. A closed lid lets the Mac sleep and stops it.`
}

async function onWarning($: EngineInterface, windowAt: number, due: number) {
  const w = await read($, last)
  const t = await $.clock.now()
  if (w === null || w.at !== windowAt || isBusy) return
  if (t - due > LATE_MS) {
    const note = `No handoff was written: the computer was asleep or Claude was closed when the cache was about to expire (the timer ran ${age(t - due)} late).`
    $.ui.log(`cache-countdown: ${note}`, { to: 'debug' })
    await update($, skipNote, () => note)
    // An armed keep-warm still renews if there is time; if not, onPing ends it.
    if ((await read($, keepWarm)) !== null) {
      const ping = pingAt(w)
      warnTimer = $.clock.after(Math.max(0, ping - t), () => void onPing($, w.at, ping).catch(() => undefined))
    }
    return
  }
  if (handedOffFor !== null) return // one handoff per absence

  await refresh($)
  await writeHandoff($, w)
  const renewed = await read($, last)
  if (renewed !== null) armWarning($, renewed, await $.clock.now())
}

// The conversation as plain text for a model that has not seen it: each
// message's text, tool calls by name, tool results cut to their start.
function transcriptText(messages: readonly unknown[]): string {
  const out: string[] = []
  for (const m of messages as any[]) {
    const role = String(m?.role ?? 'unknown')
    const blocks = typeof m?.content === 'string' ? [{ type: 'text', text: m.content }] : (m?.content ?? [])
    for (const b of blocks as any[]) {
      if (b?.type === 'text' && b.text) out.push(`${role}: ${b.text}`)
      else if (b?.type === 'tool_use') out.push(`${role} called ${b.name}: ${JSON.stringify(b.input).slice(0, 300)}`)
      else if (b?.type === 'tool_result') {
        const text = typeof b.content === 'string'
          ? b.content
          : (b.content ?? []).map((c: any) => c?.text ?? '').join('\n')
        const cut = text.length > TOOL_TEXT_MAX ? `${text.slice(0, TOOL_TEXT_MAX)} [...]` : text
        out.push(`tool result: ${cut}`)
      }
    }
  }
  return out.join('\n\n')
}

type HandoffReply = { isAnswered: true; text: string; renews: boolean } | { isAnswered: false; reason: string }

// Warm: ask the current model over the cached conversation (a cached read,
// which also renews the cache). Cold: re-reading it there would rewrite the
// whole cache, so Sonnet reads the transcript instead, at its lower price.
async function askForHandoff($: EngineInterface, isCold: boolean): Promise<HandoffReply> {
  if (!isCold) {
    const r = await $.model.fork({ prompt: HANDOFF_PROMPT })
    return r.isAnswered
      ? { isAnswered: true, text: r.text, renews: r.usage.cache_read_input_tokens > 0 }
      : { isAnswered: false, reason: r.reason }
  }
  const messages = await $.session.messages({ as: 'api' }).catch(() => [])
  const transcript = transcriptText(Array.isArray(messages) ? messages : [])
  if (transcript === '') return { isAnswered: false, reason: 'no transcript to read' }
  const r = await $.model.complete({
    model: SONNET_MODEL,
    system: 'You write handoff documents for software work, from a transcript of a coding session.',
    prompt: `<transcript>\n${transcript}\n</transcript>\n\n${HANDOFF_PROMPT}`,
    maxTokens: 2_000,
    effort: 'low',
  })
  return r.isAnswered ? { isAnswered: true, text: r.text, renews: false } : { isAnswered: false, reason: r.reason }
}

// Runs a model call on this session's account and says what it cost,
// null when usage is unavailable. Turns it makes are not the person's.
async function measured<T>($: EngineInterface, call: () => Promise<T>): Promise<{ result: T; cost: number | null }> {
  isForking = true
  const before = await sessionUsd($)
  const result = await call().finally(() => {
    isForking = false
  })
  const after = await sessionUsd($)
  return { result, cost: before !== null && after !== null ? Math.max(0, after - before) : null }
}

async function readLedger($: EngineInterface): Promise<CacheLedger> {
  const stored = (await $.store.get(LEDGER_KEY).catch(() => null)) as CacheLedger | null
  return { ...EMPTY_LEDGER, ...(stored ?? {}) }
}

async function addToLedger($: EngineInterface, change: (l: CacheLedger) => CacheLedger) {
  await $.store.set(LEDGER_KEY, change(await readLedger($))).catch(() => undefined)
}

// Outside the checkout, so a `git add .` can't pick up session content.
async function handoffDir($: EngineInterface): Promise<string> {
  const configDir = await $.env.get('CLAUDE_CONFIG_DIR').catch(() => undefined)
  return `${configDir || `${await $.env.get('HOME')}/.claude`}/handoffs`
}

async function writeHandoff($: EngineInterface, w: CacheWindow) {
  handedOffFor = w.at
  const sentAt = await $.clock.now()
  const isCold = sentAt >= expiresAt(w)
  const { result: reply, cost } = await measured($, () => askForHandoff($, isCold))
  if (cost !== null) {
    await addToLedger($, l => ({ ...l, handoffs: l.handoffs + 1, handoffUsd: l.handoffUsd + cost }))
  }

  if (!reply.isAnswered) {
    $.ui.toast(`Handoff not written: ${reply.reason}`)
    return
  }

  const [cwd, sessionId, me, dir] = await Promise.all([$.session.cwd(), $.session.id(), selfInfo($), handoffDir($)])
  const path = `${dir}/${cwd.replace(/[^A-Za-z0-9]/g, '-')}/${stamp(sentAt)}-${sessionId.slice(0, 8)}.md`
  const front = [
    '---',
    `session: ${me.appId ?? 'unknown'}`,
    `cwd: ${me.cwd ?? cwd}`,
    ...(me.branch ? [`branch: ${me.branch}`] : []),
    `written: ${new Date(sentAt).toISOString()}`,
    '---',
    '',
  ].join('\n')
  const doc = front + reply.text.trim() + '\n'
  await $.fs.write(path, doc)
  await update($, handoffPath, () => path)
  await update($, handoffTokens, () => Math.ceil(doc.length / CHARS_PER_TOKEN))
  await update($, handoffAt, () => sentAt)
  await update($, turnsSinceHandoff, () => 0)
  await update($, skipNote, () => null)

  // A fork that read the cached prefix renews it for another lifetime.
  if (reply.renews) {
    await update($, last, () => ({ ...w, at: sentAt }))
  }
  await refresh($)

  $.ui.toast(`Handoff written: ${path}`)
  if (await inApp($)) {
    await $.ui
      .notify(`Handoff written to ${path}. Start a new session from it to skip re-sending this one's context.`, {
        title: 'Session handoff ready',
        key: NOTIFY_KEY,
      })
      .catch(() => undefined)
  }
}

// ---- cost estimate -------------------------------------------------------

async function sessionUsd($: EngineInterface): Promise<number | null> {
  const u = await $.session.usage().catch(() => null)
  return u?.cost?.usd ?? null
}

// What re-sending the context into a cold cache costs, API-equivalent; null
// until one request has been priced.
async function coldCost($: EngineInterface, w: CacheWindow): Promise<number | null> {
  const p = await read($, inputUsdPerToken)
  return p === null ? null : p * CACHE_WRITE_X[w.ttl] * w.contextTokens
}

type Estimate = {
  hereNow: number
  herePer: number
  newNow: number
  newPer: number
  /** What a new session would start with: its own setup plus the handoff. */
  setupTokens: number
  handoffTokens: number
}

// What a new session starts with before any message: everything in the
// context except the conversation. Measured from the /context breakdown, so a
// mod loaded mid-session does not mistake a long conversation for setup. The
// breakdown counts reminders in the first messages (deferred tools, MCP
// instructions, agent types) as conversation, so it runs a little low; a
// session the mod saw from its first request uses that request instead.
async function measureSetup($: EngineInterface) {
  if ((await read($, startTokens)) !== null) return // measured exactly at the start
  const usage = await $.session.usage({ breakdown: 'summary' }).catch(() => null)
  const rows = usage?.context.breakdown?.categories ?? []
  // The breakdown has no kind for the conversation itself; its row is "Messages".
  // Without that row (renamed, say) the sum would include the conversation, so keep the old value.
  const isConversation = (r: { name: string }) => /^messages$/i.test(r.name)
  if (!rows.some(isConversation)) return
  const setup = rows.filter(r => r.kind === 'used' && !isConversation(r)).reduce((sum, r) => sum + r.tokens, 0)
  if (setup > 0 && setup !== (await read($, setupTokens))) await update($, setupTokens, () => setup)
}

// API-equivalent cost of the next message here versus in a fresh session,
// now and for each message after. Null until a request has been priced.
async function estimate(
  $: EngineInterface,
  w: CacheWindow,
  t: number,
  hasHandoff: boolean,
): Promise<Estimate | null> {
  const p = await read($, inputUsdPerToken)
  if (p === null) return null
  const setup = (await read($, startTokens)) ?? (await read($, setupTokens)) ?? FALLBACK_BASE_TOKENS
  const handoff = (hasHandoff ? await read($, handoffTokens) : null) ?? HANDOFF_TOKENS
  const base = setup + handoff
  const isCold = t >= expiresAt(w)
  const write = CACHE_WRITE_X[w.ttl]
  // Re-sending the whole conversation: a fresh write when cold, a cached read when warm.
  const readX = (await read($, cacheReadX)) ?? 0.1
  const resend = p * (isCold ? write : readX) * w.contextTokens
  return {
    hereNow: resend,
    herePer: p * readX * w.contextTokens,
    // A missing handoff is written on the current model while warm (a cached
    // read), on Sonnet from the transcript once cold.
    newNow: p * write * base + (hasHandoff ? 0 : isCold ? SONNET_INPUT_USD * w.contextTokens : resend),
    newPer: p * readX * base,
    setupTokens: setup,
    handoffTokens: handoff,
  }
}

async function savingsLine($: EngineInterface, w: CacheWindow, t: number, hasHandoff: boolean) {
  const est = await estimate($, w, t, hasHandoff)
  if (est === null) return ''
  const handoff = `${hasHandoff ? '' : 'about '}~${tokens(est.handoffTokens)} handoff`
  const size = `~${tokens(est.setupTokens + est.handoffTokens)} tokens: ~${tokens(est.setupTokens)} setup + ${handoff}`
  return ` New session (${size}): ~${usd(est.newNow)} now instead of ~${usd(est.hereNow)}, then ~${usd(est.newPer)} instead of ~${usd(est.herePer)} per request. API-equivalent estimates.`
}

async function handoffLabel($: EngineInterface, t: number): Promise<string | null> {
  const path = await read($, handoffPath)
  const at = await read($, handoffAt)
  if (path === null) return null
  const turns = (await read($, turnsSinceHandoff)) ?? 0
  const size = await read($, handoffTokens)
  const sized = size === null ? '' : ` (~${tokens(size)} tokens)`
  const since = turns === 0 ? 'up to date' : `${turns} message${turns === 1 ? '' : 's'} since`
  return `handoff${sized} from ${at === null ? 'earlier' : `${age(t - at)} ago`} (${since})`
}

// ---- continue in a new session ---------------------------------------------

function textOf(r: unknown): string {
  const any = r as any
  return String(any?.text ?? JSON.stringify(any?.result ?? any ?? ''))
}

type SelfInfo = { appId: string | null; title: string | null; cwd: string | null; inWorktree: boolean; branch: string | null }

// What the app says about this session: its id in the sidebar, its folder,
// and whether that folder is a worktree the app manages for it.
async function selfInfo($: EngineInterface): Promise<SelfInfo> {
  const text = textOf(
    await $.tool
      .call({ tool: 'mcp__ccd_session_mgmt__get_session', session_id: 'self' } as any)
      .catch(() => null),
  )
  let rec: Record<string, unknown> = {}
  try {
    rec = JSON.parse(text) ?? {}
  } catch {}
  const str = (k: string) => (typeof rec[k] === 'string' ? (rec[k] as string) : null)
  const cwd = str('cwd')
  const originCwd = str('originCwd')
  const inWorktree = Object.keys(rec).some(k => /^worktree/i.test(k)) || (cwd !== null && originCwd !== null && cwd !== originCwd)
  return { appId: str('sessionId'), title: str('title'), cwd, inWorktree, branch: str('branch') ?? str('worktreeBranch') }
}

// Whether the person has trusted `folder`, as the global config records it:
// a folder is trusted when it or a folder above it has accepted the trust
// dialog. `null` when the config can't be read; only a clear `false` stops a
// start. A session started from here can't ask for trust: the app creates it,
// it never gets its task, and the start call still returns its id.
async function isFolderTrusted($: EngineInterface, folder: string): Promise<boolean | null> {
  const configDir = await $.env.get('CLAUDE_CONFIG_DIR').catch(() => undefined)
  const dir = configDir || (await $.env.get('HOME').catch(() => undefined))
  if (!dir) return null
  let projects: Record<string, { hasTrustDialogAccepted?: unknown }>
  try {
    const config = JSON.parse(await $.fs.read(`${dir.replace(/\/+$/, '')}/.claude.json`))
    projects = config?.projects
  } catch {
    return null
  }
  if (projects === null || typeof projects !== 'object') return null
  for (let p = folder.replace(/\/+$/, ''); p !== ''; p = p.slice(0, p.lastIndexOf('/'))) {
    if (projects[p]?.hasTrustDialogAccepted === true) return true
  }
  return projects['/']?.hasTrustDialogAccepted === true
}

// Starts a fresh session on the same folder from the handoff, the person's
// message as its first prompt. This session is never archived here.
//
// In a worktree the new session joins this session's worktree (same branch
// and PR) and stays linked under it, so both live on the one checkout.
// In a plain folder it opens the same folder and is detached to top level.
//
// The call goes through every other plugin's `tool.call` hooks, and the
// prompt and the handoff's front matter name the session it continues, so
// a plugin that tracks sessions can follow the move without this one
// knowing it exists.
type Continued = { isStarted: boolean; message: string }

async function continueInNewSession($: EngineInterface, prompt: string, w: CacheWindow, est: Estimate | null): Promise<Continued> {
  let path = await read($, handoffPath)
  if (path === null) {
    await writeHandoff($, w)
    path = await read($, handoffPath)
    if (path === null) return { isStarted: false, message: 'The handoff could not be written, so no new session was started.' }
  }
  const handoff = await $.fs.read(path).catch(() => '')
  const me = await selfInfo($)
  const title = stripMarks((await read($, titleOriginal)) ?? me.title ?? 'Continued session')
  const where = [me.cwd && `in \`${me.cwd}\``, me.branch && `on branch \`${me.branch}\``].filter(Boolean).join(' ')
  const folder = me.cwd ?? (await $.session.cwd())
  if ((await isFolderTrusted($, folder)) === false) {
    return {
      isStarted: false,
      message: `No new session was started: ${folder} isn't a trusted workspace, and a session started from here can't ask you to trust it. Open a session in that folder and choose Trust workspace, then send your message again.`,
    }
  }

  const started = textOf(
    await $.tool
      .call({
        tool: 'mcp__ccd_session__start_session',
        initiation: 'user_asked',
        title: title.slice(0, 59),
        context: 'fresh',
        prompt: `${prompt}\n\nContinues session ${me.appId ?? 'unknown'} ${where} (previous context ${w.contextTokens} tokens); its handoff is in the background and in \`${path}\`.`,
        background: `Handoff from the previous session (${path}):\n\n${handoff}`,
        ...(me.inWorktree ? { use_worktree: false } : {}),
      } as any)
      .catch((err: unknown) => ({ text: `error: ${String(err)}` })),
  )
  const id = /local_[A-Za-z0-9_-]+/.exec(started)?.[0]
  if (id === undefined) return { isStarted: false, message: `The new session did not start: ${started.slice(0, 200)}` }
  const saved = est === null ? 0 : est.hereNow - est.newNow
  await addToLedger($, l => ({ ...l, newSessions: l.newSessions + 1, switchSavedUsd: l.switchSavedUsd + saved }))
  // The work moved on: mark the title, and stop renewing a cache nobody returns to.
  await update($, moved, () => true)
  await stopKeepWarm($, null)

  if (me.inWorktree) {
    return {
      isStarted: true,
      message: `Started ${id} on this session's worktree. Both stay open; archive this one only when the worktree is no longer needed, since archiving cleans it up.`,
    }
  }
  await $.tool.call({ tool: 'mcp__ccd_session_mgmt__detach_session', session_id: id } as any).catch(() => undefined)
  return { isStarted: true, message: `Started ${id} in the same folder. This session stays open; archive it from the sidebar when you no longer need it.` }
}

// ---- hooks ---------------------------------------------------------------

export const register: Register = (on, options) => {
  guardOn = options.coldCacheGuard !== false
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await $.command
      .register({
        name: 'handoff',
        description: 'Write a handoff file now, before a long break, without adding a turn',
      })
      .catch(() => undefined)
    await $.command
      .register({
        name: 'keepwarm',
        description: 'Keep the prompt cache warm during a break: /keepwarm [3h | until 18:30 | off]',
      })
      .catch(() => undefined)
    await $.command
      .register({
        name: 'cache-stats',
        description: 'Show what handoffs cost and what new sessions from them saved, across sessions',
      })
      .catch(() => undefined)
    await restoreSession($).catch(() => undefined)
    await forgetStaleMark($).catch(() => undefined)
    void dropOldSessions($).catch(() => undefined)
    $.clock.every(TICK_MS, () => void refresh($).catch(() => undefined))
    const w = await read($, last)
    if (w !== null) armWarning($, w, await $.clock.now())
    await refresh($)
    return result
  })

  on('command.run', { command: 'keepwarm' }, async ($, e) => ({ text: await armKeepWarm($, e.args) }))

  on('command.run', { command: 'handoff' }, async $ => {
    const w = await read($, last)
    if (w === null) return { text: 'No request yet, so there is nothing cached to hand off.' }
    await writeHandoff($, w)
    const path = await read($, handoffPath)
    return { text: path ? `Handoff written: ${path}` : 'Handoff not written; see the toast.' }
  })

  on('command.run', { command: 'cache-stats' }, async $ => {
    const l = await readLedger($)
    const net = l.switchSavedUsd + l.ongoingSavedUsd + l.resendAvoidedUsd - l.handoffUsd
    return {
      text: [
        `Handoffs written: ${l.handoffs}, costing ${usd(l.handoffUsd)}.`,
        `New sessions from handoffs: ${l.newSessions}, saving ${usd(l.switchSavedUsd)} at the switch.`,
        `Requests in continued sessions: ${l.ongoingRequests}, saving ${usd(l.ongoingSavedUsd)} by re-reading less.`,
        `Keep-warm renewals: ${l.pings}, costing ${usd(l.pingUsd)}; ${l.resendsAvoided} returns to a warm cache avoided ${usd(l.resendAvoidedUsd)} net.`,
        `Net: ${net >= 0 ? `${usd(net)} saved` : `${usd(-net)} spent`}. API-equivalent estimates.`,
      ].join('\n'),
    }
  })

  // Before a person's message goes into an expired cache, say what it costs
  // and offer a fresh session from the handoff instead.
  on('prompt.submit', async ($, e, next) => {
    // A session started from a handoff names the old context's size in its
    // first prompt; later prompts quoting that line are not a continuation.
    const m = /Continues session \S+.*\(previous context (\d+) tokens\)/.exec(e.text)
    if (m?.[1] && (await read($, last)) === null && (await read($, continuedFromTokens)) === null) {
      await update($, continuedFromTokens, () => Number(m[1]))
    }

    const isHuman = HUMAN_ORIGINS.has(e.origin.kind) && !e.isMeta && e.command === undefined

    const w = await read($, last)
    const t = await $.clock.now()
    if (!isHuman || !isGuarded(w, t)) return next(e)

    const cost = await coldCost($, w)
    const price = cost === null ? '' : ` (about ${usd(cost)} API-equivalent)`
    const label = await handoffLabel($, t)
    const hasHandoff = label !== null
    const at = await read($, handoffAt)
    const NEW = hasHandoff
      ? `New session from handoff (${at === null ? 'age unknown' : `${age(t - at)} old`})`
      : 'New session (Sonnet writes handoff)'
    const savings = await savingsLine($, w, t, hasHandoff)
    const which = hasHandoff
      ? ` A ${label} is available.`
      : ' There is no handoff yet: Sonnet can write one from the transcript, for less than re-sending it here.'
    const SEND = 'Send here anyway'
    const answer = await $.ui
      .ask(
        `The prompt cache expired ${clock(t - expiresAt(w))} ago. Sending here re-sends ~${tokens(w.contextTokens)} tokens uncached${price}.${which}${savings} Where should this message go?`,
        { header: 'Cold cache', options: [NEW, SEND, 'Cancel'] },
      )
      .catch(() => 'Cancel')

    if (answer === SEND) return next(e)
    // The person's own message becomes the new session's first prompt.
    if (answer === NEW) {
      const outcome = await continueInNewSession($, e.text, w, await estimate($, w, t, hasHandoff))
      $.ui.toast(outcome.message)
      if (outcome.isStarted) return { drop: outcome.message }
    }
    return { drop: 'Not sent. Your message is still in the prompt history.' }
  })

  // A turn of the main conversation means someone is active: put the title
  // back and allow a new handoff during the next absence.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      isBusy = true
      handedOffFor = null
      const kw = await read($, keepWarm)
      const w = await read($, last)
      if (kw !== null) {
        const t = await $.clock.now()
        const p = await read($, inputUsdPerToken)
        if (kw.pings > 0 && w !== null && t < expiresAt(w) && p !== null) {
          const avoided = p * CACHE_WRITE_X['1h'] * w.contextTokens - kw.spentUsd
          await addToLedger($, l => ({ ...l, resendsAvoided: l.resendsAvoided + 1, resendAvoidedUsd: l.resendAvoidedUsd + avoided }))
          $.ui.toast(`Welcome back: ${kw.pings} renewal${kw.pings === 1 ? '' : 's'} cost ${usd(kw.spentUsd)} and saved a ${usd(avoided + kw.spentUsd)} re-send.`)
        }
        await update($, keepWarm, () => null)
      }
      const [path, note, dismissed, isMoved] = await Promise.all([
        read($, handoffPath),
        read($, skipNote),
        read($, dismissedAt),
        read($, moved),
      ])
      if (path !== null) await update($, turnsSinceHandoff, n => (n ?? 0) + 1)
      if (note !== null) await update($, skipNote, () => null)
      if (dismissed !== null) await update($, dismissedAt, () => null)
      if (isMoved) await update($, moved, () => false)
      await refresh($)
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined) {
      isBusy = false
      await measureSetup($)
      await refresh($)
    }
    return result
  })

  // Every main-thread request renews the cache: record when it was sent and
  // which lifetime it was written with. Subagents cache their own prefix.
  on('turn.step', async function* ($, e, next) {
    const isMain = e.agentId === undefined
    const [sentAt, before, seen] = await Promise.all([
      $.clock.now(),
      isMain ? $.session.usage().catch(() => null) : null,
      isMain ? read($, last) : null,
    ])
    const usdBefore = before?.cost?.usd ?? null
    // The session's very first request is its setup plus the first prompt:
    // the first request this mod sees, with no reply in the conversation yet
    // (a mod loaded mid-session also starts unseen). Unknown counts as no.
    const isSessionStart =
      isMain &&
      seen === null &&
      !(await $.session.messages().catch(() => [{ role: 'assistant' }])).some(m => m.role === 'assistant')
    const result = yield* next(e)

    if (e.agentId === undefined && !isForking && result.usage !== null) {
      const u = result.usage
      const oneHour = u.ephemeral_1h_input_tokens ?? 0
      const fiveMin = u.ephemeral_5m_input_tokens ?? 0
      const previous = await read($, last)
      // The bulk of the write decides; a read-only request keeps the last lifetime.
      const ttl: CacheWindow['ttl'] =
        oneHour > 0 || fiveMin > 0 ? (oneHour >= fiveMin ? '1h' : '5m') : (previous?.ttl ?? '1h')
      const contextTokens =
        u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens
      const w: CacheWindow = { at: sentAt, ttl, contextTokens }

      // Measure the base input price from what this one request added to the
      // session's cost ledger, so the cold-send estimate follows the model in use.
      const after = await $.session.usage().catch(() => null)
      const usdAfter = after?.cost?.usd ?? null
      const weighted =
        u.input_tokens +
        readXFor(u.model) * u.cache_read_input_tokens +
        CACHE_WRITE_X['1h'] * oneHour +
        CACHE_WRITE_X['5m'] * (oneHour + fiveMin > 0 ? fiveMin : u.cache_creation_input_tokens) +
        OUTPUT_X * u.output_tokens
      if (usdBefore !== null && usdAfter !== null && usdAfter > usdBefore && weighted > 0) {
        const p = (usdAfter - usdBefore) / weighted
        await update($, inputUsdPerToken, () => p)
        await update($, cacheReadX, () => readXFor(u.model))
      }
      const from = await read($, continuedFromTokens)
      const price = await read($, inputUsdPerToken)
      if (from !== null && price !== null && contextTokens < from) {
        const saving = price * readXFor(u.model) * (from - contextTokens)
        await addToLedger($, l => ({
          ...l,
          ongoingSavedUsd: l.ongoingSavedUsd + saving,
          ongoingRequests: l.ongoingRequests + 1,
        }))
      }

      if (isSessionStart) await update($, startTokens, () => contextTokens)
      await update($, last, () => w)
      armWarning($, w, sentAt)
      await refresh($)
    }

    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const w = await read($, last)
    await read($, now) // redraws on every tick
    const t = await $.clock.now()
    const isDismissed = w !== null && (await read($, dismissedAt)) === w.at
    if (e.props.hasSurvey || w === null || isDismissed || t < warnAt(w)) {
      return next(e)
    }

    const { Box, Button, Text } = $.ui.resolve(e)
    const path = await read($, handoffPath)
    const label = await handoffLabel($, t)
    const note = await read($, skipNote)
    const left = expiresAt(w) - t
    const saved = label === null ? '' : ` A ${label} is available.`
    const skipped = note === null || label !== null ? '' : ` ${note}`
    const savings = left > 0 ? '' : await savingsLine($, w, t, label !== null)
    const message =
      left > 0
        ? `Prompt cache expires in ${clock(left)}. After that your next message re-sends ~${tokens(w.contextTokens)} tokens uncached.${saved}`
        : `Prompt cache expired ${clock(-left)} ago. Continuing here re-sends ~${tokens(w.contextTokens)} tokens.${saved}${skipped}${savings}${isGuarded(w, t) ? ' Your next message asks whether to send it here or to a new session.' : ''}`

    const summaryButton =
      path === null ? (
        <Button
          key="summary"
          label="Write handoff summary"
          onPress={() => void writeHandoff($, w)}
        />
      ) : null

    const kwArmed = (await read($, keepWarm)) !== null
    const warmButton =
      left > 0 && w.ttl === '1h' && !kwArmed ? (
        <Button
          key="keepwarm"
          label={`Keep warm until ${String(DEFAULT_KEEPWARM_HOUR).padStart(2, '0')}:00`}
          onPress={async () => $.ui.toast(await armKeepWarm($, ''))}
        />
      ) : null

    return (
      <Box flexDirection="row" gap={1}>
        <Text color="warning">{message} </Text>
        {summaryButton}
        {warmButton}
        <Button key="dismiss" label="Dismiss" onPress={() => update($, dismissedAt, () => w.at)} />
      </Box>
    )
  })
}
