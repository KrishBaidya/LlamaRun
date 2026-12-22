import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { Chat, ChatMessage } from '../src/shared/types'

// The server keeps a cut-off turn until the app collects it: nothing expires there.
const cloud = vi.hoisted(() => ({
  released: [] as string[],
  online: true,
  kept: new Map<string, { status: 'done'; wire: string; cut: boolean } | { status: 'running' }>()
}))
vi.mock('../src/main/llm/cloud', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/llm/cloud')>()
  return {
    ...real,
    releaseSavedTurn: async (id: string) => (cloud.online ? (cloud.released.push(id), true) : false),
    collectSavedTurn: async (id: string) => cloud.kept.get(id) ?? { status: 'gone' }
  }
})

const { chatService } = await import('../src/main/chats/service')
const { chatStore } = await import('../src/main/chats/store')
const { userDataPath } = await import('../src/main/paths')

/** The turns on disk still to be let go. */
const toRelease = (): string[] => {
  const file = userDataPath('KeptTurnsToRelease.json')
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as string[]) : []
}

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
    cloud.kept.set('kept-1', { status: 'done', wire: WIRE, cut: false })
    await chatService.collectInterrupted()
    const saved = chatStore.get(chat.id)!.messages.find((m) => m.id === reply.id)!
    expect(saved.content).toBe('All done.')
    expect(saved.round).toBeUndefined()
    await vi.waitFor(() => expect(cloud.released.filter((id) => id === 'kept-1')).toEqual(['kept-1']))
    expect(toRelease()).toEqual([])
  })

  it('is let go when its chat is deleted before the app could collect it', async () => {
    const { chat } = cutOff('kept-2')
    cloud.kept.set('kept-2', { status: 'running' })
    await chatService.collectInterrupted(12)
    expect(cloud.released).not.toContain('kept-2')
    chatService.delete(chat.id)
    await vi.waitFor(() => expect(cloud.released).toContain('kept-2'))
  })

  it('is let go when the reply it belongs to is thrown away, and not before', async () => {
    const { chat } = cutOff('kept-3')
    cloud.kept.set('kept-3', { status: 'running' })
    await chatService.collectInterrupted(12)
    // Another change to the chat keeps it.
    chat.title = 'Renamed'
    chatStore.save(chat)
    expect(cloud.released).not.toContain('kept-3')
    // Retried, continued or edited away: nothing here can collect it now.
    chat.messages = chat.messages.slice(0, 1)
    chatStore.save(chat)
    await vi.waitFor(() => expect(cloud.released).toContain('kept-3'))
  })

  it('is let go when the chat goes on before it came back, and never put into the old reply later', async () => {
    const { chat, reply } = cutOff('kept-4')
    cloud.kept.set('kept-4', { status: 'running' })
    await chatService.collectInterrupted(12)
    // Continue (or any new message) while the server is still finishing that turn.
    await chatService.send(chat.id, 'Continue')
    chatService.cancel(chat.id)
    await vi.waitFor(() => expect(cloud.released).toContain('kept-4'))
    // The server finishes it after all: a later collection leaves the old reply as it was.
    cloud.kept.set('kept-4', { status: 'done', wire: WIRE, cut: false })
    await chatService.collectInterrupted(12)
    expect(chatStore.get(chat.id)!.messages.find((m) => m.id === reply.id)!.content).toBe('')
  })
})

describe('a kept turn the server could not be told to let go', () => {
  it('stays listed on disk when the chat goes on without it, until the server can be reached', async () => {
    const { chat } = cutOff('kept-6')
    cloud.online = false
    await chatService.send(chat.id, 'Continue')
    chatService.cancel(chat.id)
    // The reply no longer has the id: the list does.
    expect(chatStore.get(chat.id)!.messages.some((m) => m.round?.id === 'kept-6')).toBe(false)
    expect(toRelease()).toContain('kept-6')
    cloud.online = true
    await chatService.releaseKeptTurns()
    expect(cloud.released).toContain('kept-6')
    expect(toRelease()).toEqual([])
  })

  it('stays listed on disk when its text is already in the reply', async () => {
    const { chat, reply } = cutOff('kept-7')
    cloud.kept.set('kept-7', { status: 'done', wire: WIRE, cut: false })
    cloud.online = false
    await chatService.collectInterrupted(12)
    expect(chatStore.get(chat.id)!.messages.find((m) => m.id === reply.id)!.content).toBe('All done.')
    expect(toRelease()).toContain('kept-7')
    cloud.online = true
    await chatService.releaseKeptTurns()
    expect(cloud.released).toContain('kept-7')
    expect(toRelease()).toEqual([])
  })
})

describe('a kept turn that went wrong', () => {
  it("shows the model's error, as the live reply would have, with Retry", async () => {
    const { chat, reply } = cutOff('kept-4')
    const wire = [{ done: false, text: { type: 'text-delta', text: 'Half of it' } }, { error: 'The model is overloaded', code: 'PROVIDER_ERROR' }, { done: true, text: null }]
      .map((p) => JSON.stringify(p))
      .join('')
    cloud.kept.set('kept-4', { status: 'done', wire, cut: false })
    await chatService.collectInterrupted()
    const saved = chatStore.get(chat.id)!.messages.find((m) => m.id === reply.id)!
    expect(saved).toMatchObject({ status: 'error', error: 'The model is overloaded', content: 'Half of it' })
    expect(saved.interrupted).toBeUndefined()
  })

  it('says only its start was kept when the server cut it', async () => {
    const { chat, reply } = cutOff('kept-5')
    cloud.kept.set('kept-5', { status: 'done', wire: WIRE.replace(/\{"done":true,"text":null\}$/, ''), cut: true })
    await chatService.collectInterrupted()
    const saved = chatStore.get(chat.id)!.messages.find((m) => m.id === reply.id)!
    expect(saved.status).toBe('error')
    expect(saved.error).toMatch(/Only the start of this reply was kept/)
  })
})

describe('a reply that failed while the server may still be finishing its turn', () => {
  /** A failed reply that kept its turn's id (the connection dropped). */
  function failed(round: string): { chat: Chat; reply: ChatMessage } {
    const chat = chatStore.create('m')
    const reply: ChatMessage = { id: `failed-${round}`, role: 'assistant', content: '', status: 'error', error: 'Could not reach LlamaRun server', createdAt: 1, round: { id: round, parts: 0, tail: 0 } }
    chat.messages = [{ id: `ask-${round}`, role: 'user', content: 'do it', status: 'done', createdAt: 0 }, reply]
    chatStore.save(chat)
    return { chat, reply }
  }

  it('lets the server copy go, and keeps the id until it could', async () => {
    const { chat, reply } = failed('failed-1')
    cloud.online = false
    await chatService.collectInterrupted()
    await vi.waitFor(() => expect(chatStore.get(chat.id)!.messages.find((m) => m.id === reply.id)!.round?.id).toBe('failed-1'))
    expect(cloud.released).not.toContain('failed-1')
    cloud.online = true
    await chatService.collectInterrupted()
    await vi.waitFor(() => expect(chatStore.get(chat.id)!.messages.find((m) => m.id === reply.id)!.round).toBeUndefined())
    expect(cloud.released).toContain('failed-1')
  })

  it('is let go when the reply is retried while offline', async () => {
    const { chat } = failed('failed-2')
    cloud.online = false
    await chatService.collectInterrupted()
    await vi.waitFor(() => expect(cloud.released).not.toContain('failed-2'))
    chat.messages = chat.messages.slice(0, 1)
    chatStore.save(chat)
    // Offline the server can't be told yet: it is, once it can be reached.
    await new Promise((r) => setTimeout(r, 10))
    expect(cloud.released).not.toContain('failed-2')
    cloud.online = true
    await chatService.releaseKeptTurns()
    expect(cloud.released).toContain('failed-2')
  })
})
