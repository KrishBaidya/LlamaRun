import type { Turn, TurnToolCall } from './conversation'
import type { HistoryImage, HistoryMessage, ToolBridge } from './types'

/** The tools a request offers, by name. */
export function offeredTools(bridge: ToolBridge | undefined): Set<string> {
  return new Set((bridge?.tools ?? []).map((t) => t.name))
}

/**
 * The earlier conversation as a request's turns. An earlier reply that called tools goes back as real tool
 * calls and results, the way the model made them: sent as text, models copied the text and wrote
 * "[earlier tool call …]" into their reply in place of calling the tool. A reply goes back as text when the
 * request offers no tools, or not every tool it used: providers can refuse calls to tools they weren't given.
 * Its results are as recalled (older ones shortened) and are never turned into stubs again (`cleared`), so the
 * start of the request stays the same from round to round and the prompt cache keeps covering it.
 */
export function historyTurns(history: HistoryMessage[], offered: Set<string>): Turn[] {
  const turns: Turn[] = []
  let seq = 0
  const user = (content: string, images?: HistoryImage[]): void => {
    const last = turns[turns.length - 1]
    // Two user turns in a row (a note added at the end of a reply, then the next message) go as one.
    if (last?.role === 'user') {
      last.content = last.content ? `${last.content}\n\n${content}` : content
      if (images?.length) last.images = [...(last.images ?? []), ...images]
      return
    }
    turns.push({ role: 'user', content, ...(images?.length ? { images } : {}) })
  }
  for (const m of history) {
    if (m.role === 'user') {
      user(m.content, m.images)
      continue
    }
    const rounds = m.rounds
    if (!rounds?.length || !rounds.every((r) => r.calls.every((c) => offered.has(c.name)))) {
      if (m.content) turns.push({ role: 'assistant', content: m.content })
      continue
    }
    for (const round of rounds) {
      if (round.calls.length) {
        const calls: TurnToolCall[] = round.calls.map((c) => ({ id: `earlier_${++seq}`, name: c.name, args: c.args }))
        turns.push({ role: 'assistant', content: round.text, toolCalls: calls })
        round.calls.forEach((c, i) =>
          turns.push({ role: 'tool', toolCallId: calls[i].id, toolName: c.name, content: c.result, ...(c.isError ? { isError: true } : {}), cleared: true })
        )
      } else if (round.text) turns.push({ role: 'assistant', content: round.text })
      if (round.note) user(round.note)
    }
  }
  return turns
}
