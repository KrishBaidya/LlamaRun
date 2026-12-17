// Privacy audit 2026-12-17, finding: a kept reply outlives its chat when the chat is deleted offline or
// signed out. The privacy page says a reply the server kept because the app was cut off is deleted when
// "deleting its chat in the app". On delete, dropOrphanedTurns (service.ts) forgets the turn id first and
// then sends one DELETE (dropSavedTurn) whose result nobody reads. releaseSavedTurn returns false when the
// server can't be reached or refuses (signed out: auth 'optional' sends no token), "so try again later",
// but the id is already forgotten and the chat file is gone, so no later start can find it again: the
// server keeps the reply with no expiry.
import { describe, expect, it, vi } from 'vitest'
import type { Chat, ChatMessage } from '../src/shared/types'

const cloud = vi.hoisted(() => ({
  online: true,
  attempts: [] as { id: string; ok: boolean }[]
}))
vi.mock('../src/main/llm/cloud', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/llm/cloud')>()
  const release = async (id: string): Promise<boolean> => {
    cloud.attempts.push({ id, ok: cloud.online })
    return cloud.online
  }
  return {
    ...real,
    releaseSavedTurn: release,
    // As the real one: one DELETE, its result unread.
    dropSavedTurn: (id: string) => void release(id),
    collectSavedTurn: async () => {
      if (!cloud.online) throw new Error('fetch failed')
      return { status: 'running' as const }
    }
  }
})

/** A chat whose reply was cut off (the app closed) while the server finished turn `round`. */
async function cutOff(round: string): Promise<Chat> {
  const { chatStore } = await import('../src/main/chats/store')
  const chat = chatStore.create('m')
  const reply: ChatMessage = { id: `reply-${round}`, role: 'assistant', content: '', status: 'cancelled', interrupted: true, createdAt: 1, parts: [], round: { id: round, parts: 0, tail: 0 } }
  chat.messages = [{ id: `ask-${round}`, role: 'user', content: 'summarise my lab results', status: 'done', createdAt: 0 }, reply]
  chatStore.save(chat)
  return chat
}

describe('a kept reply whose chat is deleted while the server cannot be reached', () => {
  it('is let go once the server can be reached again', async () => {
    const { chatService } = await import('../src/main/chats/service')
    const chat = await cutOff('lost-1')
    cloud.online = false
    // The app starts offline: the reply can't be collected yet.
    await chatService.collectInterrupted(12)
    // The user deletes the chat.
    chatService.delete(chat.id)
    await new Promise((r) => setTimeout(r, 10))
    expect(cloud.attempts.filter((a) => a.id === 'lost-1')).toEqual([{ id: 'lost-1', ok: false }])

    // Next start, online.
    vi.resetModules()
    cloud.online = true
    const restarted = await import('../src/main/chats/service')
    await restarted.chatService.collectInterrupted()
    await new Promise((r) => setTimeout(r, 50))
    expect(cloud.attempts.filter((a) => a.id === 'lost-1' && a.ok)).toHaveLength(1)
  })
})
