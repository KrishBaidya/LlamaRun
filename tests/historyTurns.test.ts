import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage, MessagePart, ToolPart } from '../src/shared/types'

// A fake Ollama that records each request and answers with text.
const ollama = vi.hoisted(() => ({ requests: [] as { messages: Record<string, unknown>[]; tools?: unknown }[], noTools: false }))
vi.mock('ollama', () => ({
  Ollama: class {
    abort(): void {}
    async chat(req: { messages: Record<string, unknown>[]; tools?: unknown }): Promise<AsyncIterable<unknown>> {
      if (ollama.noTools && req.tools) throw new Error('registry.ollama.ai/library/tiny does not support tools')
      ollama.requests.push({ ...req, messages: req.messages.map((m) => ({ ...m })) })
      return (async function* () {
        yield { message: { content: 'Done.' } }
      })()
    }
  }
}))

const { historyFor } = await import('../src/main/chats/service')
const { historyTurns } = await import('../src/main/llm/history')
const { generateCloud } = await import('../src/main/llm/cloud')
const { generateOllama } = await import('../src/main/llm/ollama')

const user = (content: string): ChatMessage => ({ id: content, role: 'user', content, status: 'done', createdAt: 0 })
const reply = (id: string, parts: MessagePart[]): ChatMessage => ({ id, role: 'assistant', content: '', parts, status: 'done', createdAt: 0 })
const call = (id: string, name: string, args: Record<string, unknown>, result: string, status: ToolPart['status'] = 'done'): ToolPart => ({
  type: 'tool',
  id,
  name,
  server: 's',
  args,
  status,
  result
})
const tool = (name: string) => ({ name, server: 's', description: '', inputSchema: {} })
const bridge = (...names: string[]) => ({ tools: names.map(tool), call: async () => ({ content: [{ type: 'text', text: 'ok' }] }) })

// A chat where the model started a sub-agent, messaged it, then answered, and the user asked again.
const chat = [
  user('check the logs with a helper'),
  reply('r1', [
    { type: 'text', text: 'Starting a helper.' },
    call('1', 'agent_run', { task: 'read the logs' }, 'Started agent d85177.'),
    call('2', 'agent_message', { id: 'd85177', text: 'anything odd?' }, 'Two timeouts at 03:12.'),
    { type: 'text', text: 'The helper found two timeouts.' }
  ]),
  user('ask it about the second one')
]

afterEach(() => {
  vi.unstubAllGlobals()
  ollama.requests.length = 0
  ollama.noTools = false
})

describe('earlier tool calls in the next request', () => {
  it('go back as real calls and results, never as text the model could copy', () => {
    const turns = historyTurns(historyFor(chat), new Set(['agent_run', 'agent_message']))
    expect(turns.map((t) => t.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'assistant', 'user'])
    const calls = turns[1].role === 'assistant' ? turns[1].toolCalls! : []
    expect(turns[1].content).toBe('Starting a helper.')
    expect(calls.map((c) => [c.name, c.args])).toEqual([
      ['agent_run', { task: 'read the logs' }],
      ['agent_message', { id: 'd85177', text: 'anything odd?' }]
    ])
    // Each result names its own call.
    expect(turns.slice(2, 4).map((t) => (t.role === 'tool' ? [t.toolCallId, t.content] : []))).toEqual([
      [calls[0].id, 'Started agent d85177.'],
      [calls[1].id, 'Two timeouts at 03:12.']
    ])
    expect(new Set(calls.map((c) => c.id)).size).toBe(2)
    expect(turns[4]).toEqual({ role: 'assistant', content: 'The helper found two timeouts.' })
    expect(JSON.stringify(turns)).not.toMatch(/earlier tool call|was used with/)
  })

  it('go back as text when the request no longer offers a tool the reply used', () => {
    const turns = historyTurns(historyFor(chat), new Set(['agent_run']))
    expect(turns.map((t) => t.role)).toEqual(['user', 'assistant', 'user'])
    expect(turns[1].content).toContain('(Tool agent_message was used with {"id":"d85177","text":"anything odd?"}. It returned: Two timeouts at 03:12.)')
    expect(historyTurns(historyFor(chat), new Set()).map((t) => t.role)).toEqual(['user', 'assistant', 'user'])
  })

  it('put what the user added mid-reply after the results it followed, as their own turn', () => {
    const steered = [
      user('tidy the folder'),
      reply('r', [call('1', 'list_files', {}, 'a.txt b.txt'), { type: 'steer', text: 'skip b.txt' }, call('2', 'delete_file', { path: 'a.txt' }, 'Deleted.')]),
      user('thanks')
    ]
    const turns = historyTurns(historyFor(steered), new Set(['list_files', 'delete_file']))
    expect(turns.map((t) => t.role)).toEqual(['user', 'assistant', 'tool', 'user', 'assistant', 'tool', 'user'])
    expect(turns[3].content).toBe('skip b.txt')
    // A note at the very end of a reply joins the next message rather than making two user turns in a row.
    const endNote = [user('go'), reply('r', [call('1', 'list_files', {}, 'a.txt'), { type: 'steer', text: 'and b' }]), user('next')]
    const joined = historyTurns(historyFor(endNote), new Set(['list_files']))
    expect(joined.map((t) => t.role)).toEqual(['user', 'assistant', 'tool', 'user'])
    expect(joined[3].content).toBe('and b\n\nnext')
  })

  it('leave out an argument that was cut when stored, rather than show the cut', () => {
    const code = `${'x = 1\n'.repeat(400)}`
    const long = [user('run it'), reply('r', [call('1', 'run_code', { code: `${code.slice(0, 1000)}…[${code.length - 1000} more characters]`, lang: 'py' }, 'ok')]), user('again')]
    const turns = historyTurns(historyFor(long), new Set(['run_code']))
    const sent = turns[1].role === 'assistant' ? turns[1].toolCalls![0] : undefined
    expect(sent?.args).toEqual({ lang: 'py' })
    expect(turns[2].content).toBe('(Long arguments not repeated here: code.)\nok')
    expect(JSON.stringify(turns)).not.toContain('more characters]')
  })

  it('reach a cloud model as real turns that stay the same from round to round', async () => {
    const bodies: { messages: Record<string, unknown>[] }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)))
        const parts = bodies.length === 1 ? [{ text: { type: 'tool-call', toolCallId: 'c1', toolName: 'agent_message', input: { id: 'd85177', text: 'and the second?' } } }] : [{ text: { type: 'text-delta', text: 'Done.' } }]
        return new Response([...parts, { done: 'True' }].map((p) => JSON.stringify(p)).join(''), { status: 200 })
      })
    )
    await generateCloud(historyFor(chat), { model: 'm', token: 't', tools: bridge('agent_run', 'agent_message') } as never)
    const [first, second] = bodies.map((b) => b.messages)
    expect(first.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'assistant', 'user'])
    expect(first[2]).not.toHaveProperty('cleared')
    // The earlier part of the request is unchanged in the next round, so the prompt cache covers it.
    expect(second.slice(0, first.length)).toEqual(first)
    expect(JSON.stringify(bodies)).not.toMatch(/earlier tool call/)
  })

  it('reach a local model as tool_calls and tool messages, and as text when it has no tool support', async () => {
    await generateOllama(historyFor(chat), { model: 'llama3.2', tools: bridge('agent_run', 'agent_message') } as never)
    const sent = ollama.requests[0].messages
    expect(sent.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'assistant', 'user'])
    expect(sent[1].tool_calls).toEqual([
      { function: { name: 'agent_run', arguments: { task: 'read the logs' } } },
      { function: { name: 'agent_message', arguments: { id: 'd85177', text: 'anything odd?' } } }
    ])
    expect(sent[3]).toEqual({ role: 'tool', content: 'Two timeouts at 03:12.', tool_name: 'agent_message' })

    ollama.noTools = true
    await generateOllama(historyFor(chat), { model: 'tiny', tools: bridge('agent_run', 'agent_message') } as never)
    const plain = ollama.requests[1].messages
    expect(plain.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(plain.some((m) => 'tool_calls' in m)).toBe(false)
  })
})
