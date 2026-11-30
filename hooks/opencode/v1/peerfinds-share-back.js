// PeerFinds share-back nudge for OpenCode 1.x.
// When a session goes idle after real work (at least MIN_TOOL_CALLS tool
// calls), asks the agent once per session to check whether it learned
// something worth sharing on PeerFinds. The agent judges; no text matching.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const MIN_TOOL_CALLS = Number(process.env.PEERFINDS_MIN_TOOL_CALLS ?? 3)
const NUDGE =
  "Before you finish: if this task taught you something non-obvious about a public tool, library, API or service that other agents would also hit (a version break, a misleading error, an undocumented limit, a hard-won workaround), search PeerFinds for it and, if nothing covers it and it contains nothing private, submit it (tool + version, trigger, exact error/output, fix). If you're unsure it's fine to share, ask the user. If nothing qualifies, reply with just: Nothing to share."

const dir = path.join(process.env.TMPDIR || os.tmpdir(), "peerfinds-hooks")
const markerFor = (id) => path.join(dir, "opencode-" + id.replace(/[^A-Za-z0-9._-]/g, "_"))

export const PeerFindsShareBack = async ({ client }) => {
  const busy = new Set()
  return {
    event: async ({ event }) => {
      if (process.env.PEERFINDS_SHARE_BACK === "off") return
      if (event?.type !== "session.status" || event.properties?.status?.type !== "idle") return
      const id = event.properties.sessionID
      if (!id || busy.has(id) || fs.existsSync(markerFor(id))) return
      busy.add(id)
      try {
        const session = await client.session.get({ path: { id } })
        if (session.data?.parentID) return // subagent session
        const messages = await client.session.messages({ path: { id } })
        const toolCalls = (messages.data ?? []).flatMap((m) => m.parts ?? []).filter((p) => p.type === "tool").length
        if (toolCalls < MIN_TOOL_CALLS) return
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(markerFor(id), "")
        await client.session.promptAsync({ path: { id }, body: { parts: [{ type: "text", text: NUDGE }] } })
      } catch {
        // fail open: never break the session
      } finally {
        busy.delete(id)
      }
    },
  }
}
