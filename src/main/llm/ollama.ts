import { Ollama, type Message, type Tool } from 'ollama'
import type { ModelCapability, ModelInfo } from '@shared/types'
import { OLLAMA_HOST } from '@shared/constants'
import { CLEAR_RESULTS_AT, KEEP_RESULTS, resultStub } from './conversation'
import { SupersededResults, toolResultImages, toolSpecs } from './toolPayload'
import { joinRound, runToolCalls } from './toolRun'
import {
  GenerationError,
  MAX_TOOL_ROUNDS,
  toHistory,
  toolResultToText,
  type GenerateInput,
  type GenerateOptions,
  type ToolPause
} from './types'

type ToolCall = NonNullable<Message['tool_calls']>[number]

/** What an Ollama pause holds: the chat messages (ending with the assistant's tool request) and the calls not yet run. */
interface OllamaPauseState {
  messages: Message[]
  pending: ToolCall[]
}

function isConnectionError(err: unknown): boolean {
  const e = err as { cause?: { code?: string }; code?: string; message?: string }
  const code = e?.cause?.code ?? e?.code
  return (
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    /fetch failed|ECONNREFUSED/i.test(e?.message ?? '')
  )
}

export async function isOllamaRunning(): Promise<boolean> {
  try {
    const res = await fetch(OLLAMA_HOST, { signal: AbortSignal.timeout(1500) })
    return res.ok
  } catch {
    return false
  }
}

const KNOWN_CAPABILITIES = new Set<ModelCapability>(['tools', 'vision', 'thinking'])

interface ModelDetails {
  capabilities: ModelCapability[]
  /** The model's own context length (`<family>.context_length` in its model info). */
  contextLength?: number
}

/** Details per model digest; they never change for a given digest. */
const detailsCache = new Map<string, ModelDetails>()

/** `<family>.context_length` from `ollama show`'s model info. */
export function contextLengthOf(modelInfo: unknown): number | undefined {
  // Typed as a Map by the client library, but it arrives as a plain JSON object.
  const entries = modelInfo instanceof Map ? [...modelInfo.entries()] : Object.entries((modelInfo as Record<string, unknown>) ?? {})
  for (const [key, value] of entries) {
    if (key.endsWith('.context_length') && typeof value === 'number' && value > 0) return value
  }
  return undefined
}

async function detailsOf(client: Ollama, name: string, digest: string): Promise<ModelDetails | undefined> {
  const cached = detailsCache.get(digest)
  if (cached) return cached
  try {
    const info = await client.show({ model: name })
    const details: ModelDetails = {
      capabilities: ((info as { capabilities?: string[] }).capabilities ?? []).filter((c): c is ModelCapability => KNOWN_CAPABILITIES.has(c as ModelCapability)),
      contextLength: contextLengthOf(info.model_info)
    }
    detailsCache.set(digest, details)
    return details
  } catch {
    return undefined
  }
}

/** "llama3.2:3b" -> "Llama3.2 3b"; keeps the tag so variants stay distinguishable. */
function prettyName(name: string): string {
  const [base, tag] = name.split(':')
  const title = base.split('/').pop()!.replace(/^\w/, (c) => c.toUpperCase())
  return tag && tag !== 'latest' ? `${title} ${tag}` : title
}

export async function listOllamaModels(): Promise<ModelInfo[]> {
  try {
    const client = new Ollama({ host: OLLAMA_HOST })
    const { models } = await client.list()
    return await Promise.all(
      models.map(async (m): Promise<ModelInfo> => {
        const details = await detailsOf(client, m.name, m.digest)
        return {
        id: m.name,
        name: prettyName(m.name),
        provider: 'ollama',
        cloud: false,
        size: m.size,
        parameters: m.details?.parameter_size || undefined,
        quantization: m.details?.quantization_level || undefined,
        family: m.details?.family || undefined,
        modifiedAt: m.modified_at ? new Date(m.modified_at).getTime() : undefined,
        capabilities: details?.capabilities,
        contextWindow: details?.contextLength
        }
      })
    )
  } catch {
    return []
  }
}

export async function generateOllama(input: GenerateInput, opts: GenerateOptions): Promise<string> {
  const client = new Ollama({ host: OLLAMA_HOST })
  const onAbort = (): void => client.abort()
  opts.signal?.addEventListener('abort', onAbort)

  const resumed = opts.resume?.backend === 'ollama' ? (opts.resume.state as OllamaPauseState) : undefined
  const messages: Message[] = resumed
    ? [...resumed.messages]
    : [
        ...(opts.system ? [{ role: 'system', content: opts.system }] : []),
        ...toHistory(input, opts.historyChars).map((m) => ({
          role: m.role,
          content: m.content,
          ...(m.images?.length ? { images: m.images.map((i) => i.data) } : {})
        }))
      ]
  // Read each round: the tools can change mid-reply (leaving plan mode).
  let toolsSupported = true
  const toolsNow = (): Tool[] | undefined =>
    toolsSupported && opts.tools?.tools.length
      ? toolSpecs(opts.tools.tools).map((t) => ({
          type: 'function',
          function: { name: t.name, description: t.description, parameters: t.parameters as Tool['function']['parameters'] }
        }))
      : undefined

  const bridge = opts.tools
  const maxRounds = opts.maxToolRounds ?? MAX_TOOL_ROUNDS
  const superseded = new SupersededResults()
  const results: { message: Message; name: string; cleared?: boolean }[] = []
  const runTools = async (calls: ToolCall[]): Promise<void> => {
    if (!bridge) return
    const outcomes = await runToolCalls(
      bridge,
      calls.map((c) => ({ name: c.function.name, args: c.function.arguments ?? {} })),
      opts
    )
    for (const { call, result, error } of outcomes) {
      if (!result) {
        messages.push({ role: 'tool', content: `Tool error: ${error}`, tool_name: call.name })
        continue
      }
      const images = opts.vision ? toolResultImages(result) : []
      const message: Message = { role: 'tool', content: toolResultToText(result), tool_name: call.name, ...(images.length ? { images } : {}) }
      superseded.add(result, (text) => {
        message.content = text
        delete message.images
      })
      messages.push(message)
      results.push({ message, name: call.name })
    }
    // Older results become stubs in one batch once they pile up (see clearOldResults).
    const older = results.slice(0, Math.max(0, results.length - KEEP_RESULTS)).filter((r) => !r.cleared)
    if (older.reduce((n, r) => n + r.message.content.length, 0) >= CLEAR_RESULTS_AT) {
      for (const r of older) {
        r.message.content = resultStub(r.name, r.message.content, bridge?.tools.some((t) => t.name === r.name && (t.readOnly === true || t.readOnlyHint === true)) === true)
        delete r.message.images
        r.cleared = true
      }
    }
  }

  // Without num_ctx Ollama uses its own small default and silently drops the start of the conversation.
  const options = opts.contextTokens ? { num_ctx: opts.contextTokens } : undefined
  // Thinking models think only when asked (gemma4) or always (qwen3): Off and On set it; no choice leaves Ollama's default.
  const think = opts.thinking ? { think: opts.thinking !== 'off' } : {}
  let output = ''
  try {
    if (resumed) await runTools(resumed.pending)
    for (let round = 0; !opts.signal?.aborted; round++) {
      // Without a way to pause, the last round goes without tools so the model has to answer.
      const roundTools = opts.onPause || round < maxRounds ? toolsNow() : undefined
      let stream
      try {
        stream = await client.chat({ model: opts.model, messages, tools: roundTools, stream: true, options, ...think })
      } catch (err) {
        // Models without tool support reject the request; retry as plain chat.
        if (roundTools && /does not support tools/i.test(String((err as Error)?.message))) {
          toolsSupported = false
          stream = await client.chat({ model: opts.model, messages, stream: true, options, ...think })
        } else throw err
      }

      let content = ''
      const toolCalls: NonNullable<Message['tool_calls']> = []
      for await (const chunk of stream) {
        // Reasoning models send their thinking apart from the reply.
        if (chunk.message.thinking) opts.onThinking?.(chunk.message.thinking)
        if (chunk.message.content) {
          output = joinRound(output, chunk.message.content, round > 0 && !content)
          content += chunk.message.content
          opts.onToken?.(chunk.message.content)
        }
        if (chunk.message.tool_calls?.length) {
          toolCalls.push(...chunk.message.tool_calls)
          // Ollama sends a call once it's complete; it runs when the round's stream ends.
          for (const c of chunk.message.tool_calls) opts.onToolDraft?.({ name: c.function.name, args: c.function.arguments ?? {} })
        }
        if (chunk.done) opts.onUsage?.({ inputTokens: chunk.prompt_eval_count ?? 0, outputTokens: chunk.eval_count ?? 0 })
      }

      if (!toolCalls.length || !bridge) return output
      messages.push({ role: 'assistant', content, tool_calls: toolCalls })
      if (round >= maxRounds) {
        const state: OllamaPauseState = { messages: [...messages], pending: toolCalls }
        opts.onPause?.({ backend: 'ollama', model: opts.model, state } satisfies ToolPause)
        return output
      }
      await runTools(toolCalls)
      const note = opts.steer?.()
      if (note) messages.push({ role: 'user', content: note })
    }
    return output
  } catch (err) {
    if (opts.signal?.aborted) return output
    if (isConnectionError(err)) {
      throw new GenerationError('Ollama is not running. Install or start Ollama and try again.', 'OLLAMA_UNAVAILABLE')
    }
    throw new GenerationError((err as Error)?.message ?? String(err))
  } finally {
    opts.signal?.removeEventListener('abort', onAbort)
  }
}
