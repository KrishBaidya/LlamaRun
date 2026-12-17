import type { ChatMessage, MessagePart, ToolPart } from '@shared/types'
import type { McpToolResult } from '../mcp/manager'
import { keptWhole, toolResultToText } from '../llm/toolPayload'
import type { HistoryRound } from '../llm/types'

/**
 * An assistant reply as it happened: the text the model wrote between tool
 * calls, and each call with its arguments and result, in order (like
 * Claude Code's transcript). The chat window draws these in place.
 */

/** Longest tool result kept with a chat; the model saw the full one at the time. */
const MAX_STORED_RESULT = 12_000
/** Longest single argument value kept (typed text, code). */
const MAX_STORED_ARG = 1000
/**
 * How much of an older reply's tool results later turns see: a line, like the
 * stubs a long reply leaves (see clearOldResults). Every later request sent the
 * old results again; the model can run a tool again when it needs the data.
 */
const MAX_RECALLED_RESULT = 200
/** The newest replies with tool calls, whose results later turns see in full (as stored). */
const RECALL_FULL = 2

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…[${text.length - max} more characters]`
}

function trimArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) out[key] = typeof value === 'string' ? cut(value, MAX_STORED_ARG) : value
  return out
}

/** Adds streamed thinking: onto the last thinking part, or as a new one. */
export function appendThinking(parts: MessagePart[], text: string): void {
  const last = parts[parts.length - 1]
  if (last?.type === 'thinking') last.text += text
  else parts.push({ type: 'thinking', text })
}

/** Adds streamed text: onto the last text part, or as a new one after a tool call. */
export function appendText(parts: MessagePart[], text: string): void {
  const last = parts[parts.length - 1]
  if (last?.type === 'text') last.text += text
  else parts.push({ type: 'text', text })
}

export function toolPart(id: string, name: string, server: string, args: Record<string, unknown>): ToolPart {
  return { type: 'tool', id, name, server, args: trimArgs(args), status: 'running' }
}

/** Records how a call ended: its result as text (images left out), or the error it threw. */
export function finishTool(part: ToolPart, result: McpToolResult | null, error?: string): void {
  part.status = !result || result.isError ? 'error' : 'done'
  // A sub-agent's answer is kept whole, and later turns read all of it (see replyForModel).
  part.result = result && keptWhole(result) ? toolResultToText(result) : cut(result ? toolResultToText(result, MAX_STORED_RESULT * 2) : `Tool error: ${error ?? 'failed'}`, MAX_STORED_RESULT)
  if (result?.steps?.length) part.steps = result.steps.slice(0, 200)
  if (result?.agent) part.agent = result.agent
  if (result?.session) part.session = result.session
  if (result?.app) part.app = result.app
}

/** The reply's text, rounds separated by a blank line: what `content` holds. */
export function textOf(parts: MessagePart[]): string {
  return parts
    .filter((p): p is Extract<MessagePart, { type: 'text' }> => p.type === 'text')
    .map((p) => p.text.trim())
    .filter(Boolean)
    .join('\n\n')
}

/**
 * What a reply ends with: its text after the last tool call (the summary a
 * sub-agent or sub-session hands back), else its last text. A reply without
 * tool calls is all answer.
 */
export function finalText(parts: MessagePart[]): string {
  const tail = textOf(parts.slice(parts.findLastIndex((p) => p.type === 'tool') + 1))
  if (tail) return tail
  return parts.findLast((p): p is Extract<MessagePart, { type: 'text' }> => p.type === 'text' && Boolean(p.text.trim()))?.text.trim() ?? ''
}

/** A plugin's after-hook rewrote the reply: its text replaces the model's, after the tool calls. */
export function replaceText(parts: MessagePart[], text: string): MessagePart[] {
  return [...parts.filter((p) => p.type !== 'text'), ...(text ? [{ type: 'text' as const, text }] : [])]
}

/** A cut argument ends like this (see trimArgs). */
const CUT_ARG = /…\[\d+ more characters\]$/

/** What later turns see of a call's result: all of a sub-agent's answer, else up to `limit`. */
function recalled(p: ToolPart, limit: number): string {
  const text = p.result?.trim() ?? ''
  return p.agent ? text : cut(text, limit)
}

/**
 * What the model reads for one of its earlier replies, as text: its text and each tool call with what came
 * back, so data it fetched (a portfolio, a file) is still there in later turns. `recall` is how much of each
 * result to keep (true: all that was stored; false: text only). Requests that can take tool calls get the
 * same reply as real calls instead (roundsForModel). This is for the ones that can't, so it reads as a note
 * about the call, never as call syntax the model could copy in place of calling a tool.
 */
export function replyForModel(message: ChatMessage, recall: number | boolean): string {
  if (recall === false || !message.parts?.some((p) => p.type === 'tool')) return message.content
  const limit = recall === true ? MAX_STORED_RESULT : recall
  return message.parts
    .map((p) => {
      if (p.type === 'text') return p.text.trim()
      if (p.type === 'thinking') return ''
      if (p.type === 'steer') return `(The user added while you worked: ${p.text})`
      const args = p.args && Object.keys(p.args).length ? ` with ${JSON.stringify(p.args)}` : ''
      const result = recalled(p, limit)
      const outcome = p.status === 'error' ? ` It failed${result ? `: ${result}` : '.'}` : result ? ` It returned: ${result}` : ''
      return `(Tool ${p.name} was used${args}.${outcome})`
    })
    .filter(Boolean)
    .join('\n')
}

/**
 * The same reply step by step, for requests that take tool calls: each step's text, its calls with their
 * results (as much as `recall` keeps, like replyForModel), and what the user added after them. Undefined for
 * a reply without tool calls, or when results aren't recalled.
 */
export function roundsForModel(message: ChatMessage, recall: number | boolean): HistoryRound[] | undefined {
  if (recall === false || !message.parts?.some((p) => p.type === 'tool')) return undefined
  const limit = recall === true ? MAX_STORED_RESULT : recall
  const rounds: HistoryRound[] = []
  let round: HistoryRound = { text: '', calls: [] }
  const next = (): void => {
    if (round.text || round.calls.length || round.note) rounds.push(round)
    round = { text: '', calls: [] }
  }
  for (const p of message.parts) {
    if (p.type === 'thinking') continue
    if (p.type === 'text') {
      // Text after a step's calls starts the next step, as it did when the model wrote it.
      if (round.calls.length || round.note) next()
      const text = p.text.trim()
      if (text) round.text = round.text ? `${round.text}\n\n${text}` : text
      continue
    }
    if (p.type === 'steer') {
      // Notes went in after a round's results, all at once (see the chat's steer()).
      round.note = round.note ? `${round.note}\n\n${p.text}` : p.text
      continue
    }
    if (round.note) next()
    // A long argument was cut when it was stored. The call goes back without it, so the model never sees
    // (and copies) a "…[N more characters]" value; its result says what was left out.
    const args: Record<string, unknown> = {}
    const left: string[] = []
    for (const [key, value] of Object.entries(p.args ?? {})) {
      if (typeof value === 'string' && CUT_ARG.test(value)) left.push(key)
      else args[key] = value
    }
    const result = recalled(p, limit) || (p.status === 'running' ? 'The reply was cut off before this finished.' : 'No output.')
    round.calls.push({
      name: p.name,
      args,
      result: left.length ? `(Long arguments not repeated here: ${left.join(', ')}.)\n${result}` : result,
      ...(p.status === 'error' ? { isError: true } : {})
    })
  }
  next()
  return rounds
}

/** How much of each reply's tool results later turns see: the newest few in full, older ones shortened. */
export function recallLimits(messages: ChatMessage[]): Map<string, number> {
  const withTools = messages.filter((m) => m.role === 'assistant' && m.parts?.some((p) => p.type === 'tool'))
  return new Map(withTools.map((m, i) => [m.id, i >= withTools.length - RECALL_FULL ? MAX_STORED_RESULT : MAX_RECALLED_RESULT]))
}

/**
 * A model turn the server finished after the app was cut off from it, put in
 * place of what the reply had saved of that turn. A tool call that had already
 * run keeps its result; the others show as not run (or cut off while running),
 * and Continue lets the model ask again.
 */
export function applySavedTurn(
  message: ChatMessage,
  turn: { text: string; thinking: string; toolCalls: { id: string; name: string; args: Record<string, unknown> }[] }
): void {
  const parts = (message.parts ??= [])
  const at = message.round
  // The calls of this turn the live reply showed, in order. Their ids are the app's own (see runToolCalls),
  // never the model's, so a call is matched by its place among them, its name and its arguments.
  const live = at && at.parts <= parts.length ? parts.slice(at.parts).filter((p): p is ToolPart => p.type === 'tool') : []
  if (at && at.parts <= parts.length) {
    parts.length = at.parts
    const last = parts[parts.length - 1]
    if (last && 'text' in last && last.type !== 'steer') last.text = last.text.slice(0, at.tail)
  }
  if (turn.thinking) appendThinking(parts, turn.thinking)
  if (turn.text) appendText(parts, turn.text)
  for (const [i, call] of turn.toolCalls.entries()) {
    const shown = live[i]
    const before = shown && shown.name === call.name && JSON.stringify(shown.args) === JSON.stringify(trimArgs(call.args)) ? shown : undefined
    if (before && before.status !== 'running') {
      parts.push(before)
      continue
    }
    const part = before ?? toolPart(call.id, call.name, 'Llama Run', call.args)
    finishTool(part, null, before ? 'Llama Run closed while this ran: it may not have finished.' : 'Not run: Llama Run closed first.')
    parts.push(part)
  }
  message.content = textOf(parts)
}
