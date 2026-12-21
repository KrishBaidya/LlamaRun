import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatEvent, ChatMessage, MessagePart, ToolPart } from '../src/shared/types'

// A model that says something, calls a tool, then answers: the shape of a real tool-using reply.
const model = vi.hoisted(() => ({
  script: null as null | ((opts: Record<string, unknown>) => Promise<string>),
  groups: [] as { provider: string; label: string; models: Record<string, unknown>[] }[]
}))
vi.mock('../src/main/llm', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/llm')>()
  return {
    ...real,
    modelCatalog: async () => ({ groups: model.groups, ollamaRunning: false }),
    generate: (_input: unknown, opts: Record<string, unknown>) => model.script!(opts)
  }
})

const { appendText, appendThinking, finishTool, recallLimits, replaceText, replyForModel, textOf, toolPart } = await import('../src/main/chats/parts')
const { chatService, historyFor } = await import('../src/main/chats/service')
const { pluginHost } = await import('../src/main/plugins/host')
const { joinRound, runToolCalls } = await import('../src/main/llm/toolRun')

describe('message parts', () => {
  it('keeps text and tool calls in the order they happened', () => {
    const parts: MessagePart[] = []
    appendText(parts, 'Let me ')
    appendText(parts, 'open Notepad.')
    const tool = toolPart('t1', 'computer_open', 'Computer use', { app: 'Notepad' })
    parts.push(tool)
    finishTool(tool, { content: [{ type: 'text', text: 'Opened Notepad.' }, { type: 'image', data: 'x', mimeType: 'image/png' }] })
    appendText(parts, 'Done.')
    expect(parts).toEqual([
      { type: 'text', text: 'Let me open Notepad.' },
      { type: 'tool', id: 't1', name: 'computer_open', server: 'Computer use', args: { app: 'Notepad' }, status: 'done', result: 'Opened Notepad.\n[image image/png]' },
      { type: 'text', text: 'Done.' }
    ])
    expect(textOf(parts)).toBe('Let me open Notepad.\n\nDone.')
  })

  it('marks failed calls and cuts long results and arguments for storage', () => {
    const failed = toolPart('t2', 'run_command', 'Llama Run', { command: 'x'.repeat(5000) })
    finishTool(failed, null, 'denied')
    expect(failed.status).toBe('error')
    expect(failed.result).toBe('Tool error: denied')
    expect(String(failed.args!.command).length).toBeLessThan(1100)
    const long = toolPart('t3', 'web_fetch', 'Llama Run', {})
    finishTool(long, { content: [{ type: 'text', text: 'y'.repeat(20_000) }] })
    expect(long.result!.length).toBeLessThan(12_100)
    const errored = toolPart('t4', 'computer_click', 'Computer use', {})
    finishTool(errored, { content: [{ type: 'text', text: 'refused' }], isError: true })
    expect(errored.status).toBe('error')
  })

  it("puts a plugin's rewritten text after the tool calls", () => {
    const parts: MessagePart[] = [{ type: 'text', text: 'a' }, toolPart('t', 'x', 's', {}), { type: 'text', text: 'b' }]
    expect(replaceText(parts, 'rewritten').map((p) => p.type)).toEqual(['tool', 'text'])
  })

  it('joins rounds with a paragraph break, never mid-line', () => {
    expect(joinRound('Let me check.', 'Done.', true)).toBe('Let me check.\n\nDone.')
    expect(joinRound('Let me check.\n', 'Done.', true)).toBe('Let me check.\nDone.')
    expect(joinRound('', 'Done.', true)).toBe('Done.')
    expect(joinRound('Hel', 'lo', false)).toBe('Hello')
  })
})

describe('what later turns see of earlier tool calls', () => {
  const reply = (id: string, parts: MessagePart[]): ChatMessage => ({ id, role: 'assistant', content: textOf(parts), parts, status: 'done', createdAt: 0 })
  const used = (name: string, result: string): ToolPart => ({ type: 'tool', id: name, name, server: 's', args: { app: 'Notepad' }, status: 'done', result })

  it("keeps every reply's tool results: the newest in full, older ones shortened", () => {
    const older = reply('a', [used('get_holdings', 'x'.repeat(5000)), { type: 'text', text: 'Here is your portfolio.' }])
    const recent1 = reply('b', [{ type: 'text', text: 'Typing.' }, used('computer_type', 'Typed')])
    const recent2 = reply('c', [used('computer_key', 'Saved')])
    const limits = recallLimits([older, recent1, recent2])
    expect([...limits.keys()]).toEqual(['a', 'b', 'c'])
    expect(limits.get('a')).toBeLessThan(limits.get('b')!)
    expect(replyForModel(recent1, limits.get('b')!)).toBe('Typing.\n(Tool computer_type was used with {"app":"Notepad"}. It returned: Typed)')
    expect(replyForModel(older, limits.get('a')!)).toContain('x'.repeat(200))
    expect(replyForModel(older, limits.get('a')!)).not.toContain('x'.repeat(201))
    expect(replyForModel(older, false)).toBe('Here is your portfolio.')
  })

  it('feeds that record into the history sent with the next message', () => {
    const user = (content: string): ChatMessage => ({ id: content, role: 'user', content, status: 'done', createdAt: 0 })
    const history = historyFor([user('open notepad'), reply('r', [used('computer_open', 'Opened Notepad. Window 77'), { type: 'text', text: 'Opened.' }]), user('now type hi')])
    expect(history[1]).toEqual({
      role: 'assistant',
      content: '(Tool computer_open was used with {"app":"Notepad"}. It returned: Opened Notepad. Window 77)\nOpened.',
      // The same reply step by step, so it goes back to the model as a real call and result (see historyTurns).
      rounds: [
        { text: '', calls: [{ name: 'computer_open', args: { app: 'Notepad' }, result: 'Opened Notepad. Window 77' }] },
        { text: 'Opened.', calls: [] }
      ]
    })
  })
})

describe('running tool calls', () => {
  const bridge = (order: string[], sequential = false) => ({
    tools: [
      { name: 'a', server: 'one', description: '', inputSchema: {} },
      { name: 'b', server: 'two', description: '', inputSchema: {} }
    ],
    sequential: () => sequential,
    call: async (name: string) => {
      order.push(`start ${name}`)
      await new Promise((done) => setTimeout(done, name === 'a' ? 20 : 1))
      order.push(`end ${name}`)
      return { content: [{ type: 'text', text: name }] }
    }
  })

  it('runs independent calls together and returns results in the order asked', async () => {
    const order: string[] = []
    const started: string[] = []
    const out = await runToolCalls(bridge(order), [{ name: 'a', args: {} }, { name: 'b', args: {} }], { model: 'm', onTool: (c) => started.push(`${c.server}:${c.name}`) })
    expect(order).toEqual(['start a', 'start b', 'end b', 'end a'])
    expect(out.map((o) => o.call.name)).toEqual(['a', 'b'])
    expect(started).toEqual(['one:a', 'two:b'])
  })

  it('runs desktop actions one at a time', async () => {
    const order: string[] = []
    await runToolCalls(bridge(order, true), [{ name: 'a', args: {} }, { name: 'b', args: {} }], { model: 'm' })
    expect(order).toEqual(['start a', 'end a', 'start b', 'end b'])
  })
})

describe('a chat reply with tools', () => {
  afterEach(() => vi.restoreAllMocks())

  it("sends the thinking level chosen for the chat, fitted to the model's levels", async () => {
    vi.spyOn(pluginHost, 'beforeTextGeneration').mockResolvedValue({ cancel: false, input_text: 'hi', model: '' } as never)
    vi.spyOn(pluginHost, 'afterTextGeneration').mockImplementation(async (_i, response) => ({ response_text: response }) as never)
    model.groups = [
      { provider: 'gemini', label: 'Gemini', models: [{ id: 'flash', name: 'Flash', provider: 'gemini', cloud: true, capabilities: ['thinking'], thinking: { levels: ['low', 'medium', 'high'], default: 'medium' } }] }
    ]
    const seen: unknown[] = []
    model.script = async (opts) => {
      seen.push(opts.thinking)
      return 'ok'
    }
    await chatService.ask(null, 'hi', { model: 'flash', ephemeral: true, thinking: 'high' }).done
    // Minimal isn't one of Flash's levels: it gets low, as the server would.
    await chatService.ask(null, 'hi', { model: 'flash', ephemeral: true, thinking: 'minimal' }).done
    await chatService.ask(null, 'hi', { model: 'flash', ephemeral: true }).done
    model.groups = []
    expect(seen).toEqual(['high', 'low', undefined])
    // The file's first replies load the chat service's modules: slow when every test file runs at once.
  }, 20_000)

  it("shows a thinking model's thoughts between tool calls, apart from the reply, and never sends them back", async () => {
    vi.spyOn(pluginHost, 'beforeTextGeneration').mockResolvedValue({ cancel: false, input_text: 'make a pdf', model: '' } as never)
    vi.spyOn(pluginHost, 'afterTextGeneration').mockImplementation(async (_i, response) => ({ response_text: response }) as never)
    model.script = async (opts) => {
      const onThinking = opts.onThinking as (t: string) => void
      const onTool = opts.onTool as (c: { id: string; name: string; server: string; args: Record<string, unknown> }) => void
      const onToolResult = opts.onToolResult as (id: string, r: unknown) => void
      const onToken = opts.onToken as (t: string) => void
      onThinking('**Checking the tools** I need ')
      onThinking('reportlab.')
      onTool({ id: 'c1', name: 'run_command', server: 'Llama Run', args: { command: 'python -V' } })
      onToolResult('c1', { content: [{ type: 'text', text: 'Python 3.14' }] })
      onToken('Done.')
      return 'Done.'
    }
    const events: ChatEvent[] = []
    const listener = (e: ChatEvent): void => void events.push(e)
    chatService.on('event', listener)
    const message = await chatService.ask(null, 'make a pdf', { model: 'm', ephemeral: true }).done
    chatService.off('event', listener)

    expect(message.content).toBe('Done.')
    expect(message.parts?.[0]).toEqual({ type: 'thinking', text: '**Checking the tools** I need reportlab.' })
    expect(message.parts?.map((p) => p.type)).toEqual(['thinking', 'tool', 'text'])
    expect(events.flatMap((e) => (e.type === 'thinking' ? [e.text] : [])).join('')).toBe('**Checking the tools** I need reportlab.')
    expect(replyForModel(message, true)).not.toContain('reportlab.')
    const parts: MessagePart[] = []
    appendThinking(parts, 'a')
    appendThinking(parts, 'b')
    appendText(parts, 'c')
    expect(parts).toEqual([{ type: 'thinking', text: 'ab' }, { type: 'text', text: 'c' }])
  })

  it('streams text, tool cards and results in order, and saves them on the message', async () => {
    vi.spyOn(pluginHost, 'beforeTextGeneration').mockResolvedValue({ cancel: false, input_text: 'open notepad', model: '' } as never)
    vi.spyOn(pluginHost, 'afterTextGeneration').mockImplementation(async (_i, response) => ({ response_text: response }) as never)
    model.script = async (opts) => {
      const onToken = opts.onToken as (t: string) => void
      const onTool = opts.onTool as (c: { id: string; name: string; server: string; args: Record<string, unknown> }) => void
      const onToolResult = opts.onToolResult as (id: string, r: unknown) => void
      onToken('Opening it.')
      onTool({ id: 'call-1', name: 'computer_open', server: 'Computer use', args: { app: 'Notepad' } })
      onToolResult('call-1', { content: [{ type: 'text', text: 'Opened Notepad.' }] })
      onToken('Done.')
      return 'Opening it.\n\nDone.'
    }
    const events: ChatEvent[] = []
    const listener = (e: ChatEvent): void => void events.push(e)
    chatService.on('event', listener)
    const { done } = chatService.ask(null, 'open notepad', { model: 'm', ephemeral: true })
    const message = await done
    chatService.off('event', listener)

    expect(message.content).toBe('Opening it.\n\nDone.')
    expect(message.tools).toEqual([{ name: 'computer_open', server: 'Computer use' }])
    expect(message.parts).toEqual([
      { type: 'text', text: 'Opening it.' },
      { type: 'tool', id: 'call-1', name: 'computer_open', server: 'Computer use', args: { app: 'Notepad' }, status: 'done', result: 'Opened Notepad.' },
      { type: 'text', text: 'Done.' }
    ])
    // The window sees the text before the card, the card while it runs, then its result.
    const kinds = events.filter((e) => ['delta', 'tool', 'tool-done'].includes(e.type)).map((e) => (e.type === 'tool' ? `tool:${e.part?.status}` : e.type))
    expect(kinds.slice(0, 3)).toEqual(['delta', 'tool:running', 'tool-done'])
    expect(kinds.at(-1)).toBe('delta')
  })

  it("never adds a plugin's private turn to the saved chat it names, nor a saved turn to a private chat", async () => {
    vi.spyOn(pluginHost, 'beforeTextGeneration').mockImplementation(async (input) => ({ cancel: false, input_text: input, model: '' }) as never)
    vi.spyOn(pluginHost, 'afterTextGeneration').mockImplementation(async (_i, response) => ({ response_text: response }) as never)
    model.script = async () => 'ok'
    const { chatStore } = await import('../src/main/chats/store')
    const via = { plugin: 'Edith', voice: true as const }
    const saved = chatService.ask(null, 'kept question', { model: 'm', via, ephemeral: false })
    await saved.done
    // The plugin turned saving off but still holds the saved chat's id.
    const secret = chatService.ask(saved.chatId, 'private question', { model: 'm', via, ephemeral: true })
    await secret.done
    expect(secret.chatId).not.toBe(saved.chatId)
    expect(chatStore.get(saved.chatId)!.messages.map((m) => m.content)).toEqual(['kept question', 'ok'])
    expect(chatStore.get(secret.chatId)!.ephemeral).toBe(true)
    // And back: a saved turn doesn't continue the private chat.
    const kept = chatService.ask(secret.chatId, 'kept again', { model: 'm', via, ephemeral: false })
    await kept.done
    expect(kept.chatId).not.toBe(secret.chatId)
    expect(chatStore.get(kept.chatId)!.ephemeral).toBeUndefined()
    // A chat of the same kind carries on as before.
    const more = chatService.ask(secret.chatId, 'still private', { model: 'm', via, ephemeral: true })
    await more.done
    expect(more.chatId).toBe(secret.chatId)
  })
})
