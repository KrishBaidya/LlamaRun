import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Chat, ChatEvent, ChatMessage, SubAgent } from '../src/shared/types'

const { chatService } = await import('../src/main/chats/service')
const { chatStore } = await import('../src/main/chats/store')
const { laterChanges, recordChange } = await import('../src/main/assistant/fileChanges')
const { userDataPath } = await import('../src/main/paths')

afterEach(() => vi.useRealTimers())

const folder = userDataPath('Documents')
mkdirSync(folder, { recursive: true })
let n = 0
/** A file of the user's with this text. */
function file(text: string): string {
  const path = join(folder, `file-${++n}.txt`)
  writeFileSync(path, text)
  return path
}

/** Writes `path` the way the file tools do, at time `at`: the original goes in change list `list` first. */
function edit(chatId: string, list: string, path: string, text: string, at: number): void {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(at)
  recordChange(chatId, list, path)
  writeFileSync(path, text)
  vi.useRealTimers()
}

const reply = (id: string, files: string[], createdAt = 1): ChatMessage => ({ id, role: 'assistant', content: 'Edited.', status: 'done', createdAt, changedFiles: files })
const agent = (turn: ChatMessage): SubAgent => ({ id: 'ag', name: 'Fixer', model: 'm', background: true, status: 'done', messages: [turn], parentMessageId: 'r1', createdAt: 2, updatedAt: 2 })

/** A chat with these replies (after one user message) and sub-agents. */
function chatWith(replies: ChatMessage[], agents: SubAgent[] = []): Chat {
  const chat = chatStore.create('m')
  chat.messages = [{ id: 'u1', role: 'user', content: 'go', status: 'done', createdAt: 0 }, ...replies]
  chat.agents = agents
  chatStore.save(chat)
  return chat
}

describe('change lists', () => {
  it("know when another list wrote a file after this one copied it aside", () => {
    const f = file('v0')
    edit('c-later', 'A', f, 'v1', 1000)
    edit('c-later', 'B', f, 'v2', 2000)
    // Undoing A puts back v0 and loses B's edit; undoing B keeps A's.
    expect(laterChanges('c-later', 'A')).toEqual([{ path: f, by: 'B' }])
    expect(laterChanges('c-later', 'B')).toEqual([])
    // A writes it again after B copied it aside: undoing B now loses that.
    edit('c-later', 'A', f, 'v3', 3000)
    expect(laterChanges('c-later', 'B')).toEqual([{ path: f, by: 'A' }])
  })
})

describe('undoing file changes', () => {
  it("asks before a reply's undo throws away a background sub-agent's later edit, and undoes once confirmed", () => {
    const f = file('v0')
    const chat = chatWith([reply('r1', [f])], [agent(reply('turn-1', [f], 2))])
    edit(chat.id, 'r1', f, 'v1', 1000)
    edit(chat.id, 'turn-1', f, 'v2', 2000)
    expect(chatService.undoFiles(chat.id, 'r1')).toEqual({ later: [{ path: f, by: 'The sub-agent "Fixer"' }] })
    // Nothing changed yet.
    expect(readFileSync(f, 'utf8')).toBe('v2')
    expect(chatStore.get(chat.id)!.messages[1].changedFiles).toEqual([f])
    chatService.undoFiles(chat.id, 'r1', true)
    expect(readFileSync(f, 'utf8')).toBe('v0')
    expect(chatStore.get(chat.id)!.messages[1]).toMatchObject({ undoneFiles: 1 })
  })

  it("gives a background sub-agent's turn its own Undo, shown in its transcript", () => {
    const f = file('v0')
    const chat = chatWith([reply('r1', [f])], [agent(reply('turn-1', [f], 2))])
    edit(chat.id, 'r1', f, 'v1', 1000)
    edit(chat.id, 'turn-1', f, 'v2', 2000)
    const events: ChatEvent[] = []
    const seen = (e: ChatEvent): number => events.push(e)
    chatService.on('event', seen)
    expect(chatService.undoFiles(chat.id, 'turn-1')).toBeUndefined()
    chatService.off('event', seen)
    // Back to how the reply left it.
    expect(readFileSync(f, 'utf8')).toBe('v1')
    const turn = chatStore.get(chat.id)!.agents![0].messages[0]
    expect(turn.undoneFiles).toBe(1)
    expect(turn.changedFiles).toBeUndefined()
    expect(events.some((e) => e.type === 'agent' && e.messages.some((m) => m.id === 'turn-1' && m.undoneFiles === 1))).toBe(true)
    // The reply's own Undo still works, with nothing later to lose.
    expect(chatService.undoFiles(chat.id, 'r1')).toBeUndefined()
    expect(readFileSync(f, 'utf8')).toBe('v0')
  })

  it("waits while that sub-agent's turn may still write", () => {
    const f = file('v0')
    const chat = chatWith([], [{ ...agent({ ...reply('turn-2', [f], 2), status: 'streaming' }), status: 'running' }])
    edit(chat.id, 'turn-2', f, 'v1', 1000)
    expect(() => chatService.undoFiles(chat.id, 'turn-2')).toThrow('Wait for Fixer to finish first.')
    expect(readFileSync(f, 'utf8')).toBe('v1')
  })

  it("puts the files back newest first when editing a message drops the replies, ending with them as they were", () => {
    const f = file('v0')
    const chat = chatWith([reply('r1', [f], 1), { id: 'u2', role: 'user', content: 'more', status: 'done', createdAt: 2 }, reply('r2', [f], 3)])
    edit(chat.id, 'r1', f, 'v1', 1000)
    edit(chat.id, 'r2', f, 'v2', 2000)
    // Only the undo matters here, not the reply the edit asks for.
    const run = vi.spyOn(chatService as unknown as { run: () => Promise<unknown> }, 'run').mockResolvedValue(undefined)
    chatService.edit(chat.id, 'u1', 'go again', true)
    run.mockRestore()
    expect(readFileSync(f, 'utf8')).toBe('v0')
  })
})
