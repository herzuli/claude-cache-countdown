export type CacheWindow = {
  /** When the last request that renewed the cache was sent (epoch ms); the lifetime counts from here. */
  at: number
  /** The lifetime the cache was written with. */
  ttl: '5m' | '1h'
  /** Prompt tokens of that request (uncached + cache read + cache write): what a miss re-sends. */
  contextTokens: number
}

/** Running totals across sessions, kept in `$.store` under `ledger`. API-equivalent USD. */
export type CacheLedger = {
  handoffs: number
  handoffUsd: number
  newSessions: number
  /** Cost avoided at the switch itself: re-sending here minus starting the new session (can be negative). */
  switchSavedUsd: number
  /** What requests in continued sessions saved by re-reading a smaller context. */
  ongoingSavedUsd: number
  ongoingRequests: number
  /** Keep-warm renewals sent, and what they cost. */
  pings: number
  pingUsd: number
  /** Returns to a cache kept warm, and the re-sends they avoided (net of the renewals). */
  resendsAvoided: number
  resendAvoidedUsd: number
}

/** A keep-warm window the person armed with /keepwarm. */
export type KeepWarm = {
  /** When the window ends (epoch ms). */
  until: number
  /** Renewals sent in this window, and their cost. */
  pings: number
  spentUsd: number
  /** Stop once renewals cost this much: about one full re-send. Null while the price is unknown: no limit. */
  budgetUsd: number | null
}

/** What the sidebar title currently signals. */
/** `moved`: the work continues in a new session started from this one's handoff. */
export type TitleMark = 'warning' | 'handoff' | 'cold' | 'warm' | 'moved'

/** What a session keeps in `$.store` under `session:<id>`, to survive an app restart. */
export type SavedSession = {
  /** When any of this last changed (epoch ms). A handoff counts, unlike in `last.at`. */
  usedAt: number
  last: CacheWindow
  dismissedAt: number | null
  moved: boolean
  handoffPath: string | null
  handoffAt: number | null
  turnsSinceHandoff: number
  skipNote: string | null
  cacheReadX: number
  continuedFromTokens: number | null
  startTokens: number | null
  setupTokens: number | null
  handoffTokens: number | null
  keepWarm: KeepWarm | null
  titleOriginal: string | null
  titleMark: TitleMark | null
  inputUsdPerToken: number | null
}

declare module 'claude-code' {
  interface PluginState {
    'cache-countdown': {
      last: CacheWindow | null
      now: number
      dismissedAt: number | null
      /** A new session continued from this one's handoff; cleared when someone works here again. */
      moved: boolean
      /** Path of the latest handoff this session wrote; kept until a newer one replaces it. */
      handoffPath: string | null
      /** When that handoff was written (epoch ms). */
      handoffAt: number | null
      /** Main-conversation turns since that handoff: 0 means it is up to date. */
      turnsSinceHandoff: number
      /** Why the last warning wrote no handoff (the computer slept, say); cleared when a turn starts. */
      skipNote: string | null
      /** Cache-read price as a share of the input price, for the model last measured (0.05 on the 5.5 models). */
      cacheReadX: number
      /** In a session started from a handoff: the old session's context, to count what each request here saves. */
      continuedFromTokens: number | null
      /** Prompt tokens of the session's first request, when the mod saw it: exact setup plus the first prompt. Preferred over `setupTokens`. */
      startTokens: number | null
      /** Context a new session starts with before any message (system prompt, tools, skills, memory), from /context. */
      setupTokens: number | null
      /** Estimated tokens of the latest handoff file, which a new session reads on top of its setup. */
      handoffTokens: number | null
      /** The armed keep-warm window, or null. */
      keepWarm: KeepWarm | null
      /** The session title before the mod marked it, to put back when the person returns. */
      titleOriginal: string | null
      titleMark: TitleMark | null
      /** Base input price in USD per token, measured from the session's own cost ledger; null until measured. */
      inputUsdPerToken: number | null
    }
  }
}
