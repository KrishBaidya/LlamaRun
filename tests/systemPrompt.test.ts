import { rmSync } from 'node:fs'
import { afterAll, describe, expect, it } from 'vitest'
import { userData } from './helpers'


const { systemFor, refreshPrompt } = await import('../src/main/chats/service')
const { memoryStore } = await import('../src/main/memory/store')
const { settings } = await import('../src/main/settings')

afterAll(() => rmSync(userData, { recursive: true, force: true }))

describe('the system prompt', () => {
  // Gemini and OpenAI cache a request's unchanged start; a memory saved mid-chat used to change it and start the cache over.
  it("stays the same for a chat's later turns after a memory is saved, so the prompt cache keeps working", () => {
    const first = systemFor(undefined, true, false, false, 'chat-a')
    memoryStore.add('User drinks tea', 'model')
    expect(systemFor(undefined, true, false, false, 'chat-a')).toBe(first)
    // A new chat, or the same one after compaction, sees it.
    expect(systemFor(undefined, true, false, false, 'chat-b')).toContain('User drinks tea')
    refreshPrompt('chat-a')
    expect(systemFor(undefined, true, false, false, 'chat-a')).toContain('User drinks tea')
  })

  // Seen in use: memory turned off and every memory deleted, yet a chat started before kept sending
  // them, because its prompt is frozen at the first turn.
  it("drops memories from a chat's frozen prompt as soon as memory is turned off", () => {
    memoryStore.add('User lives in Pune', 'user')
    expect(systemFor(undefined, true, false, false, 'chat-off')).toContain('User lives in Pune')
    settings.set({ memoryEnabled: false })
    try {
      const later = systemFor(undefined, true, false, false, 'chat-off')!
      expect(later).not.toContain('User lives in Pune')
      expect(later).not.toContain('## Memory')
    } finally {
      settings.set({ memoryEnabled: true })
    }
  })

  it("drops a deleted or rewritten memory from a chat's frozen prompt, and all of them once cleared", () => {
    const kept = memoryStore.add('User likes short answers', 'user')
    const gone = memoryStore.add('User works at Acme', 'user')
    expect(systemFor(undefined, true, false, false, 'chat-del')).toContain('User works at Acme')
    memoryStore.remove(gone.id)
    const afterRemove = systemFor(undefined, true, false, false, 'chat-del')!
    expect(afterRemove).not.toContain('User works at Acme')
    expect(afterRemove).toContain('User likes short answers')
    memoryStore.update(kept.id, 'User likes long answers', 'user')
    expect(systemFor(undefined, true, false, false, 'chat-del')).not.toContain('User likes short answers')
    memoryStore.clear()
    const cleared = systemFor(undefined, true, false, false, 'chat-del')!
    expect(cleared).not.toContain('User likes')
    expect(cleared).not.toContain('User drinks tea')
    expect(cleared).toContain('You do not remember anything yet.')
  })

  it('puts what changes from turn to turn last', () => {
    const plain = systemFor(undefined, true, false, false, 'chat-c')!
    const withTurn = systemFor('Replies are read aloud.', true, true, true, 'chat-c')!
    expect(withTurn.startsWith(plain)).toBe(true)
    expect(withTurn.endsWith('Replies are read aloud.')).toBe(true)
    expect(withTurn).toContain('To install a skill the user links to')
  })
})
