import { describe, expect, it, vi } from 'vitest'
import type { Chat, ChatMessage } from '../src/shared/types'

// The server keeps a cut-off turn until the app collects it: nothing expires there.
const cloud = vi.hoisted(() => ({ dropped: [] as string[], kept: new Map<string, { status: 'done'; wire: string } | { status: 'running' }>() }))
vi.mock('../src/main/llm/cloud', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/llm/cloud')>()
  return {
    ...real,
    dropSavedTurn: (id: string) => void cloud.dropped.push(id),
    collectSavedTurn: async (id: string) => cloud.kept.get(id) ?? { status: 'gone' }
  }
})

const { chatService } = await import('../src/main/chats/service')
const { chatStore } = await import('../src/main/chats/store')

const WIRE = [{ done: false, text: { type: 'text-delta', text: 'All done.' } }, { done: true, text: null }].map((p) => JSON.stringify(p)).join('')

/** A chat whose reply was cut off (the app closed) while the server finished turn `round`. */
function cutOff(round: string): { chat: Chat; reply: ChatMessage } {
  const chat = chatStore.create('m')
  const reply: ChatMessage = { id: `reply-${round}`, role: 'assistant', content: '', status: 'cancelled', interrupted: true, createdAt: 1, parts: [], round: { id: round, parts: 0, tail: 0 } }
  chat.messages = [{ id: `ask-${round}`, role: 'user', content: 'do it', status: 'done', createdAt: 0 }, reply]
  chatStore.save(chat)
  return { chat, reply }
}

describe("a turn the server kept because the app was cut off from it", () => {
  it('is collected into the reply, then the server is told to let it go', async () => {
    const { chat, reply } = cutOff('kept-1')
    cloud.kept.set('kept-1', { status: 'done', wire: WIRE })
    await chatService.collectInterrupted()
    const saved = chatStore.get(chat.id)!.messages.find((m) => m.id === reply.id)!
    expect(saved.content).toBe('All done.')
    expect(saved.round).toBeUndefined()
    expect(cloud.dropped.filter((id) => id === 'kept-1')).toEqual(['kept-1'])
  })

  it('is let go when its chat is deleted before the app could collect it', async () => {
    const { chat } = cutOff('kept-2')
    cloud.kept.set('kept-2', { status: 'running' })
    await chatService.collectInterrupted(12)
    expect(cloud.dropped).not.toContain('kept-2')
    chatService.delete(chat.id)
    expect(cloud.dropped).toContain('kept-2')
  })

  it('is let go when the reply it belongs to is thrown away, and not before', async () => {
    const { chat } = cutOff('kept-3')
    cloud.kept.set('kept-3', { status: 'running' })
    await chatService.collectInterrupted(12)
    // Another change to the chat keeps it.
    chat.title = 'Renamed'
    chatStore.save(chat)
    expect(cloud.dropped).not.toContain('kept-3')
    // Retried, continued or edited away: nothing here can collect it now.
    chat.messages = chat.messages.slice(0, 1)
    chatStore.save(chat)
    expect(cloud.dropped).toContain('kept-3')
  })
})
