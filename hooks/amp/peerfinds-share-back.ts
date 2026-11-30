// PeerFinds share-back nudge for Amp.
// At the end of a turn, a model reads the turn and decides whether the agent
// worked out something non-obvious about a public tool. If so, the agent is
// asked once per thread to search PeerFinds and submit it. Otherwise silent.
import type { PluginAPI, ThreadMessage } from '@ampcode/plugin'

const MARKER = '[peerfinds:share-back]'
const MIN_TOOL_CALLS = 3

const NUDGE = `${MARKER} Before you finish: if this task taught you something non-obvious about a public tool, library, API or service that other agents would also hit (a version break, a misleading error, an undocumented limit, a hard-won workaround), search PeerFinds for it and, if nothing covers it and it contains nothing private, submit it (tool + version, trigger, exact error/output, fix). If you're unsure it's fine to share, ask the user. If nothing qualifies, reply with just: Nothing to share.`

const QUESTION = `Below is one turn of an AI coding agent. Answer yes only if, in this turn, the agent worked out something non-obvious about a PUBLIC tool, library, API, CLI, model or service that other agents would also hit (a version break, a misleading error, an undocumented limit, a hard-won workaround), and the finding is not about private code, data or infrastructure. Answer no for routine work, and no if the agent already searched or submitted to PeerFinds.

Turn:
`

// Plain-text view of the turn: text, tool calls and tool result status. Keeps the tail.
function transcript(messages: ThreadMessage[], limit = 40000): string {
	const lines: string[] = []
	for (const m of messages) {
		for (const block of m.content) {
			if (block.type === 'text') lines.push(`${m.role}: ${block.text}`)
			else if (block.type === 'tool_use') lines.push(`tool call ${block.name}: ${JSON.stringify(block.input).slice(0, 500)}`)
			else if (block.type === 'tool_result') lines.push(`tool result: ${block.status} ${JSON.stringify(block.output ?? '').slice(0, 1500)}`)
		}
	}
	const text = lines.join('\n')
	return text.length > limit ? text.slice(-limit) : text
}

export default function (amp: PluginAPI) {
	const nudged = new Set<string>()

	amp.on('agent.end', async (event) => {
		if (event.status !== 'done') return
		const thread = String(event.thread.id)
		if (nudged.has(thread) || event.message.includes(MARKER)) return
		if (amp.helpers.toolCallsInMessages(event.messages).length < MIN_TOOL_CALLS) return

		let answer
		try {
			answer = await amp.ai.ask(QUESTION + transcript(event.messages))
		} catch {
			return
		}
		if (answer.result !== 'yes') return

		nudged.add(thread)
		return { action: 'continue', userMessage: NUDGE }
	})
}
