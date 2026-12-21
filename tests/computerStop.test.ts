import { describe, expect, it, vi } from 'vitest'
import type { GenerateInput, GenerateOptions } from '../src/main/llm/types'

const { chatService } = await import('../src/main/chats/service')
const { chatStore } = await import('../src/main/chats/store')
const { agents } = await import('../src/main/chats/subagent')
const { indicator } = await import('../src/main/computer/indicator')
const { computer } = await import('../src/main/computer/tools')

/** A sub-agent that works until it's stopped. */
const worksUntilStopped = () =>
  vi.fn((_input: GenerateInput, opts: GenerateOptions) => new Promise<string>((resolve) => opts.signal!.addEventListener('abort', () => resolve(''))))

describe('Ctrl+Alt+Esc and a click on the "using your computer" card', () => {
  it("stop the chat's background sub-agents, which the reply's own Stop leaves running, and free the computer", async () => {
    const stop = vi.spyOn(computer, 'stop').mockResolvedValue()
    const chat = chatStore.create('m')
    chat.messages = [
      { id: 'ask', role: 'user', content: 'tidy my desktop', status: 'done', createdAt: 0 },
      { id: 'reply', role: 'assistant', content: 'A sub-agent is on it.', status: 'done', createdAt: 1 }
    ]
    chatStore.save(chat)
    const generate = worksUntilStopped()
    await agents.call(
      'agent_run',
      { task: 'click through the folders', background: true },
      { chatId: chat.id, parentMessageId: 'reply', bridge: undefined, model: 'm', readOnly: false, generate, optionsFor: async () => ({}), models: ['m'] }
    )
    await vi.waitFor(() => expect(generate).toHaveBeenCalled())

    chatService.cancel(chat.id)
    await new Promise((done) => setTimeout(done, 10))
    expect(chatStore.get(chat.id)!.agents![0].status).toBe('running')

    indicator.emit('stop', chat.id)
    await vi.waitFor(() => expect(chatStore.get(chat.id)!.agents![0].status).toBe('stopped'))
    expect(stop).toHaveBeenCalledWith(chat.id)

    // Its "was stopped" answer waits for the user's next message instead of starting a turn that could take the computer again.
    await new Promise((done) => setTimeout(done, 10))
    expect(agents.hasNotes(chat.id)).toBe(true)
    expect(chatStore.get(chat.id)!.messages.map((m) => m.id)).toEqual(['ask', 'reply'])
    agents.takeNotes(chat.id)
    stop.mockRestore()
  })
})
