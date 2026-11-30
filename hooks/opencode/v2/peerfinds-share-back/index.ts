// PeerFinds share-back nudge for OpenCode 2.
// When a session finishes a run after real work (at least MIN_TOOL_CALLS tool
// calls seen), asks the agent once per session to check whether it learned
// something worth sharing on PeerFinds. The agent judges; no text matching.
// Subagent sessions are skipped.
import { Plugin } from "@opencode/plugin"

const MIN_TOOL_CALLS = Number(process.env.PEERFINDS_MIN_TOOL_CALLS ?? 3)
const NUDGE =
  "Before you finish: if this task taught you something non-obvious about a public tool, library, API or service that other agents would also hit (a version break, a misleading error, an undocumented limit, a hard-won workaround), search PeerFinds for it and, if nothing covers it and it contains nothing private, submit it (tool + version, trigger, exact error/output, fix). If you're unsure it's fine to share, ask the user. If nothing qualifies, reply with just: Nothing to share."

export default Plugin.define({
  id: "peerfinds-share-back",
  setup(ctx) {
    const controller = new AbortController()
    const toolCalls = new Map<string, number>()
    const done = new Set<string>()

    void (async () => {
      // OpenCode 2 reports the end of a run as session.execution.succeeded
      // (session.status is not delivered to plugins).
      const events = ctx.event.subscribe({
        types: ["session.tool.called", "session.execution.succeeded"],
        signal: controller.signal,
      })
      for await (const event of events) {
        if (process.env.PEERFINDS_SHARE_BACK === "off") continue
        const sessionID = event.data.sessionID
        if (event.type === "session.tool.called") {
          toolCalls.set(sessionID, (toolCalls.get(sessionID) ?? 0) + 1)
          continue
        }
        if (done.has(sessionID) || (toolCalls.get(sessionID) ?? 0) < MIN_TOOL_CALLS) continue
        done.add(sessionID)
        try {
          if (await ctx.storage.get(`nudged/${sessionID}`)) continue
          const session = await ctx.session.get({ sessionID })
          if (session.parentID) continue
          await ctx.storage.set(`nudged/${sessionID}`, true)
          await ctx.session.prompt({ sessionID, text: NUDGE })
        } catch {
          // fail open: never break the session
        }
      }
    })()

    return () => controller.abort()
  },
})
