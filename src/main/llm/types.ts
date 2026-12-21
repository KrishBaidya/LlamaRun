import type { GenerationErrorCode, McpToolInfo, ThinkingChoice } from '@shared/types'
import type { McpToolResult } from '../mcp/manager'

export { keptWhole, toolResultToText } from './toolPayload'

export class GenerationError extends Error {
  constructor(
    message: string,
    readonly code: GenerationErrorCode = 'UNKNOWN'
  ) {
    super(message)
  }
}

export interface ToolBridge {
  tools: McpToolInfo[]
  /**
   * `scope.signal` stops this call (a sub-agent's own stop); otherwise the turn's signal does. `scope.changes`
   * is the message whose change list (Undo) the call's file edits go in: a background sub-agent's turn has its
   * own; otherwise they go in the reply's.
   */
  call(name: string, args: Record<string, unknown>, scope?: { signal?: AbortSignal; changes?: string }): Promise<McpToolResult>
  /** Tools that must not run at the same time as others (they act on the user's desktop). */
  sequential?(name: string): boolean
}

/** A tool call as the model made it, for showing it while it runs. */
export interface ToolCallInfo {
  /** Unique within the reply. */
  id: string
  name: string
  server: string
  args: Record<string, unknown>
}

/**
 * A tool call the model is still writing: its name, and the arguments so far (partial values
 * cut where the stream is). Lets the chat say "Editing studio.py…" before the call is complete.
 */
export interface ToolDraft {
  /** The provider's id for the call, when it has one. */
  id?: string
  name: string
  args: Record<string, unknown>
}

/** One prior turn of a conversation, oldest first. The last entry is the new user message. */
export interface HistoryMessage {
  role: 'user' | 'assistant'
  /** The turn as text. For a reply with tool calls, the text form of `rounds`, for requests that can't take real calls. */
  content: string
  /** User turns: attached images, for vision models. */
  images?: HistoryImage[]
  /**
   * Assistant turns that called tools: the reply step by step, so its calls and results go back to the model
   * as real tool calls (see llm/history.ts). Sent as text instead, models copied the text and wrote
   * "[earlier tool call …]" in place of calling the tool.
   */
  rounds?: HistoryRound[]
}

/** One step of an earlier reply: what the model wrote, the tools it called with what came back, then anything the user added. */
export interface HistoryRound {
  text: string
  calls: HistoryToolCall[]
  /** What the user (or a background sub-agent) added while the reply ran, after this step's calls. */
  note?: string
}

export interface HistoryToolCall {
  name: string
  args: Record<string, unknown>
  /** The result as later turns see it: shortened for older replies. */
  result: string
  isError?: boolean
}

export interface HistoryImage {
  /** Base64, without a data: prefix. */
  data: string
  mediaType: string
}

export type GenerateInput = string | HistoryMessage[]

/**
 * Roughly 15k tokens of earlier conversation: the cut for callers that don't
 * size history to the model (plugins' llm.generate). Chats size it from the
 * model's context window and compact before it fills (see chats/compact.ts),
 * so for them this cut is only a last safety net.
 */
const MAX_HISTORY_CHARS = 60_000

export function toHistory(input: GenerateInput, budget = MAX_HISTORY_CHARS): HistoryMessage[] {
  if (typeof input === 'string') return [{ role: 'user', content: input }]
  // Keep the newest turns that fit; the latest message always goes.
  let used = 0
  let start = input.length
  while (start > 0) {
    const size = input[start - 1].content.length
    if (start < input.length && used + size > budget) break
    used += size
    start--
  }
  // Start on a user turn so the model never sees a reply without its question.
  while (start < input.length - 1 && input[start].role !== 'user') start++
  return input.slice(start)
}

export interface GenerateOptions {
  model: string
  /** Cloud models: what asked, for the account's usage by source ("plugin:<id>"; typed chats are "chat"). */
  source?: string
  signal?: AbortSignal
  onToken?: (text: string) => void
  /** Cloud models: the server took the request (answered it with a reply stream), so the conversation left this computer. */
  onAccepted?: () => void
  /** A thinking model's summary of its reasoning, as it streams (shown to the user, not part of the reply). */
  onThinking?: (text: string) => void
  /**
   * The model is writing a tool call (call it again as more arguments arrive). Optional: a
   * provider that can't see calls until they're complete just never calls it.
   */
  onToolDraft?: (draft: ToolDraft) => void
  /** A tool call is about to run. */
  onTool?: (call: ToolCallInfo) => void
  /** A tool call finished (`result`), or threw (`error`). */
  onToolResult?: (id: string, result: McpToolResult | null, error?: string) => void
  /** Cloud models: the id of the model turn being asked for, which the server keeps if the app is cut off from it. */
  onRound?: (requestId: string) => void
  /** MCP tools the model may call. Omit for a plain text completion. */
  tools?: ToolBridge
  /**
   * Extra instructions for this generation only (e.g. "replies are read aloud").
   * Not part of the chat history.
   */
  system?: string
  /**
   * Cloud models: the same for every request of one chat (its id), so the
   * provider can route them to the same prompt cache. Not sent when absent.
   */
  cacheKey?: string
  /** Most characters of history to send (defaults to MAX_HISTORY_CHARS). */
  historyChars?: number
  /** Ollama: context window for this request (`num_ctx`), from the model's own size or the user's override. */
  contextTokens?: number
  /** The model can see images: tool results' images (screenshots) are sent along. */
  vision?: boolean
  /** Ollama: token counts for each request of the turn (one per tool round), as Ollama reports them. */
  onUsage?: (usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number; reasoningTokens?: number }) => void
  /**
   * How hard a thinking model thinks (see resolveThinking): a level for cloud
   * models, `off`/`on` for Ollama's `think`. Absent: the model's own default.
   */
  thinking?: ThinkingChoice
  /**
   * Between tool rounds: what the user sent to this reply while it worked,
   * added to the conversation as their message before the next request.
   */
  steer?: () => string | undefined
}
