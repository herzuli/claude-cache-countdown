# Cache countdown

A Claude Code mod that cuts the cost of an expired prompt cache. Claude caches a session's context
for 1 hour (5 minutes in overage). A message sent after that re-sends the whole context uncached:
on a long session that is several dollars, and a real share of your plan's limits.

## What it does

- **Countdown** in the status line: how long the cache has left.
- **Handoff before expiry**: 5 minutes before the cache expires (1 minute on the 5-minute cache),
  it writes a handoff document to `~/.claude/handoffs/<folder>/`, outside the checkout: goal, status,
  decisions, dead ends, open questions and the next step. While the cache is still warm the
  session's own model writes it from the cache; once it is cold, Sonnet writes it from the
  transcript, which costs less than re-sending.
- **Sidebar marks** on the session's title: ⏳ expiring, 📝 handoff written, ❄️ cold, 🔥 kept warm,
  ↪️ continued in a new session (kept until someone works in the old session again).
- **Cold-cache guard**: before a message goes into an expired cache, it asks where the message
  should go, with the estimated cost of sending here and of a new session from the handoff.
  Turn it off with the plugin's **Cold-cache guard** setting; messages are then sent without asking,
  and continuing in a new session is no longer offered (the handoff is still written).
- **Continue in new session**: from the guard above. Pick the new session and your message
  becomes its first prompt, in the same folder (or the same worktree). Nothing is archived; the
  old session is marked ↪️ and stops any keep-warm. A folder you haven't trusted gets no new
  session (it couldn't ask you to trust it); the toast says so and your message stays. Before the cache expires, the band above the
  prompt offers to write a handoff and to keep the cache warm.
- **Keep warm**: `/keepwarm` (until the next 09:00), `/keepwarm 3h`, `/keepwarm until 18:00` or
  `/keepwarm off`. It renews the cache
  one minute before it expires with a one-word request, and stops once the renewals would cost
  about one full re-send. Not offered on the 5-minute cache, where it doesn't pay off.
- **`/handoff`** writes a handoff now; **`/cache-stats`** shows what handoffs, new sessions and
  keep-warm cost and saved, across sessions (API-equivalent USD).

A new session started from a handoff names the session it continues in its first message and in
the handoff's front matter, so other mods can follow the move.

## Install

```
/plugin marketplace add herzuli/claude-cache-countdown
/plugin install cache-countdown@herzuli
```

It runs in the terminal and in the Claude desktop app; the sidebar marks, the guard dialog and new
sessions need the desktop app.

## Notes

- A closed laptop lid stops keep-warm and the handoff timer; a timer that wakes too late skips
  the handoff rather than pay the re-send it exists to avoid, and says so in the band.
- The countdown, handoff and keep-warm state survive an app restart: each session's copy is kept in
  the plugin's store and dropped after 30 days without use.
- Costs are estimates from list prices, per model.

## Develop

```
claude plugin validate plugins/cache-countdown
claude plugin test plugins/cache-countdown
```

## License

MIT
