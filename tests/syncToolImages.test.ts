import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Chat } from '../src/shared/types'

const userData = mkdtempSync(join(tmpdir(), 'llamarun-synctoolimages-'))
vi.mock('electron', () => ({
  app: { getPath: () => userData, isPackaged: false, getAppPath: () => '.', getVersion: () => '0', on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
  nativeImage: {},
  BrowserWindow: { getAllWindows: () => [] }
}))

const { boundChat, syncedChat } = await import('../src/main/sync/kinds')

const chat = (images?: boolean): Chat =>
  ({
    id: 'c1',
    title: 'Shots',
    createdAt: 0,
    updatedAt: 1,
    messages: [
      {
        id: 'm1',
        role: 'assistant',
        content: '',
        status: 'done',
        createdAt: 0,
        parts: [{ type: 'tool', id: 't1', name: 'shot', server: 's', status: 'done', result: '[image image/png]', ...(images ? { images: [{ id: 'img1', width: 2, height: 1 }] } : {}) }]
      }
    ]
  }) as Chat

describe('tool images and sync', () => {
  it('sends no image ids, and keeps this PC’s when the chat comes back', () => {
    const sent = syncedChat(chat(true))
    expect(sent.messages[0].parts?.[0]).not.toHaveProperty('images')
    const back = boundChat(sent, chat(true))
    expect(back.messages[0].parts?.[0]).toMatchObject({ images: [{ id: 'img1' }] })
    expect(boundChat(sent, undefined).messages[0].parts?.[0]).not.toHaveProperty('images')
  })
})

describe("a background sub-agent's changed files and sync", () => {
  const withAgent = (files?: string[]): Chat => ({
    ...chat(),
    agents: [
      {
        id: 'ag',
        name: 'Fixer',
        model: 'm',
        background: true,
        status: 'done',
        parentMessageId: 'm1',
        createdAt: 0,
        updatedAt: 0,
        messages: [{ id: 't1', role: 'assistant', content: 'Edited.', status: 'done', createdAt: 0, ...(files ? { changedFiles: files } : {}) }]
      }
    ]
  })

  it("stay with its turn on this PC (its Undo), and reach no other", () => {
    const local = withAgent(['C:\\work\\a.txt'])
    const sent = syncedChat(local)
    expect(JSON.stringify(sent)).not.toContain('a.txt')
    expect(boundChat(sent, local).agents![0].messages[0].changedFiles).toEqual(['C:\\work\\a.txt'])
    expect(boundChat(sent, undefined).agents![0].messages[0].changedFiles).toBeUndefined()
  })
})
