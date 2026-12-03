import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import type { Chat, ChatAttachment, ChatMessage, Settings } from '@shared/types'
import { chatService } from '../chats/service'
import { chatStore } from '../chats/store'
import { isCloudModel } from '../llm/models'
import { isServerConfig, loadMcpConfig, saveMcpConfig } from '../mcp/config'
import { mcp } from '../mcp/manager'
import { forgetSignIn } from '../mcp/oauth'
import { mcpConfigPath } from '../paths'
import { settings } from '../settings'
import { SKILL_META, skillsDir, skillStore } from '../skills/store'
import { idOf } from './records'
import { redactServer, withLocalSecrets } from './secrets'
import type { LocalRecord, SyncAdapter } from './engine'

/**
 * What syncs, kind by kind. Left out on purpose: anything about this computer (window size,
 * start with Windows, the shortcut) and anything that lets something run without asking
 * (command rules, trusted skills and apps, plugin permissions, computer use). Those stay
 * per computer, so a change on one never grants anything on another. Keys and tokens in MCP
 * servers' settings are blanked before they leave. Chats on local models stay here until
 * the user syncs them.
 */
export const SYNCED_SETTINGS = [
  'selectedModel',
  'appOpacity',
  'overlayNewChatAfterMinutes',
  'memoryEnabled',
  'skillsEnabled',
  'skillsDisabled',
  'reviewAfterTasks',
  'notifyWhenDone',
  'reviewMinToolCalls',
  'autoCompact',
  'autoCompactPercent',
  'modelContext',
  'computerScreenshots',
  'computerMaxSteps',
  'tintedGlass'
] as const satisfies readonly (keyof Settings)[]

export const PREFERENCES_ID = 'preferences'

export const settingsAdapter: SyncAdapter = {
  kind: 'settings',
  list: () => {
    const all = settings.all
    return [{ id: PREFERENCES_ID, updatedAt: 0, payload: Object.fromEntries(SYNCED_SETTINGS.map((k) => [k, all[k]])) }]
  },
  apply: (_id, payload) => {
    const incoming = (payload ?? {}) as Record<string, unknown>
    const all = settings.all as unknown as Record<string, unknown>
    const patch: Record<string, unknown> = {}
    // Only known preferences, and only values of the type this version expects.
    for (const key of SYNCED_SETTINGS) {
      const value = incoming[key]
      if (value === undefined || typeof value !== typeof all[key] || Array.isArray(value) !== Array.isArray(all[key])) continue
      patch[key] = value
    }
    if (Object.keys(patch).length) settings.set(patch as Partial<Settings>)
  },
  remove: () => undefined
}

// ---- MCP servers ----------------------------------------------------------------------

const mtime = (path: string): number => {
  try {
    return statSync(path).mtimeMs
  } catch {
    return 0
  }
}

export const mcpAdapter: SyncAdapter = {
  kind: 'mcp',
  list: () => {
    const updatedAt = Math.floor(mtime(mcpConfigPath()))
    return loadMcpConfig().map((s) => ({ id: idOf('mcp', s.name), updatedAt, payload: redactServer(s) }))
  },
  apply: (id, payload) => {
    if (!isServerConfig(payload) || idOf('mcp', payload.name) !== id) return
    const servers = loadMcpConfig()
    const local = servers.find((s) => s.name === payload.name)
    saveMcpConfig([...servers.filter((s) => s.name !== payload.name), withLocalSecrets(payload, local)])
  },
  remove: (id) => {
    const servers = loadMcpConfig()
    const gone = servers.find((s) => idOf('mcp', s.name) === id)
    if (!gone) return
    saveMcpConfig(servers.filter((s) => s !== gone))
    forgetSignIn(gone.name)
  },
  changed: () => mcp.reload()
}

// ---- Skills ---------------------------------------------------------------------------

/** Bigger skills (bundled data, say) stay on the device they were made on. */
const MAX_SKILL_BYTES = 1_500_000
const SKILL_NAME = /^[A-Za-z0-9][\w.-]{0,99}$/
const KEEP = new Set(['.deps', '.git', '__pycache__', 'node_modules', '.venv', SKILL_META])

interface SkillPayload {
  name: string
  /** Relative path -> base64 contents. */
  files: Record<string, string>
}

/** Skills the user keeps in Llama Run's own folders (not Claude Code's, not plugins'). */
const ownSkills = () => skillStore.list().filter((s) => s.location === 'shared' || s.location === 'app')

const skillCache = new Map<string, { stamp: string; payload: SkillPayload }>()

export const skillsAdapter: SyncAdapter = {
  kind: 'skills',
  list: () => {
    const out: LocalRecord[] = []
    for (const skill of ownSkills()) {
      if (!SKILL_NAME.test(skill.id)) continue
      const id = idOf('skill', skill.id)
      let bytes = 0
      let updatedAt = 0
      const stamps: string[] = []
      for (const rel of skill.files) {
        const stat = statSync(join(skill.folder, rel))
        bytes += stat.size
        updatedAt = Math.max(updatedAt, stat.mtimeMs)
        stamps.push(`${rel}:${stat.size}:${stat.mtimeMs}`)
      }
      if (bytes > MAX_SKILL_BYTES) {
        out.push({ id, updatedAt: Math.floor(updatedAt), payload: null, tooLarge: true })
        continue
      }
      // Files unchanged since the last round (same names, sizes and times) aren't read again.
      const stamp = stamps.join('|')
      const cached = skillCache.get(skill.folder)
      if (cached?.stamp === stamp) {
        out.push({ id, updatedAt: Math.floor(updatedAt), payload: cached.payload })
        continue
      }
      const files: Record<string, string> = {}
      for (const rel of skill.files) files[rel] = readFileSync(join(skill.folder, rel)).toString('base64')
      const payload = { name: skill.id, files } satisfies SkillPayload
      skillCache.set(skill.folder, { stamp, payload })
      out.push({ id, updatedAt: Math.floor(updatedAt), payload })
    }
    return out
  },
  apply: (id, payload) => {
    const p = payload as SkillPayload
    if (!p || typeof p.name !== 'string' || !SKILL_NAME.test(p.name) || idOf('skill', p.name) !== id || !p.files || typeof p.files !== 'object' || !('SKILL.md' in p.files)) return
    const folder = ownSkills().find((s) => s.id === p.name)?.folder ?? join(skillsDir(), p.name)
    const root = resolve(folder)
    const inside = (rel: string): string | null => {
      const full = resolve(root, rel)
      return full.startsWith(root + sep) && !rel.split(/[\\/]/).some((part) => KEEP.has(part)) ? full : null
    }
    mkdirSync(root, { recursive: true })
    // Files the synced version no longer has go; its own dependencies and metadata stay.
    const wanted = new Set(Object.keys(p.files).map((rel) => inside(rel)).filter(Boolean))
    const sweep = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (KEEP.has(entry.name)) continue
        const full = join(dir, entry.name)
        if (entry.isDirectory()) sweep(full)
        else if (!wanted.has(full)) rmSync(full, { force: true })
      }
    }
    sweep(root)
    for (const [rel, data] of Object.entries(p.files)) {
      const full = inside(rel)
      if (!full || typeof data !== 'string') continue
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, Buffer.from(data, 'base64'))
    }
  },
  remove: (id) => {
    const skill = ownSkills().find((s) => idOf('skill', s.id) === id)
    if (skill && existsSync(skill.folder)) skillStore.remove(skill.id)
  },
  changed: () => skillStore.changed()
}

// ---- Chats ----------------------------------------------------------------------------

const CHAT_ID = /^[A-Za-z0-9_-]{1,64}$/

/** A message as it syncs: without this device's file paths, edited versions included. */
function syncedMessage(message: ChatMessage): ChatMessage {
  const { toolLimit: _t, changedFiles: _c, ...m } = message
  return {
    ...m,
    ...(m.attachments ? { attachments: m.attachments.map(({ path: _p, ...a }) => a) } : {}),
    ...(m.versions
      ? { versions: m.versions.map((v) => ({ ...v, ...(v.attachments ? { attachments: v.attachments.map(({ path: _p, ...a }) => a) } : {}), tail: (v.tail ?? []).map(syncedMessage) })) }
      : {})
  }
}

/** A chat as it syncs: without what only means something on this device (its folder, kept files, changed files). */
export function syncedChat(chat: Chat): Chat {
  const { ephemeral: _e, project: _p, ...rest } = chat
  return { ...rest, messages: chat.messages.map(syncedMessage) }
}

/** Every message of a chat, edited versions' replies included. */
function everyMessage(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = []
  const pending = [...messages]
  while (pending.length) {
    const m = pending.pop()!
    out.push(m)
    for (const v of m.versions ?? []) pending.push(...(v.tail ?? []))
  }
  return out
}

/** Every attachment of a chat, edited versions' included. */
function everyAttachment(messages: ChatMessage[]): ChatAttachment[] {
  return everyMessage(messages).flatMap((m) => [...(m.attachments ?? []), ...(m.versions ?? []).flatMap((v) => v.attachments ?? [])])
}

/**
 * A pulled chat bound to this device: no paths from elsewhere, files this device keeps relinked
 * by id, and this device's own folder and changed files kept.
 */
export function boundChat(incoming: Chat, local: Chat | undefined): Chat {
  const chat = syncedChat(incoming)
  const paths = new Map(local ? everyAttachment(local.messages).filter((a) => a.path).map((a) => [a.id, a.path!] as const) : [])
  for (const a of everyAttachment(chat.messages)) if (paths.has(a.id)) a.path = paths.get(a.id)
  if (local?.project) chat.project = local.project
  if (local) {
    const changed = new Map(everyMessage(local.messages).filter((m) => m.changedFiles).map((m) => [m.id, m.changedFiles!] as const))
    for (const m of everyMessage(chat.messages)) if (changed.has(m.id)) m.changedFiles = changed.get(m.id)
  }
  return chat
}

/**
 * Chats sync once a cloud model answered in them (they went through the server anyway).
 * Chats only local models answered stay on this computer until the user syncs them.
 */
export function chatSyncs(chat: Chat): boolean {
  // Not the model picked for the next message: choosing a cloud model sends nothing until the user writes.
  return chat.synced === true || chat.messages.some((m) => !!m.model && isCloudModel(m.model))
}

/** Each chat's synced form as of its last save: an unchanged chat isn't copied (or hashed) again every round. */
const syncedCache = new Map<string, { chat: Chat; revision: number; payload: Chat }>()
function syncedPayload(c: Chat): Chat {
  const revision = chatStore.revision(c.id)
  const cached = syncedCache.get(c.id)
  if (cached && cached.chat === c && cached.revision === revision) return cached.payload
  const payload = syncedChat(c)
  syncedCache.set(c.id, { chat: c, revision, payload })
  return payload
}

const saved = (c: Chat): boolean => !c.ephemeral && c.messages.length > 0 && CHAT_ID.test(c.id)

/** Chats here that only local models answered and the user hasn't synced. */
export function localOnlyChats(): Chat[] {
  return chatStore.everyChat().filter((c) => saved(c) && !chatSyncs(c))
}

export const chatsAdapter: SyncAdapter = {
  kind: 'chats',
  list: () =>
    chatStore
      .everyChat()
      .filter((c) => saved(c) && chatSyncs(c))
      .map((c) => ({ id: c.id, updatedAt: c.updatedAt, payload: syncedPayload(c) })),
  // A chat that stopped syncing (it can't, but just in case) isn't deleted elsewhere.
  exists: (id) => {
    const chat = chatStore.get(id)
    return !!chat && saved(chat)
  },
  apply: (id, payload) => {
    const chat = payload as Chat
    if (!chat || chat.id !== id || !Array.isArray(chat.messages) || typeof chat.title !== 'string') return
    // Attached files this device already keeps stay linked; paths from elsewhere never arrive.
    chatService.putSynced(boundChat(chat, chatStore.get(id)))
  },
  remove: (id) => chatService.delete(id),
  keepCopy: (local) => {
    const chat = structuredClone(local.payload) as Chat
    chatService.putSynced({ ...chat, id: randomUUID(), title: `${chat.title} (this device)` })
  },
  busy: () => chatService.busy()
}

export const adapters = (): SyncAdapter[] => [settingsAdapter, mcpAdapter, skillsAdapter, chatsAdapter]
