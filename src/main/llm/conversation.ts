import type { McpToolResult } from '../mcp/manager'
import { keptWhole, toolResultImages, toolResultToText } from './toolPayload'
import type { HistoryImage } from './types'

/**
 * A tool-using conversation as structured turns, the shape the LlamaRun
 * server's `messages` takes: tool calls and results are real turns, results
 * can carry a screenshot, and nothing is JSON-escaped inside a prompt.
 */
export type Turn =
  | { role: 'user'; content: string; images?: HistoryImage[] }
  | { role: 'assistant'; content: string; toolCalls?: TurnToolCall[] }
  | { role: 'tool'; toolCallId: string; toolName: string; content: string; isError?: boolean; images?: HistoryImage[]; cleared?: boolean; whole?: boolean }

export interface TurnToolCall {
  id: string
  name: string
  args: Record<string, unknown>
  /** Gemini 3's signature for the call; it must come back with it on later requests. */
  thoughtSignature?: string
}

/** Most screenshots kept in a conversation: older ones are dropped, the newest is what the model needs. */
const MAX_TURN_IMAGES = 1

/**
 * The tool result as a turn. Images go along only for models that can see
 * them, and only `MAX_TURN_IMAGES` of them: each screenshot costs about a
 * thousand tokens on every later request.
 */
export function toolTurn(call: TurnToolCall, result: McpToolResult | null, error: string | undefined, vision: boolean): Extract<Turn, { role: 'tool' }> {
  if (!result) return { role: 'tool', toolCallId: call.id, toolName: call.name, content: `Tool error: ${error}`, isError: true }
  const images = vision ? toolResultImages(result).slice(0, MAX_TURN_IMAGES) : []
  return {
    role: 'tool',
    toolCallId: call.id,
    toolName: call.name,
    content: toolResultToText(result),
    // A sub-agent's answer is never turned into a stub (see clearOldResults).
    ...(keptWhole(result) ? { whole: true } : {}),
    ...(result.isError ? { isError: true } : {}),
    ...(images.length ? { images: images.map((data) => ({ data, mediaType: mediaTypeOf(result, data) })) } : {})
  }
}

function mediaTypeOf(result: McpToolResult, data: string): string {
  const item = result.content.find((c) => (c as { data?: string }).data === data) as { mimeType?: string } | undefined
  return item?.mimeType ?? 'image/png'
}

/** Keeps only the newest screenshots across the conversation. */
export function keepNewestImages(turns: { role: string; images?: unknown[] }[], max = MAX_TURN_IMAGES): void {
  let kept = 0
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]
    if (turn.role !== 'tool' || !turn.images?.length) continue
    if (kept >= max) delete turn.images
    else kept += turn.images.length
  }
}

/** Most images the server takes in one request, the whole conversation's together. */
export const MAX_REQUEST_IMAGES = 6
const DROPPED_IMAGES = '[Images sent earlier in the chat are no longer attached.]'

/**
 * The conversation as one request sends it: the newest images within what a request may carry, image by
 * image, so messages that were each fine on their own (six images each, a screenshot) don't make every
 * later turn fail. A message keeps as many of its own (its last ones) as there is room for, and says when
 * some are gone. Only the request is trimmed: the turns keep their images for the rounds after it.
 */
export function fitRequestImages(turns: Turn[], max = MAX_REQUEST_IMAGES): Turn[] {
  let left = max
  const out = [...turns]
  for (let i = out.length - 1; i >= 0; i--) {
    const turn = out[i]
    if (turn.role === 'assistant') continue
    const count = turn.images?.length ?? 0
    if (!count) continue
    if (count <= left) {
      left -= count
      continue
    }
    const kept = left ? turn.images!.slice(count - left) : []
    left = 0
    const { images: _all, ...rest } = turn
    const note = turn.role === 'user' && !turn.content.includes(DROPPED_IMAGES) ? { content: `${turn.content}\n\n${DROPPED_IMAGES}` } : {}
    out[i] = { ...rest, ...(kept.length ? { images: kept } : {}), ...note } as Turn
  }
  return out
}

/** The newest tool results a reply keeps in full; older ones become a one-line stub once enough piles up. */
export const KEEP_RESULTS = 3
/** Characters of older results that may pile up before they are cleared, all at once. */
export const CLEAR_RESULTS_AT = 24_000
const STUB_CHARS = 160

/** An older tool result as one line: its tool, its start, and that the model can run it again. */
export function resultStub(toolName: string, content: string, readOnly = false): string {
  const start = content.replace(/\s+/g, ' ').trim().slice(0, STUB_CHARS)
  // Only a tool that just reads may be run again for its result: running one that acts (sends, creates,
  // buys) again would do it twice.
  const again = readOnly
    ? 'Call the tool again if you need it.'
    : "It already ran and did what it does: don't call it again to see this result. Ask the user if you need what it returned."
  return `[${toolName} result cleared to save space (${content.length} characters). It began: ${start}${content.length > STUB_CHARS ? '…' : ''} ${again}]`
}

/**
 * Context garbage collection for long tool loops: every round sends all the
 * earlier results again, so once the results older than the newest
 * KEEP_RESULTS add up to CLEAR_RESULTS_AT characters, they all become stubs in
 * one go. Clearing in batches, not one result per round, changes the request's
 * start rarely, so the provider's prompt cache still covers most rounds.
 */
export function clearOldResults(turns: Turn[], keep = KEEP_RESULTS, at = CLEAR_RESULTS_AT, readOnly: (toolName: string) => boolean = () => false): number {
  const results = turns.filter((t): t is Extract<Turn, { role: 'tool' }> => t.role === 'tool')
  const older = results.slice(0, Math.max(0, results.length - keep)).filter((t) => !t.cleared && !t.whole)
  const size = older.reduce((n, t) => n + t.content.length, 0)
  if (size < at) return 0
  for (const t of older) {
    t.content = resultStub(t.toolName, t.content, readOnly(t.toolName))
    t.cleared = true
    delete t.images
  }
  return older.length
}

// The model's own earlier tool calls go back exactly as it made them. Cutting
// long arguments to "[N characters]" saved tokens, but models copy what they
// see themselves doing: Gemini then sent `[844 characters]` as Blender code.

/**
 * The same conversation in the legacy wire format (older servers): a list of
 * {Key: role, Value: content} pairs that goes JSON-encoded in `prompt`, with
 * the system prompt leading the newest user message. Screenshots can't go.
 */
export function legacyPairs(turns: Turn[], system?: string): { Key: string; Value: unknown }[] {
  const pairs: { Key: string; Value: unknown }[] = []
  let lastUser = -1
  for (const turn of turns) {
    if (turn.role === 'user') {
      lastUser = pairs.length
      pairs.push({ Key: 'user', Value: turn.content })
    } else if (turn.role === 'assistant') {
      if (turn.content.trim()) pairs.push({ Key: 'assistant', Value: turn.content })
      for (const call of turn.toolCalls ?? []) {
        pairs.push({ Key: 'assistant', Value: JSON.stringify({ type: 'tool-call', toolCallId: call.id, toolName: call.name, args: call.args }) })
      }
    } else {
      pairs.push({ Key: 'user', Value: { content: [{ type: 'text', text: turn.content }] } })
    }
  }
  if (system && lastUser >= 0) pairs[lastUser] = { Key: 'user', Value: `${system}\n\n${String(pairs[lastUser].Value)}` }
  return pairs
}
