import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { userData } from './helpers'


const { readDocument, documentBlock } = await import('../src/main/attachments/read')
const { chatStore } = await import('../src/main/chats/store')

afterAll(() => rmSync(userData, { recursive: true, force: true }))

describe('attached documents', () => {
  // Seen in a chat: asked to edit an attached PDF, the model had only its text and rebuilt it without the original's header and images.
  it('keep the file, so the model can work on the original and not only its text', async () => {
    const bytes = new TextEncoder().encode('SELECT 1;')
    const doc = await readDocument('query.sql', 'text/plain', bytes)
    expect(doc.path).toBe(join(userData, 'Attachments', doc.id, 'query.sql'))
    expect(readFileSync(doc.path!, 'utf8')).toBe('SELECT 1;')
    expect(documentBlock(doc)).toContain(`<document name="query.sql" path="${doc.path}">`)
  })

  it('are deleted with their chat', async () => {
    const doc = await readDocument('notes.txt', 'text/plain', new TextEncoder().encode('hi'))
    const chat = chatStore.create('model')
    chat.messages.push({ id: 'm', role: 'user', content: 'Read this', status: 'done', createdAt: 0, attachments: [doc] })
    chatStore.save(chat)
    chatStore.delete(chat.id)
    expect(existsSync(doc.path!)).toBe(false)
  })

  // A reply still running when its chat was deleted saved the chat again as it finished, bringing it back.
  it('a deleted chat stays deleted when a reply that still holds it saves it', () => {
    const chat = chatStore.create('model')
    chat.messages.push({ id: 'm', role: 'user', content: 'hi', status: 'done', createdAt: 0 })
    chatStore.save(chat)
    chatStore.delete(chat.id)
    chatStore.save(chat)
    expect(chatStore.get(chat.id)).toBeUndefined()
    expect(existsSync(join(userData, 'chats', `${chat.id}.json`))).toBe(false)
  })
})
