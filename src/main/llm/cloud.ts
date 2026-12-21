import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { request, serverUrl, SessionChangedError } from '../server/client'
import { DraftArgs, LABEL_KEYS } from '@shared/toolDraft'
import { clearOldResults, fitRequestImages, keepNewestImages, legacyPairs, toolTurn, type Turn, type TurnToolCall } from './conversation'
import { historyTurns, offeredTools } from './history'
import { JsonObjectStreamParser } from './streamParser'
import { SupersededResults, toolSpecs } from './toolPayload'
import { joinRound, runToolCalls } from './toolRun'
import { GenerationError, toHistory, type GenerateInput, type GenerateOptions } from './types'

const GENERATE_PATH = '/api/v1/llm/generate'
export const GENERATE_URL = serverUrl(GENERATE_PATH)

/**
 * Fires when the server has counted a request against the account's usage
 * (a reply started, or the plan/quota check answered), so the account can be re-read.
 */
export const cloudUsage = new EventEmitter<{ changed: [] }>()

/** Turns a non-OK generate response into the error the chat shows. */
async function responseError(res: Response): Promise<GenerationError> {
  if (res.status === 401 || res.status === 403) {
    return new GenerationError('Not Authenticated. Try Signing In Again!!', 'NOT_AUTHENTICATED')
  }
  const text = await res.text().catch(() => '')
  let detail = text.slice(0, 200)
  let code: string | undefined
  try {
    const parsed = JSON.parse(text) as { error?: string; message?: string; code?: string }
    detail = parsed.error ?? parsed.message ?? detail
    code = parsed.code
  } catch {
    // not JSON
  }
  if (res.status === 402 || code === 'PLAN_REQUIRED') {
    return new GenerationError(detail || 'This model needs LlamaRun Pro.', 'PLAN_REQUIRED')
  }
  if (res.status === 429 || code === 'QUOTA_EXCEEDED') {
    return new GenerationError(detail || 'You have used all of this month’s cloud model requests.', 'QUOTA_EXCEEDED')
  }
  return new GenerationError(`LlamaRun server returned HTTP ${res.status}${detail ? `: ${detail}` : ''}`)
}

/**
 * Servers that take structured `messages` (with screenshots in tool results)
 * versus only `prompt`. Learned from the first refusal, then kept for the session.
 */
let structuredSupported = true

/** For tests: forget what was learned about the server. */
export function setStructuredSupported(value: boolean): void {
  structuredSupported = value
}

/** A 400 from a server that requires `prompt`: it predates structured messages. */
async function wantsPrompt(res: Response): Promise<boolean> {
  if (res.status !== 400) return false
  try {
    const body = (await res.clone().json()) as { code?: string; issues?: { path?: string }[] } | null
    return body?.code === 'INVALID_BODY' && Boolean(body.issues?.some((i) => i.path === 'prompt'))
  } catch {
    return false
  }
}

/** One event of the backend's stream (Vercel AI SDK fullStream-style), usually wrapped as `{ text: event }`. */
export interface CloudStreamEvent {
  type?: 'text-delta' | 'tool-call' | string
  text?: string
  textDelta?: string
  delta?: string
  toolCallId?: string
  toolName?: string
  /** AI SDK 5+ tool-input-start / tool-input-delta: the call's id. */
  id?: string
  /** AI SDK 4 tool-call-delta: more of the call's JSON arguments. */
  argsTextDelta?: string
  /** Gemini 3 signs tool calls here; the signature goes back with the call. */
  providerMetadata?: { google?: { thoughtSignature?: string } }
  /** AI SDK 4 */
  args?: unknown
  /** AI SDK 5+ */
  input?: unknown
  arguments?: unknown
}

export interface CloudStreamPart extends Omit<CloudStreamEvent, 'text'> {
  done?: string | boolean
  text?: CloudStreamEvent | string
  error?: string
}

export interface CloudToolCall {
  id?: string
  name: string
  args: Record<string, unknown>
  thoughtSignature?: string
}

/** The event inside a part: parts are `{ text: {...} }`, but accept a bare event too. */
function eventOf(part: CloudStreamPart): CloudStreamEvent {
  return part.text && typeof part.text === 'object' ? part.text : (part as CloudStreamEvent)
}

/** Text carried by a text-delta event (`text` in AI SDK 5, `textDelta` in 4). */
export function textOf(part: CloudStreamPart): string {
  const e = eventOf(part)
  if (e.type !== 'text-delta') return ''
  const value = e.text ?? e.textDelta ?? e.delta
  return typeof value === 'string' ? value : ''
}

/** A step's token counts, in the server's usage event. */
export function usageOf(part: CloudStreamPart): { inputTokens: number; outputTokens: number; cachedInputTokens: number; reasoningTokens: number } | null {
  const e = eventOf(part) as Record<string, unknown>
  if (e.type !== 'usage') return null
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  return { inputTokens: n(e.inputTokens), outputTokens: n(e.outputTokens), cachedInputTokens: n(e.cachedInputTokens), reasoningTokens: n(e.reasoningTokens) }
}

/** A thinking model's summary of its reasoning, in a reasoning-delta event. */
export function thinkingOf(part: CloudStreamPart): string {
  const e = eventOf(part)
  if (e.type !== 'reasoning-delta') return ''
  const value = e.text ?? e.delta
  return typeof value === 'string' ? value : ''
}

/**
 * The tool call in a tool-call event. Arguments arrive as `args` (AI SDK 4),
 * `input` (AI SDK 5+) or `arguments`, as an object or a JSON string.
 */
export function toolCallOf(part: CloudStreamPart): CloudToolCall | null {
  const e = eventOf(part)
  if (e.type !== 'tool-call' || !e.toolName) return null
  let raw = e.input ?? e.args ?? e.arguments
  if (typeof raw === 'string') {
    try {
      raw = raw.trim() ? JSON.parse(raw) : {}
    } catch {
      raw = {}
    }
  }
  const args = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const signature = e.providerMetadata?.google?.thoughtSignature
  return { id: e.toolCallId, name: e.toolName, args, ...(typeof signature === 'string' && signature ? { thoughtSignature: signature } : {}) }
}

/**
 * A tool call the model is still writing: its start (AI SDK 5+ `tool-input-start`, 4
 * `tool-call-streaming-start`) or more of its JSON arguments (`tool-input-delta`,
 * `tool-call-delta`). Null for anything else.
 */
export function toolInputOf(part: CloudStreamPart): { id: string; name?: string; delta: string } | null {
  const e = eventOf(part)
  const id = e.id ?? e.toolCallId
  if (typeof id !== 'string' || !id) return null
  if (e.type === 'tool-input-start' || e.type === 'tool-call-streaming-start') return { id, name: e.toolName, delta: '' }
  if (e.type === 'tool-input-delta') return { id, name: e.toolName, delta: typeof e.delta === 'string' ? e.delta : '' }
  if (e.type === 'tool-call-delta') return { id, name: e.toolName, delta: typeof e.argsTextDelta === 'string' ? e.argsTextDelta : '' }
  return null
}

/** The request body for one round: structured turns for current servers, the JSON-encoded pairs in `prompt` for older ones. */
export function cloudBody(turns: Turn[], system: string | undefined, structured: boolean): Record<string, unknown> {
  if (structured) {
    // `cleared` and `whole` are ours (see clearOldResults), not part of the wire format.
    const messages = turns.map((t) => (t.role === 'tool' && (t.cleared || t.whole) ? (({ cleared: _c, whole: _w, ...rest }) => rest)(t) : t))
    return { messages, ...(system ? { system } : {}) }
  }
  const pairs = legacyPairs(turns, system)
  const body: Record<string, unknown> = { prompt: pairs.length === 1 ? String(pairs[0].Value) : JSON.stringify(pairs) }
  // Older servers read images for the newest message only.
  const last = turns[turns.length - 1]
  if (last?.role === 'user' && last.images?.length) body.images = last.images
  return body
}

/**
 * Generates through the LlamaRun backend proxy: `{messages, system, model,
 * Tools?, thinking?}` in, concatenated JSON parts out. Tool calls and their
 * results go as real turns, and a result's screenshot goes with it for vision
 * models. Older servers that only take `prompt` get the conversation as a
 * JSON-encoded list of {Key, Value} pairs, the WinUI app's format.
 */
export async function generateCloud(
  input: GenerateInput,
  opts: GenerateOptions & { token: string; session?: number }
): Promise<string> {
  if (!opts.token) {
    throw new GenerationError('Not Authenticated. Try Signing In Again!!', 'NOT_AUTHENTICATED')
  }

  const turns: Turn[] = historyTurns(toHistory(input, opts.historyChars), offeredTools(opts.tools))
  const system = opts.system
  const bridge = opts.tools
  const superseded = new SupersededResults()
  const runTools = async (calls: TurnToolCall[]): Promise<void> => {
    if (!bridge) return
    const outcomes = await runToolCalls(bridge, calls, opts)
    outcomes.forEach(({ result, error }, i) => {
      const turn = toolTurn(calls[i], result, error, Boolean(opts.vision))
      if (result) {
        superseded.add(result, (text) => {
          turn.content = text
          delete turn.images
        })
      }
      turns.push(turn)
    })
    keepNewestImages(turns)
    clearOldResults(turns, undefined, undefined, (name) => bridge?.tools.some((t) => t.name === name && (t.readOnly === true || t.readOnlyHint === true)) === true)
  }

  let output = ''

  for (let round = 0; ; round++) {
    let structured = structuredSupported
    // If the app closes mid-turn the server finishes this turn and keeps it under this id; Stop drops it.
    // Only for a chat reply, which saves the id before the request (onRound) to collect the turn later:
    // nothing would ever collect a sub-agent's, a summary's or a plugin's, so the server keeps none of those.
    const requestId = opts.onRound ? randomUUID() : undefined
    if (requestId) opts.onRound?.(requestId)
    const dropOnStop = (): void => {
      if (requestId) dropSavedTurn(requestId)
    }
    opts.signal?.addEventListener('abort', dropOnStop, { once: true })
    const bodyFor = (): Record<string, unknown> => {
      // keepUntilConfirmed: the server keeps the turn until the app says it has stored it (confirmSavedTurns), not
      // only when the app is cut off from it, so one that arrived as the app closed is still there to collect.
      const body: Record<string, unknown> = { ...cloudBody(fitRequestImages(turns), system, structured), model: opts.model, ...(requestId ? { requestId, keepUntilConfirmed: true } : {}) }
      // A level only: off/on are Ollama's, and the server takes levels.
      if (opts.thinking && opts.thinking !== 'off' && opts.thinking !== 'on') body.thinking = opts.thinking
      if (opts.source) body.source = opts.source
      if (opts.cacheKey) body.cacheKey = opts.cacheKey
      // Read each round: the tools can change mid-reply (leaving plan mode).
      const tools = bridge ? toolSpecs(bridge.tools) : undefined
      if (tools?.length) body.Tools = tools
      return body
    }

    let res: Response
    try {
      // Through the server client: a 401 refreshes the access token once and retries.
      // The first round sends the token the reply started with; later rounds read the current one (a
      // refreshed token, not the rejected one again). Every send checks the sign-in is still the same.
      const send = (): Promise<Response> =>
        request(GENERATE_PATH, { body: bodyFor(), auth: 'optional', token: round === 0 ? opts.token : undefined, session: opts.session, signal: opts.signal })
      res = await send()
      if (structured && (await wantsPrompt(res))) {
        // A server from before structured messages: send prompts from now on.
        structured = structuredSupported = false
        res = await send()
      }
    } catch (err) {
      if (opts.signal?.aborted) return output
      if (err instanceof SessionChangedError) throw new GenerationError(err.message, 'NOT_AUTHENTICATED')
      throw new GenerationError((err as Error).message.startsWith('Could not reach') ? (err as Error).message : `Could not reach LlamaRun server: ${(err as Error).message}`)
    }
    if (!res.ok || !res.body) {
      const error = await responseError(res)
      if (error.code === 'PLAN_REQUIRED' || error.code === 'QUOTA_EXCEEDED') cloudUsage.emit('changed')
      throw error
    }
    opts.onAccepted?.()
    cloudUsage.emit('changed')

    // A model can ask for several tools in one step; run them all.
    const toolCalls: CloudToolCall[] = []
    // Calls still being written, by id: their name and what their arguments say so far.
    const drafts = new Map<string, { name?: string; args: DraftArgs }>()
    let roundText = ''
    const parser = new JsonObjectStreamParser()
    const decoder = new TextDecoder()
    const reader = res.body.getReader()
    try {
      outer: for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        for (const part of parser.push(decoder.decode(value, { stream: true })) as CloudStreamPart[]) {
          if (part.error) throw new GenerationError(part.error)
          if (part.done !== undefined && String(part.done).toLowerCase() === 'true') break outer
          const text = textOf(part)
          if (text) {
            output = joinRound(output, text, round > 0 && !roundText)
            roundText += text
            opts.onToken?.(text)
            continue
          }
          const thought = thinkingOf(part)
          if (thought) {
            opts.onThinking?.(thought)
            continue
          }
          const usage = usageOf(part)
          if (usage) {
            opts.onUsage?.(usage)
            continue
          }
          const input = toolInputOf(part)
          if (input) {
            let draft = drafts.get(input.id)
            if (!draft) drafts.set(input.id, (draft = { args: new DraftArgs(LABEL_KEYS) }))
            const named = !draft.name && Boolean(input.name)
            draft.name ??= input.name
            // Each piece is read once: a long argument (a whole file) is skipped over, never read again.
            const changed = draft.args.push(input.delta)
            if (draft.name && (named || changed)) opts.onToolDraft?.({ id: input.id, name: draft.name, args: { ...draft.args.values } })
            continue
          }
          const call = toolCallOf(part)
          if (call) {
            toolCalls.push(call)
            // Complete now, but it runs only when the round's stream ends.
            opts.onToolDraft?.({ id: call.id, name: call.name, args: call.args })
          }
        }
      }
    } catch (err) {
      if (opts.signal?.aborted) return output
      throw err
    } finally {
      reader.releaseLock()
      // Read to the end (or failed): a Stop from now on drops nothing. The server keeps a finished turn until the
      // reply confirms it, once stored (chats/service, TO_CONFIRM).
      opts.signal?.removeEventListener('abort', dropOnStop)
    }

    if (!toolCalls.length || !bridge) return output
    // What the model said before calling its tools ("Let me open Notepad") stays with the calls.
    const calls = toolCalls.map(withId)
    turns.push({ role: 'assistant', content: roundText, toolCalls: calls })
    await runTools(calls)
    if (opts.signal?.aborted) return output
    const note = opts.steer?.()
    if (note) turns.push({ role: 'user', content: note })
  }
}

let callSeq = 0
/** Backends' call ids can be missing or repeat between rounds; a result must name exactly its call. */
function withId(call: CloudToolCall): TurnToolCall {
  return { ...call, id: call.id && call.id.length <= 200 ? call.id : `call_${++callSeq}` }
}

/**
 * A model turn the server finished after the app was cut off from it (GET /api/v1/llm/generate/:id), read as
 * the live stream would be: up to the end, or to the model's error, which the live reply would have failed with.
 */
export function readSavedTurn(wire: string): { text: string; thinking: string; toolCalls: TurnToolCall[]; error?: string } {
  let text = ''
  let thinking = ''
  const toolCalls: TurnToolCall[] = []
  for (const part of new JsonObjectStreamParser().push(wire) as CloudStreamPart[]) {
    if (part.error) return { text, thinking, toolCalls, error: String(part.error) }
    if (part.done !== undefined && String(part.done).toLowerCase() === 'true') break
    text += textOf(part)
    thinking += thinkingOf(part)
    const call = toolCallOf(part)
    if (call) toolCalls.push(withId(call))
  }
  return { text, thinking, toolCalls }
}

/** Tells the server to keep nothing of a turn: the user stopped it, or the app has collected it. */
export function dropSavedTurn(requestId: string): void {
  void releaseSavedTurn(requestId)
}

/** The same, and whether the server let it go (false: it couldn't be reached, so try again later). */
export async function releaseSavedTurn(requestId: string): Promise<boolean> {
  try {
    const res = await request(`${GENERATE_PATH}/${encodeURIComponent(requestId)}`, { method: 'DELETE', auth: 'optional', timeoutMs: 10_000 })
    return res.ok || res.status === 404
  } catch {
    return false
  }
}

/**
 * Tells the server these turns are stored here, so it keeps nothing of them: false when it couldn't be reached (try
 * again later). A server without this route (older) never kept them, so that counts as done.
 */
export async function confirmSavedTurns(requestIds: string[]): Promise<boolean> {
  if (!requestIds.length) return true
  try {
    const res = await request(`${GENERATE_PATH}/confirm`, { method: 'POST', body: { ids: requestIds }, auth: 'required', timeoutMs: 15_000 })
    return res.ok || res.status === 404 || res.status === 405
  } catch {
    return false
  }
}

/** Collects a turn the server kept (reading it changes nothing): done, still being finished (try again later), or gone. */
export async function collectSavedTurn(requestId: string): Promise<{ status: 'done'; wire: string; cut: boolean } | { status: 'running' } | { status: 'gone' }> {
  const res = await request(`${GENERATE_PATH}/${encodeURIComponent(requestId)}`, { auth: 'required', timeoutMs: 20_000 })
  if (res.status === 202) return { status: 'running' }
  // A server error is asked again later; only "not there" means it's gone. Anything else (signed out) waits for the next start.
  if (res.status >= 500 || res.status === 429) return { status: 'running' }
  if (res.status !== 404 && !res.ok) throw new Error(`Saved turn: HTTP ${res.status}`)
  if (!res.ok) return { status: 'gone' }
  const body = (await res.json().catch(() => null)) as { stream?: unknown; cut?: unknown } | null
  // cut: the reply was longer than the server keeps, so this is only its start.
  return typeof body?.stream === 'string' ? { status: 'done', wire: body.stream, cut: body.cut === true } : { status: 'gone' }
}
