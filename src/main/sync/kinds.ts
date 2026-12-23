import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { chatWentToCloud } from '@shared/chatSync'
import type { Chat, ChatAttachment, ChatMessage, McpServerConfig, Settings, ToolImage } from '@shared/types'
import { chatService } from '../chats/service'
import { chatStore } from '../chats/store'
import { isCloudModel } from '../llm/models'
import { isServerConfig, loadMcpConfig, saveMcpConfig } from '../mcp/config'
import { mcp } from '../mcp/manager'
import { endpointOf, forgetSignIn } from '../mcp/oauth'
import { mcpConfigPath, userDataPath } from '../paths'
import { settings } from '../settings'
import { isNewer } from '@shared/semver'
import { listBundles } from '../plugins/claudeBundle'
import { storePlugins } from '../plugins/storeOrigin'
import { appOnAccount, forgetAppOffers, noteAccountApp } from './appOffers'
import { readJson, writeJson } from '../jsonFile'
import { SKILL_META, skillsDir, skillStore, type SkillMeta } from '../skills/store'
import { idOf } from './records'
import { redactServer, urlHasPathSecret, withLocalSecrets } from './secrets'
import { SessionChangedError } from '../server/client'
import type { LocalRecord, SyncAdapter } from './engine'

/**
 * What syncs, kind by kind. Local MCP servers, plugins that aren't from the store and skills a Claude Code
 * plugin installed stay on this computer. Left out on purpose: anything about this computer (window size,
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

/**
 * A server reached at a URL. Only these sync (their keys and tokens stay behind, so each computer
 * signs in once). A local server runs a command on this computer, so it never leaves it, and one
 * that arrives (an old record from before this rule) is never applied: a pulled record must not
 * be able to start a program here.
 */
export const isRemoteServer = (s: McpServerConfig): boolean =>
  s.mcpType === 'SSE' && typeof s.data.URL === 'string' && s.data.URL.trim() !== '' && !s.data.Command

/** A remote server that syncs: one whose address carries a credential in its path stays on this computer. */
const syncsServer = (s: McpServerConfig): boolean => isRemoteServer(s) && !urlHasPathSecret(s.data.URL)

export const mcpAdapter: SyncAdapter = {
  kind: 'mcp',
  list: () => {
    const updatedAt = Math.floor(mtime(mcpConfigPath()))
    return loadMcpConfig()
      .filter(syncsServer)
      .map((s) => ({ id: idOf('mcp', s.name), updatedAt, payload: redactServer(s) }))
  },
  // An old record of a server that runs a command is never applied, and the push deletes it from the account.
  obsolete: (payload) => !isServerConfig(payload) || !isRemoteServer(payload),
  // A remote server on the account that can't be added here (a local server already has its name) isn't
  // a deletion to pass on: other computers keep it.
  exists: (id) => loadMcpConfig().some((s) => idOf('mcp', s.name) === id && !isRemoteServer(s)),
  apply: (id, payload) => {
    if (!isServerConfig(payload) || !isRemoteServer(payload) || idOf('mcp', payload.name) !== id) return
    const servers = loadMcpConfig()
    const local = servers.find((s) => s.name === payload.name)
    // A local server of the same name here stays as it is.
    if (local && !isRemoteServer(local)) return
    const next = withLocalSecrets(payload, local)
    if (local && endpointOf(local.data.URL) !== endpointOf(next.data.URL)) {
      // Moved to another address on the other computer: this computer's sign-in and "Always allow" for
      // its app were given to the old address, so neither carries over to the new one.
      forgetSignIn(local.name)
      const trusted = settings.get('mcpAppsTrusted') ?? []
      if (trusted.includes(local.name)) settings.set({ mcpAppsTrusted: trusted.filter((n) => n !== local.name) })
    }
    saveMcpConfig([...servers.filter((s) => s.name !== payload.name), next])
  },
  remove: (id) => {
    const servers = loadMcpConfig()
    const gone = servers.find((s) => idOf('mcp', s.name) === id)
    // Deleting an old local record from the account never deletes this computer's local server.
    if (!gone || !isRemoteServer(gone)) return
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

/**
 * Skills the user wrote, edited or installed in Llama Run's own folders: not Claude Code's, not
 * plugins', and not the ones a Claude Code plugin put there (they come back when that plugin is
 * installed on the other computer, so they don't sync as copies).
 */
const ownSkills = () => {
  const fromBundles = new Set(listBundles().flatMap((b) => b.skills))
  return skillStore.list().filter((s) => (s.location === 'shared' || s.location === 'app') && !fromBundles.has(s.id))
}

const isScript = (rel: string): boolean => /\.py$/i.test(rel)

/**
 * Whether the skill folder and every part of `rel` below it that exists are plain folders and files,
 * not links or junctions: sync never reads through one (uploading what it points at) or writes
 * through one (overwriting what it points at).
 */
function linkFree(root: string, rel: string): boolean {
  let at = root
  for (const part of ['', ...rel.split(/[\\/]/).filter(Boolean)]) {
    at = part ? join(at, part) : at
    try {
      if (lstatSync(at).isSymbolicLink()) return false
    } catch {
      return true // not there yet: nothing below it can be a link either
    }
  }
  return true
}

const skillCache = new Map<string, { stamp: string; payload: SkillPayload }>()

export const skillsAdapter: SyncAdapter = {
  kind: 'skills',
  list: () => {
    const out: LocalRecord[] = []
    const skills = ownSkills()
    for (const folder of skillCache.keys()) if (!skills.some((s) => s.folder === folder)) skillCache.delete(folder)
    for (const skill of skills) {
      if (!SKILL_NAME.test(skill.id)) continue
      const id = idOf('skill', skill.id)
      let bytes = 0
      let updatedAt = 0
      const stamps: string[] = []
      // A link inside the skill (or the skill folder itself) isn't synced: what it points at isn't the skill's.
      const files = skill.files.filter((rel) => linkFree(skill.folder, rel))
      for (const rel of files) {
        const stat = lstatSync(join(skill.folder, rel))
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
      const contents: Record<string, string> = {}
      for (const rel of files) contents[rel] = readFileSync(join(skill.folder, rel)).toString('base64')
      const payload = { name: skill.id, files: contents } satisfies SkillPayload
      skillCache.set(skill.folder, { stamp, payload })
      out.push({ id, updatedAt: Math.floor(updatedAt), payload })
    }
    return out
  },
  apply: (id, payload) => {
    const p = payload as SkillPayload
    if (!p || typeof p.name !== 'string' || !SKILL_NAME.test(p.name) || idOf('skill', p.name) !== id || !p.files || typeof p.files !== 'object' || !('SKILL.md' in p.files)) return
    // A skill a Claude Code plugin installed here stays that plugin's.
    if (listBundles().some((b) => b.skills.includes(p.name))) return
    const folder = ownSkills().find((s) => s.id === p.name)?.folder ?? join(skillsDir(), p.name)
    const root = resolve(folder)
    const inside = (rel: string): string | null => {
      const full = resolve(root, rel)
      return full.startsWith(root + sep) && !rel.split(/[\\/]/).some((part) => KEEP.has(part)) ? full : null
    }
    // The whole incoming tree is checked before anything changes: every path inside the skill, every
    // file text, and no link on the way to any of them (the skill folder included).
    const entries = Object.entries(p.files)
    if (!linkFree(dirname(root), basename(root))) return
    if (entries.some(([rel, data]) => typeof data !== 'string' || !inside(rel) || !linkFree(root, rel))) return
    mkdirSync(root, { recursive: true })
    // Files the synced version no longer has go; its own dependencies and metadata stay.
    const wanted = new Set(Object.keys(p.files).map((rel) => inside(rel)).filter(Boolean))
    const sweep = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (KEEP.has(entry.name) || entry.isSymbolicLink()) continue
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          sweep(full)
          // An emptied folder goes too: a file of that name may be what comes in its place.
          if (!readdirSync(full).length) rmdirSync(full)
        } else if (!wanted.has(full)) rmSync(full, { force: true })
      }
    }
    sweep(root)
    let newScripts = false
    for (const [rel, data] of Object.entries(p.files)) {
      const full = inside(rel)
      if (!full || typeof data !== 'string') continue
      const bytes = Buffer.from(data, 'base64')
      if (isScript(rel) && !(existsSync(full) && readFileSync(full).equals(bytes))) newScripts = true
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, bytes)
    }
    // Scripts that are new here wait until the user opens the skill on this computer (skillStore.runScript).
    if (newScripts) {
      const meta = join(root, SKILL_META)
      writeFileSync(meta, JSON.stringify({ ...readJson<SkillMeta>(meta, {}), syncedUnopened: true } satisfies SkillMeta, null, 2))
    }
  },
  remove: (id) => {
    const skill = ownSkills().find((s) => idOf('skill', s.id) === id)
    if (skill && existsSync(skill.folder)) skillStore.remove(skill.id)
  },
  changed: () => void skillStore.changed()
}

// ---- Plugins --------------------------------------------------------------------------

/**
 * Only plugins from the marketplace sync, and only as their id and store version: the other computer
 * downloads that version from the store, checked and signed (as Llama Run's own updates are), and
 * installs it with nothing granted, so its permissions are asked for there. Plugins Llama Run built,
 * linked dev plugins, bundled plugins and Llama Run's changes to a plugin stay here, and plugin data
 * never syncs.
 */
interface PluginPayload {
  id: string
  version: string
  /** Installed as an app on one of the user's computers: the others offer it (sync/appOffers.ts). */
  app?: true
}

const PLUGIN_ID = /^[a-z0-9][a-z0-9_-]{1,63}$/

/**
 * Plugins on the account that aren't installed here on purpose (one of the same id built here, or a
 * download that couldn't install): kept so this computer doesn't take their absence for a removal.
 */
let syncAccount: () => string | null = () => null
/** Who is signed in: the plugins not here and the installs waiting are each account's own. */
export function setSyncAccount(fn: () => string | null): void {
  syncAccount = fn
}
const accountKey = (): string => syncAccount() ?? ''

/**
 * Per account. A file from before that (a bare list or map) isn't known to be this account's: its ids
 * still keep their records from being taken for removed, but nothing in it is installed.
 */
type PerAccount<T> = { accounts?: Record<string, T> }
const legacy = (file: string): unknown => {
  const raw = readJson<unknown>(file, {})
  return raw && typeof raw === 'object' && !('accounts' in raw) ? raw : undefined
}
const ofAccount = <T>(file: string, empty: T): T => readJson<PerAccount<T>>(file, {}).accounts?.[accountKey()] ?? empty
const setOfAccount = <T>(file: string, value: T): void => {
  const raw = readJson<PerAccount<T>>(file, {})
  const accounts = raw && typeof raw === 'object' && 'accounts' in raw ? (raw.accounts ?? {}) : {}
  writeJson(file, { accounts: { ...accounts, [accountKey()]: value } })
}

const notHereFile = (): string => userDataPath('sync-plugins-not-here.json')
const notHere = (): string[] => ofAccount<string[]>(notHereFile(), []).filter((x) => typeof x === 'string')
const setNotHere = (id: string, missing: boolean): void => {
  const rest = notHere().filter((x) => x !== id)
  setOfAccount(notHereFile(), missing ? [...rest, id] : rest)
}

/**
 * Store versions the other computer has that couldn't install here yet (offline, the store down, an
 * update that asks for more): tried again with growing gaps, and meanwhile what this computer lists for
 * the plugin is that version, so its older one isn't pushed back over it.
 */
interface Pending {
  version: string
  tries: number
  at: number
}
const pendingFile = (): string => userDataPath('sync-plugins-pending.json')
const pendingPlugins = (): Record<string, Pending> => ofAccount<Record<string, Pending>>(pendingFile(), {})
const setPending = (pluginId: string, version: string | null): void => {
  const all = pendingPlugins()
  if (version === null) delete all[pluginId]
  else all[pluginId] = { version, tries: all[pluginId]?.version === version ? all[pluginId].tries + 1 : 1, at: Date.now() }
  setOfAccount(pendingFile(), all)
}
/** Ids an old, unscoped file names. */
const legacyIds = (): string[] => {
  const notHereOld = legacy(notHereFile())
  const pendingOld = legacy(pendingFile())
  return [
    ...(Array.isArray(notHereOld) ? notHereOld.filter((x): x is string => typeof x === 'string') : []),
    ...(pendingOld && !Array.isArray(pendingOld) ? Object.keys(pendingOld as object).map((p) => idOf('plugin', p)) : [])
  ]
}
/** 10 minutes after the first failure, doubling up to a day. */
const retryGap = (tries: number): number => Math.min(10 * 60_000 * 2 ** Math.max(0, tries - 1), 24 * 60 * 60_000)

export async function syncedPlugins(): Promise<PluginPayload[]> {
  const { pluginHost } = await import('../plugins/host')
  const store = storePlugins()
  const pending = pendingPlugins()
  return pluginHost.list
    .filter((p) => !p.linked && PLUGIN_ID.test(p.id) && store[p.id])
    .map((p) => {
      const waiting = pending[p.id]?.version
      const version = waiting && isNewer(waiting, store[p.id]) ? waiting : store[p.id]
      return p.app?.installed || appOnAccount(p.id) ? { id: p.id, version, app: true as const } : { id: p.id, version }
    })
}

/** Installs (or updates to) a store version the other computer has; false when it couldn't. */
async function installSynced(p: PluginPayload): Promise<boolean> {
  const id = idOf('plugin', p.id)
  // Installed only for the account that asked: another signing in during the download stops it.
  const account = syncAccount()
  const same = (): void => {
    if (syncAccount() !== account) throw new SessionChangedError()
  }
  const { pluginHost } = await import('../plugins/host')
  const installed = pluginHost.list.find((x) => x.id === p.id)
  const store = storePlugins()
  try {
    if (installed) {
      setPending(p.id, null)
      // A plugin of the same id that isn't the store's (built here, linked, bundled) stays as it is.
      if (installed.linked || !store[p.id]) {
        setNotHere(id, true)
        return true
      }
      // An update that asks for more than was granted here fails, and waits for "Update" in Settings › Plugins.
      if (isNewer(p.version, store[p.id])) await (await import('../plugins/updater')).updatePlugin(installed, p.version, true)
      setNotHere(id, false)
      return true
    }
    const { downloadPlugin } = await import('../plugins/marketplace')
    const { discardReview, installPlugin } = await import('../plugins/install')
    const inspection = await downloadPlugin(p.id, p.version, true)
    try {
      same()
      if (inspection.id !== p.id || inspection.version !== p.version) throw new Error(`the download is ${inspection.id} ${inspection.version}`)
      // Nothing is granted and no packages are installed until the user approves it here (Settings › Plugins).
      await installPlugin(inspection.source, 'zip', [], { awaitConsent: true })
    } finally {
      discardReview(inspection.source, 'zip')
    }
    await pluginHost.reload()
    setNotHere(id, false)
    setPending(p.id, null)
    return true
  } catch (err) {
    // Not this account's to record (or retry) anymore.
    if (err instanceof SessionChangedError) throw err
    if (!installed) setNotHere(id, true)
    setPending(p.id, p.version)
    pluginHost.log('warning', `couldn't install ${p.id} ${p.version} from your other computer: ${(err as Error).message}`)
    return false
  }
}

export const pluginsAdapter: SyncAdapter = {
  kind: 'plugins',
  list: async () => (await syncedPlugins()).map((payload) => ({ id: idOf('plugin', payload.id), updatedAt: 0, payload })),
  exists: (id) => notHere().includes(id) || Object.keys(pendingPlugins()).some((p) => idOf('plugin', p) === id) || legacyIds().includes(id),
  retry: async () => {
    for (const [pluginId, p] of Object.entries(pendingPlugins())) {
      if (Date.now() - p.at >= retryGap(p.tries)) await installSynced({ id: pluginId, version: p.version })
    }
  },
  apply: async (id, payload) => {
    const p = payload as PluginPayload
    if (!p || typeof p.id !== 'string' || !PLUGIN_ID.test(p.id) || typeof p.version !== 'string' || idOf('plugin', p.id) !== id) return
    // Noted before the install, so the offer is waiting when the plugin first runs here.
    const { pluginHost } = await import('../plugins/host')
    noteAccountApp(p.id, p.app === true, !!pluginHost.list.find((x) => x.id === p.id)?.app?.installed)
    await installSynced({ id: p.id, version: p.version })
  },
  remove: async (id) => {
    setNotHere(id, false)
    for (const p of Object.keys(pendingPlugins())) if (idOf('plugin', p) === id) setPending(p, null)
    const plugin = (await syncedPlugins()).find((p) => idOf('plugin', p.id) === id)
    if (!plugin) return
    forgetAppOffers(plugin.id)
    const { pluginHost } = await import('../plugins/host')
    await pluginHost.remove(plugin.id) // its data (PluginData) stays
  }
}

// ---- Chats ----------------------------------------------------------------------------

const CHAT_ID = /^[A-Za-z0-9_-]{1,64}$/

/** A message as it syncs: without this device's file paths, edited versions included. */
function syncedMessage(message: ChatMessage): ChatMessage {
  const { changedFiles: _c, ...m } = message
  return {
    ...m,
    // Tool images are files on this PC.
    ...(m.parts?.some((p) => p.type === 'tool' && p.images) ? { parts: m.parts.map((p) => (p.type === 'tool' && p.images ? (({ images: _i, ...rest }) => rest)(p) : p)) } : {}),
    ...(m.attachments ? { attachments: m.attachments.map(({ path: _p, ...a }) => a) } : {}),
    ...(m.versions
      ? { versions: m.versions.map((v) => ({ ...v, ...(v.attachments ? { attachments: v.attachments.map(({ path: _p, ...a }) => a) } : {}), tail: (v.tail ?? []).map(syncedMessage) })) }
      : {})
  }
}

/** A chat as it syncs: without what only means something on this device (its folder, kept files, changed files). */
export function syncedChat(chat: Chat): Chat {
  const { ephemeral: _e, project: _p, ...rest } = chat
  return {
    ...rest,
    messages: chat.messages.map(syncedMessage),
    ...(chat.agents ? { agents: chat.agents.map((a) => ({ ...a, messages: a.messages.map(syncedMessage) })) } : {})
  }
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
    // A background sub-agent's turn has its own changed files (and Undo), as a reply does.
    const withAgents = (c: Chat): ChatMessage[] => [...everyMessage(c.messages), ...(c.agents ?? []).flatMap((a) => a.messages)]
    const changed = new Map(withAgents(local).filter((m) => m.changedFiles).map((m) => [m.id, m.changedFiles!] as const))
    for (const m of withAgents(chat)) if (changed.has(m.id)) m.changedFiles = changed.get(m.id)
    // Tool images this device keeps, relinked by message and call.
    const images = new Map<string, ToolImage[]>()
    for (const m of withAgents(local)) for (const p of m.parts ?? []) if (p.type === 'tool' && p.images) images.set(`${m.id}/${p.id}`, p.images)
    if (images.size) for (const m of withAgents(chat)) for (const p of m.parts ?? []) if (p.type === 'tool' && images.has(`${m.id}/${p.id}`)) p.images = images.get(`${m.id}/${p.id}`)
  }
  return chat
}

/**
 * Chats sync once a cloud model answered in them (they went through the server anyway).
 * Chats only local models answered stay on this computer until the user syncs them.
 */
export function chatSyncs(chat: Chat): boolean {
  // Not the model picked for the next message: choosing a cloud model sends nothing until the user writes.
  return chatWentToCloud(chat, isCloudModel)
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
  list: () => {
    for (const id of syncedCache.keys()) if (!chatStore.get(id)) syncedCache.delete(id)
    return chatStore
      .everyChat()
      .filter((c) => saved(c) && chatSyncs(c))
      .map((c) => ({ id: c.id, updatedAt: c.updatedAt, payload: syncedPayload(c) }))
  },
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

export const adapters = (): SyncAdapter[] => [settingsAdapter, mcpAdapter, skillsAdapter, pluginsAdapter, chatsAdapter]
