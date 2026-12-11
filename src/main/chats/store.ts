import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { Chat, ChatMessage, ChatSummary } from '@shared/types'
import { readJson, writeJson } from '../jsonFile'
import { userDataPath } from '../paths'
import { pruneToolImages, removeToolImages, toolImageIds } from './toolImages'

/** A chat's messages and its sub-agents'. */
const messagesOf = (chat: Chat): ChatMessage[] => [...chat.messages, ...(chat.agents ?? []).flatMap((a) => a.messages)]

/** The attachment folders a chat's messages use, edited versions' included. */
function attachmentIdsOf(messages: ChatMessage[]): Set<string> {
  const pending = [...messages]
  const ids = new Set<string>()
  while (pending.length) {
    const message = pending.pop()!
    for (const item of [message, ...(message.versions ?? [])]) {
      for (const a of item.attachments ?? []) if (a.path && /^[\w-]{1,128}$/.test(a.id)) ids.add(a.id)
    }
    for (const version of message.versions ?? []) pending.push(...(version.tail ?? []))
  }
  return ids
}

const TITLE_LENGTH = 60

export function titleFrom(text: string): string {
  const line = text.trim().split(/\r?\n/)[0].replace(/\s+/g, ' ').trim()
  return line.length > TITLE_LENGTH ? `${line.slice(0, TITLE_LENGTH - 1).trimEnd()}…` : line || 'New chat'
}

/** Persists each chat as userData/chats/<id>.json, cached in memory. */
class ChatStore extends EventEmitter<{ changed: [] }> {
  private chats: Map<string, Chat> | null = null
  /** Chats deleted while something still held them (a reply finishing late): saving one again does nothing. */
  private deleted = new WeakSet<Chat>()
  /** Counts each chat's saves, so a reader can tell an unchanged chat without looking inside it. */
  private revisions = new Map<string, number>()

  /** Goes up every time the chat is saved (a change that isn't saved isn't kept either). */
  revision(id: string): number {
    return this.revisions.get(id) ?? 0
  }

  private get dir(): string {
    return userDataPath('chats')
  }

  private all(): Map<string, Chat> {
    if (this.chats) return this.chats
    this.chats = new Map()
    mkdirSync(this.dir, { recursive: true })
    for (const file of readdirSync(this.dir)) {
      if (!file.endsWith('.json')) continue
      const chat = readJson<Chat | null>(join(this.dir, file), null)
      if (chat?.id && Array.isArray(chat.messages)) {
        // A crash mid-stream leaves "streaming" messages behind; close them out.
        for (const m of chat.messages) {
          if (m.status !== 'streaming') continue
          m.status = 'cancelled'
          m.interrupted = true
        }
        // Sub-agents stop with the app.
        for (const a of chat.agents ?? []) {
          if (a.status === 'running') a.status = 'stopped'
          for (const m of a.messages) if (m.status === 'streaming') m.status = 'cancelled'
        }
        this.chats.set(chat.id, chat)
      }
    }
    // Tool images no saved chat uses (a plugin's unsaved chat, say) go a little after startup.
    const chats = this.chats
    setTimeout(() => pruneToolImages(new Set([...chats.values()].flatMap((c) => [...toolImageIds(messagesOf(c))]))), 60_000).unref?.()
    return this.chats
  }

  summaries(isGenerating: (id: string) => boolean): ChatSummary[] {
    return [...this.all().values()]
      .filter((c) => c.messages.length > 0 && !c.ephemeral)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((c) => {
        const last = [...c.messages].reverse().find((m) => m.content)
        return {
          id: c.id,
          title: c.title,
          model: c.model,
          updatedAt: c.updatedAt,
          messageCount: c.messages.length,
          preview: (last?.content ?? '').slice(0, 120),
          generating: isGenerating(c.id),
          ...(c.project ? { project: c.project } : {}),
          ...(c.parent ? { parent: c.parent.chatId } : {})
        }
      })
  }

  get(id: string): Chat | undefined {
    return this.all().get(id)
  }

  /** Every chat in memory, for searching them. */
  everyChat(): Chat[] {
    return [...this.all().values()]
  }

  create(model: string, ephemeral = false): Chat {
    const now = Date.now()
    const chat: Chat = { id: randomUUID(), title: 'New chat', model, createdAt: now, updatedAt: now, messages: [] }
    if (ephemeral) chat.ephemeral = true
    this.all().set(chat.id, chat)
    return chat
  }

  /** Writes to disk. Empty chats are kept in memory only until they get a message. */
  save(chat: Chat, touch = true): void {
    if (this.deleted.has(chat)) return
    if (touch) chat.updatedAt = Date.now()
    this.revisions.set(chat.id, this.revision(chat.id) + 1)
    this.all().set(chat.id, chat)
    if (chat.ephemeral) return
    if (chat.messages.length) writeJson(join(this.dir, `${chat.id}.json`), chat)
    this.emit('changed')
  }

  delete(id: string): void {
    // The attached files kept for the model go with the chat, edited versions' too, unless another chat
    // (a sub-session forked from it, or its parent) has them too. Only plain ids: an id is a folder name
    // under Attachments, never a path (synced chats come from elsewhere).
    const attachmentIds = attachmentIdsOf(this.all().get(id)?.messages ?? [])
    for (const other of this.all().values()) if (other.id !== id) for (const kept of attachmentIdsOf(other.messages)) attachmentIds.delete(kept)
    const root = resolve(userDataPath('Attachments'))
    for (const attachmentId of attachmentIds) {
      const dir = resolve(root, attachmentId)
      if (dirname(dir) === root) rmSync(dir, { recursive: true, force: true })
    }
    const chat = this.all().get(id)
    if (chat) this.deleted.add(chat)
    this.all().delete(id)
    // Its tool images, unless a branch of it still shows them.
    if (chat) removeToolImages(toolImageIds(messagesOf(chat)), new Set([...this.all().values()].flatMap((c) => [...toolImageIds(messagesOf(c))])))
    this.revisions.delete(id)
    rmSync(join(this.dir, `${id}.json`), { force: true })
    this.emit('changed')
  }
}

export const chatStore = new ChatStore()
