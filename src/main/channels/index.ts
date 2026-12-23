import { EventEmitter } from 'node:events'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { safeStorage } from 'electron'
import type { ChannelStatus, ChatAttachment, ChatEvent, SlashCommand } from '@shared/types'
import { approvals } from '../assistant/approval'
import { readJson, writeJson } from '../jsonFile'
import { logsDir, userDataPath } from '../paths'
import { DiscordChannel } from './discord'
import { TelegramChannel } from './telegram'
import { chunks, RefusedError, type BotCommand, type Channel, type ChannelEvents, type ChannelId, type IncomingFile, type MessageExtra, type Sender } from './types'

/**
 * Talking to Llama Run from the phone, like Hermes' and OpenClaw's messaging
 * gateways: the user's own Telegram or Discord bot. Nobody types a code:
 * someone new who messages the bot becomes a request in Settings > Channels
 * (with a notification), showing their name, username, id and first message,
 * and only the user at the PC can allow or block them, as OpenClaw's DM
 * pairing does. Allowed people each get their own chat; replies stream into
 * one message as they're written, photos and files go in as attachments,
 * images the model makes come back, and approvals arrive as buttons. Blocked
 * people and strangers past the request limit hear nothing.
 */

interface Person {
  peer: string
  name: string
  username?: string
}

interface Paired extends Person {
  chatId?: string
  /** The model their next new chat starts with, picked with /model before a chat existed. */
  model?: string
}

interface Pending extends Person {
  /** Their first message, so the user can tell it's them. */
  text: string
  at: number
}

interface ChannelRecord {
  /** base64 of the safeStorage-encrypted token (plain when encryption is unavailable). */
  token?: string
  encrypted?: boolean
  botName?: string
  paired?: Paired[]
  pending?: Pending[]
  blocked?: Person[]
}

interface ChannelsFile {
  telegram?: ChannelRecord
  discord?: ChannelRecord
  /** Routine notifications also go to paired chats. */
  deliverRoutines?: boolean
}

type Done = { status: string; content: string; error?: string }

/** What the bridge needs from the rest of the app (passed in, to keep this module free of it). */
export interface ChatPort {
  /** Runs the message in the chat (a new one when chatId is missing or gone); a skill or MCP prompt /command runs as such. */
  ask(chatId: string | undefined, text: string, via: string, options?: { model?: string; attachments?: ChatAttachment[] }): Promise<{ chatId: string; done: Promise<Done> }>
  /** The chat's events while a reply runs (text as it streams, tool calls); returns the unsubscribe. */
  watch?(chatId: string, listener: (event: ChatEvent) => void): () => void
  /** A photo or file someone sent, as an attachment the model reads. */
  attach?(file: IncomingFile): Promise<ChatAttachment | null>
  busy(chatId: string): boolean
  stop(chatId: string): void
  compact(chatId: string): Promise<void>
  /** The chat's usage and the last 30 days, as text. */
  usage(chatId: string | undefined): string
  /** The chat's model (or the default one). */
  model(chatId: string | undefined): string
  setModel(chatId: string, model: string): void
  /** Models a chat can use, by id and name. */
  models(): Promise<{ id: string; name: string }[]>
  /** Skills, MCP prompts and plugin commands the user can run as /commands. */
  commands(): SlashCommand[]
  /** Runs a plugin's /command and waits for its reply; null when no plugin has it. */
  pluginCommand?(chatId: string | undefined, text: string): Promise<{ chatId: string; reply: string | null } | null>
  /** The tools a chat's model can use, with where each comes from. */
  tools?(): { name: string; server: string }[]
  /** A desktop notification that someone asked to use the bot; clicking it opens Settings > Channels. */
  requestNotice(channel: string, name: string): void
  /**
   * Turns that work left in the background started when it finished (a sub-agent's answer), with whether the
   * work was asked for from a messaging app; returns the unsubscribe.
   */
  followUps?(listener: (chatId: string, done: Promise<Done>, remote: boolean) => void): () => void
}

/** How often a queued channel message checks whether the running reply has finished. */
const QUEUE_POLL_MS = 400
const IDS: ChannelId[] = ['telegram', 'discord']
const LABEL: Record<ChannelId, string> = { telegram: 'Telegram', discord: 'Discord' }
/** Requests waiting at once per channel; more strangers are ignored, so nobody can flood the list. */
const MAX_PENDING = 5
/** A request nobody answered goes away after an hour, as OpenClaw's pairing codes do. */
const PENDING_MS = 60 * 60_000
/** How often a streaming reply's message is edited (Telegram allows about one edit a second per chat). */
const EDIT_EVERY_MS = 1200
/** A streaming message moves on to a new one past this length. */
const DRAFT_MAX = 3500

/** The bot's own commands, handled here rather than by the model. */
export const BOT_COMMANDS: BotCommand[] = [
  { command: 'new', description: 'Start a fresh chat' },
  { command: 'stop', description: 'Stop the reply in progress' },
  { command: 'model', description: 'Show or change the model' },
  { command: 'compact', description: 'Summarise older messages to free up room' },
  { command: 'usage', description: 'Tokens used in this chat and the last 30 days' },
  { command: 'status', description: 'Model, chat and whether a reply is running' },
  { command: 'tools', description: 'Tools the model can use: Llama Run, MCP servers, plugins' },
  { command: 'help', description: 'What the bot can do' }
]

const menuName = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32)

/**
 * The bot's own commands, then plugin commands, MCP prompts and skills, with
 * names Telegram accepts: lowercase letters, digits and underscores, up to 32
 * characters, descriptions up to 256, and 100 commands at most.
 */
export function menuCommands(commands: SlashCommand[], descriptionMax = 60): BotCommand[] {
  const seen = new Set(BOT_COMMANDS.map((c) => c.command))
  const out = [...BOT_COMMANDS]
  const add = (command: string, text: string, extra: Pick<BotCommand, 'pack' | 'takesText'> = {}): void => {
    if (!command || seen.has(command) || out.length >= 100) return
    seen.add(command)
    const description = text.replace(/\s+/g, ' ').trim() || command
    out.push({ command, description: description.length > descriptionMax ? `${description.slice(0, descriptionMax - 1)}…` : description, ...extra })
  }
  for (const kind of ['plugin', 'mcp'] as const) for (const c of commands.filter((x) => x.kind === kind)) add(menuName(c.name), c.description || c.name, { takesText: true })
  // Skill packs (li-*, seo-*) are one entry each, opening buttons for their skills, as on the Skills page.
  for (const entry of skillMenu(commands)) {
    if (entry.pack) add(entry.key, `${entry.pack.length} skills: ${entry.pack.map((s) => s.name).join(', ')}`, { pack: entry.pack.map((s) => s.name), takesText: true })
    else add(menuName(entry.skill.name), entry.skill.description || entry.skill.name, { takesText: true })
  }
  return out
}

type SkillEntry = { key: string; pack: SlashCommand[]; skill?: undefined } | { key: string; pack?: undefined; skill: SlashCommand }

/** Skills as the menu lists them: packs sharing the part before the first dash (two or more), and lone skills. */
function skillMenu(commands: SlashCommand[]): SkillEntry[] {
  const skills = commands.filter((c) => c.kind === 'skill')
  const prefix = (name: string): string => menuName(name.includes('-') ? name.slice(0, name.indexOf('-')) : name)
  const counts = new Map<string, number>()
  for (const s of skills) counts.set(prefix(s.name), (counts.get(prefix(s.name)) ?? 0) + 1)
  const out: SkillEntry[] = []
  const placed = new Set<string>()
  for (const s of skills) {
    const key = prefix(s.name)
    if ((counts.get(key) ?? 0) < 2) out.push({ key: menuName(s.name), skill: s })
    else if (!placed.has(key)) {
      placed.add(key)
      out.push({ key, pack: skills.filter((x) => prefix(x.name) === key) })
    }
  }
  return out
}

/** Smaller and smaller versions of a menu, for when Telegram says it's too much. */
export function menuAttempts(list: BotCommand[]): BotCommand[][] {
  const shorten = (max: number) => (c: BotCommand): BotCommand => ({ ...c, description: c.description.length > max ? `${c.description.slice(0, max - 1)}…` : c.description })
  return [list, list.map(shorten(30)), list.slice(0, 50).map(shorten(30)), list.slice(0, 25).map(shorten(25))]
}

/** A menu command back to the /command it stands for (li_post -> /li-post). */
function fromMenu(text: string, commands: SlashCommand[]): string {
  const m = /^\/([a-z0-9_]+)(@\w+)?(\s[\s\S]*)?$/i.exec(text.trim())
  if (!m) return text
  const match = commands.find((c) => menuName(c.name) === m[1].toLowerCase())
  return match ? `/${match.name}${m[3] ?? ''}` : text.replace(/^(\/\w+)@\w+/, '$1')
}

const HELP =
  'Messages here go to a chat on your PC, with its tools and skills. Send photos and files too. Approvals come as buttons. Computer use stays off from here.\n\n' +
  BOT_COMMANDS.map((c) => `/${c.command}: ${c.description}`).join('\n') +
  '\n\nYour skills and MCP prompts are in the / menu too.'

const PROFILE = {
  description: "This is someone's own Llama Run. Only people they allow can use it: message the bot and they're asked on their PC.",
  short: 'A Llama Run, reached from your phone.'
}

/** "Saved C:\...\x.png" from image_generate's result. */
const savedImage = (result: string | undefined): string | null => /^Saved (.+?\.(?:png|jpe?g|webp))(?:\s|$)/i.exec(result ?? '')?.[1] ?? null

/**
 * One reply streaming into a chat app: a message edited as text arrives (at
 * most about once a second), a line saying which tool is running, a new
 * message once one gets long, and the final text formatted.
 */
class StreamedReply {
  private ids: string[] = []
  /** Messages already holding a full part. */
  private completed = 0
  private text = ''
  private status = ''
  private shown = ''
  private timer: NodeJS.Timeout | null = null
  private sending: Promise<void> = Promise.resolve()
  private done = false

  private readonly max: number

  constructor(
    private readonly channel: Channel & Required<Pick<Channel, 'draft' | 'edit'>>,
    private readonly peer: string
  ) {
    this.max = Math.min(DRAFT_MAX, channel.maxMessage ?? DRAFT_MAX)
  }

  add(text: string): void {
    this.text += text
    this.status = ''
    this.schedule()
  }

  tool(label: string | null): void {
    this.status = label ? `⏳ ${label}` : ''
    this.schedule()
  }

  /** The text of the message being written now (earlier messages are full). */
  private current(): string {
    const parts = chunks(this.text || ' ', this.max)
    return parts[parts.length - 1]
  }

  private schedule(): void {
    if (this.timer || this.done) return
    this.timer = setTimeout(() => {
      this.timer = null
      // An edit that failed (offline for a moment) must not stop the ones after it.
      this.sending = this.sending.then(() => this.flush()).catch(() => {})
    }, this.ids.length ? EDIT_EVERY_MS : 300)
  }

  private async flush(): Promise<void> {
    if (this.done) return
    const parts = chunks(this.text || ' ', this.max)
    // Parts that filled up: each keeps its own message with its full text.
    for (let i = this.completed; i < parts.length - 1; i++) {
      if (this.ids[i]) await this.channel.edit(this.peer, this.ids[i], parts[i], false)
      else this.ids.push(await this.channel.draft(this.peer, parts[i]))
      this.completed = i + 1
      this.shown = ''
    }
    const body = [this.text.trim() ? this.current() : '', this.status || (this.text.trim() ? '' : '⏳ Thinking…')].filter(Boolean).join('\n\n')
    if (body === this.shown) return
    const last = parts.length - 1
    if (this.ids[last]) await this.channel.edit(this.peer, this.ids[last], body, false)
    else this.ids.push(await this.channel.draft(this.peer, body))
    this.shown = body
  }

  /** The whole reply, formatted, in as many messages as it needs; extra drafts are removed. */
  async finish(content: string): Promise<void> {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    await this.sending
    this.done = true
    const parts = chunks(content, this.max)
    for (let i = 0; i < parts.length; i++) {
      if (this.ids[i]) await this.channel.edit(this.peer, this.ids[i], parts[i], true)
      else if (this.channel.sendFormatted) await this.channel.sendFormatted(this.peer, parts[i])
      else await this.channel.send(this.peer, parts[i])
    }
    for (const id of this.ids.slice(parts.length)) await this.channel.remove?.(this.peer, id)
  }

  /** Stopped or failed: the drafts go, so a half reply isn't left looking finished. */
  async abandon(): Promise<void> {
    if (this.timer) clearTimeout(this.timer)
    this.done = true
    await this.sending
    for (const id of this.ids) await this.channel.remove?.(this.peer, id)
  }
}

class ChannelHub extends EventEmitter<{ changed: [ChannelStatus[]] }> {
  private data: ChannelsFile | null = null
  private live = new Map<ChannelId, Channel>()
  /** Channels still connecting. */
  private opening = new Map<ChannelId, Channel>()
  private errors = new Map<ChannelId, string>()
  private port: ChatPort | null = null
  /** Chat id -> where its approvals go. */
  private routes = new Map<string, { id: ChannelId; peer: string }>()

  /** Whether a chat is answered through Telegram or Discord (nobody at this PC to ask). */
  serves(chatId: string): boolean {
    return this.routes.has(chatId)
  }
  /** Per chat: messages from a channel waiting for the running reply, one after another. */
  private lanes = new Map<string, Promise<void>>()
  /** The last menu each person was sent, so it's only sent again when it changes. */
  private menus = new Map<string, string>()
  /** What happened to each channel's menus, for Settings. */
  private menuInfo = new Map<ChannelId, string>()

  private log(line: string): void {
    try {
      mkdirSync(logsDir(), { recursive: true })
      appendFileSync(join(logsDir(), 'channels.log'), `${new Date().toISOString()} ${line}\n`)
    } catch {
      /* logging is best effort */
    }
  }
  factory: (id: ChannelId) => Channel = (id) => (id === 'telegram' ? new TelegramChannel() : new DiscordChannel())

  private get path(): string {
    return userDataPath('channels.json')
  }

  private load(): ChannelsFile {
    this.data ??= readJson<ChannelsFile>(this.path, {})
    return this.data
  }

  private save(): void {
    writeJson(this.path, this.load())
    this.emit('changed', this.status())
  }

  private record(id: ChannelId): ChannelRecord & { paired: Paired[]; pending: Pending[]; blocked: Person[] } {
    const r = (this.load()[id] ??= {})
    r.paired ??= []
    r.pending ??= []
    r.blocked ??= []
    return r as ChannelRecord & { paired: Paired[]; pending: Pending[]; blocked: Person[] }
  }

  private tokenOf(r: ChannelRecord): string {
    if (!r.token) return ''
    if (!r.encrypted) return r.token
    try {
      return safeStorage.decryptString(Buffer.from(r.token, 'base64'))
    } catch {
      return ''
    }
  }

  /** Drops requests older than an hour. */
  private expire(r: { pending: Pending[] }): boolean {
    const before = r.pending.length
    r.pending = r.pending.filter((p) => Date.now() - p.at < PENDING_MS)
    return r.pending.length !== before
  }

  status(): ChannelStatus[] {
    return IDS.map((id) => {
      const r = this.load()[id]
      const fresh = (r?.pending ?? []).filter((p) => Date.now() - p.at < PENDING_MS)
      const person = (p: Person): { peer: string; name: string; username?: string } => ({ peer: p.peer, name: p.name, ...(p.username ? { username: p.username } : {}) })
      return {
        id,
        label: LABEL[id],
        configured: Boolean(r?.token),
        connected: this.live.has(id),
        ...(r?.botName ? { botName: r.botName } : {}),
        paired: (r?.paired ?? []).map(person),
        pending: fresh.map((p) => ({ ...person(p), text: p.text, at: p.at })),
        blocked: (r?.blocked ?? []).map(person),
        ...(this.errors.get(id) ? { error: this.errors.get(id) } : {}),
        ...(this.menuInfo.get(id) ? { menu: this.menuInfo.get(id) } : {}),
        ...(this.live.get(id)?.setupLinks?.().length ? { links: this.live.get(id)!.setupLinks!() } : {}),
        deliverRoutines: this.load().deliverRoutines === true
      }
    })
  }

  /** Starts the configured channels and watches approvals for paired chats. */
  start(port: ChatPort): void {
    this.port = port
    for (const id of IDS) {
      const token = this.tokenOf(this.record(id))
      if (token) void this.openSaved(id, token)
    }
    for (const id of IDS) for (const p of this.record(id).paired) if (p.chatId) this.routes.set(p.chatId, { id, peer: p.peer })
    approvals.on('changed', (chatId, request) => {
      const route = request ? this.routes.get(chatId) : undefined
      if (route && request) void this.live.get(route.id)?.ask(route.peer, request).catch(() => {})
    })
    port.followUps?.((chatId, done, remote) => {
      if (remote) void this.followUp(chatId, done)
    })
  }

  /** Background work asked for from here finished after the reply was sent: its answer goes to the same person. */
  private async followUp(chatId: string, done: Promise<Done>): Promise<void> {
    const route = this.routes.get(chatId)
    if (!route) return
    const channel = this.live.get(route.id)
    // Blocked, removed or disconnected meanwhile: nothing goes back to them.
    const allowed = (): boolean =>
      Boolean(channel) && this.live.get(route.id) === channel && this.record(route.id).paired.some((p) => p.peer === route.peer && p.chatId === chatId)
    if (!channel || !allowed()) return
    const result = await done.catch(() => null)
    if (!result || result.status === 'cancelled' || !allowed()) return
    const text = result.status === 'error' ? `Something went wrong: ${result.error ?? 'the reply failed'}` : result.content
    if (text) await (channel.sendFormatted ? channel.sendFormatted(route.peer, text) : channel.send(route.peer, text)).catch(() => {})
  }

  /** Connects a channel set up earlier. The PC may not be online yet when Llama Run starts with Windows, so it keeps trying. */
  private async openSaved(id: ChannelId, token: string, wait = 5000): Promise<void> {
    const error = await this.open(id, token).then(
      () => null,
      (err: Error) => err
    )
    if (!error || error instanceof RefusedError) return
    setTimeout(() => {
      if (!this.live.has(id) && this.tokenOf(this.record(id)) === token) void this.openSaved(id, token, Math.min(60_000, wait * 2))
    }, wait).unref()
  }

  /** Stops a channel, connected or still connecting. */
  private close(id: ChannelId): void {
    for (const channels of [this.live, this.opening]) {
      channels.get(id)?.stop()
      channels.delete(id)
    }
  }

  private async open(id: ChannelId, token: string): Promise<string> {
    this.close(id)
    const channel = this.factory(id)
    this.opening.set(id, channel)
    try {
      const { botName } = await channel.start(token, this.events(id))
      if (this.opening.get(id) !== channel) {
        channel.stop()
        throw new Error('Disconnected.')
      }
      this.opening.delete(id)
      this.live.set(id, channel)
      this.errors.delete(id)
      this.emit('changed', this.status())
      for (const key of [...this.menus.keys()]) if (key.startsWith(`${id}:`)) this.menus.delete(key)
      void channel.setProfile?.(PROFILE.description, PROFILE.short).catch(() => {})
      void this.refreshCommands(id)
      return botName
    } catch (err) {
      // Closed or replaced meanwhile: its failure is nobody's concern any more.
      if (this.opening.get(id) === channel) {
        this.opening.delete(id)
        this.errors.set(id, (err as Error).message)
        this.emit('changed', this.status())
      }
      throw err
    }
  }

  /** Sends one menu (null peer: everyone's default) unless it's what they already have; a failure shows in Settings. */
  private async sendMenu(id: ChannelId, peer: string | null, list: BotCommand[]): Promise<void> {
    const channel = this.live.get(id)
    if (!channel?.setCommands) return
    const key = `${id}:${peer ?? '*'}`
    const value = JSON.stringify(list)
    if (this.menus.get(key) === value) return
    const who = peer === null ? 'everyone' : (this.record(id).paired.find((p) => p.peer === peer)?.name ?? peer)
    try {
      // Telegram also limits the menu's total size: shorter descriptions, then fewer entries, until it fits.
      let sent = list
      let confirmed: number | void = undefined
      const attempts = menuAttempts(list)
      for (const attempt of attempts) {
        try {
          sent = attempt
          confirmed = await channel.setCommands(attempt, peer)
          break
        } catch (err) {
          if (!/TOO_MUCH|too many|too long/i.test((err as Error).message) || attempt === attempts.at(-1)) throw err
          this.log(`${id} menu for ${who}: ${sent.length} commands too much, trying smaller`)
        }
      }
      this.menus.set(key, value)
      const count = typeof confirmed === 'number' ? confirmed : sent.length
      const cut = sent.length < list.length ? ` (${list.length - sent.length} left out: Telegram's menu was full)` : ''
      this.log(`${id} menu for ${who}: sent ${sent.length}, ${typeof confirmed === 'number' ? `${LABEL[id]} has ${confirmed}` : 'not checked'}`)
      if (peer === null && !channel.personalMenus) this.menuInfo.set(id, `Slash commands: ${count}, confirmed by ${LABEL[id]}${sent.length < list.length ? ` (${list.length - sent.length} left out: the menu was full)` : ''}. Skill packs like /seo suggest their skills as you type. Everyone in a server with the bot sees the names; only people you allowed can use them.`)
      if (peer !== null) this.menuInfo.set(id, `Menu: ${count} commands for ${who}${typeof confirmed === 'number' ? `, confirmed by ${LABEL[id]}` : ''}${cut} (${new Date().toLocaleTimeString()}). If it looks old in the app, close and reopen the chat with the bot.`)
      if (this.errors.get(id)?.startsWith('Menu:')) this.errors.delete(id)
      this.emit('changed', this.status())
    } catch (err) {
      this.menus.delete(key)
      this.log(`${id} menu for ${who} failed: ${(err as Error).message}`)
      this.errors.set(id, `Menu: couldn't update the bot's / menu for ${who}: ${(err as Error).message}`)
      this.emit('changed', this.status())
    }
  }

  /**
   * The bot's / menus: everyone sees the bot's own commands; allowed people
   * also see their skills and MCP prompts (set for their chat only, so a
   * stranger who opens the bot doesn't see them). Call it when skills,
   * plugins or MCP prompts change; only what changed is sent.
   */
  async refreshCommands(only?: ChannelId): Promise<void> {
    const list = menuCommands(this.port?.commands() ?? [])
    for (const id of only ? [only] : IDS) {
      if (!this.live.has(id)) continue
      // Apps with one menu for everyone (Discord) list it all there; per-person apps (Telegram) only the bot's own.
      const channel = this.live.get(id)!
      await this.sendMenu(id, null, channel.personalMenus ? BOT_COMMANDS : list)
      // Apps without per-person menus (Discord) reach skills through /run's suggestions instead.
      if (this.live.get(id)?.personalMenus) for (const p of this.record(id).paired) await this.sendMenu(id, p.peer, list)
    }
  }

  /** Connects with a bot token the user pasted; saved encrypted once it works. */
  async connect(id: ChannelId, token: string): Promise<ChannelStatus[]> {
    if (!token.trim()) throw new Error('Paste the bot token first')
    const botName = await this.open(id, token)
    const r = this.record(id)
    const encrypted = safeStorage.isEncryptionAvailable()
    r.token = encrypted ? safeStorage.encryptString(token.trim()).toString('base64') : token.trim()
    r.encrypted = encrypted
    r.botName = botName
    this.save()
    return this.status()
  }

  disconnect(id: ChannelId): ChannelStatus[] {
    this.close(id)
    this.errors.delete(id)
    for (const [chatId, route] of this.routes) if (route.id === id) this.routes.delete(chatId)
    delete this.load()[id]
    this.save()
    return this.status()
  }

  /** The user allowed a request (or typed someone's id): they can use the bot from now on. */
  async approve(id: ChannelId, peer: string): Promise<ChannelStatus[]> {
    const r = this.record(id)
    const peerId = peer.trim()
    if (!peerId) throw new Error('Enter an id')
    if (!/^-?\d{1,20}$/.test(peerId)) throw new Error(`A ${LABEL[id]} id is a number. They can see theirs in the message the bot sent them.`)
    const request = r.pending.find((p) => p.peer === peerId)
    r.pending = r.pending.filter((p) => p.peer !== peerId)
    r.blocked = r.blocked.filter((p) => p.peer !== peerId)
    if (!r.paired.some((p) => p.peer === peerId)) r.paired.push({ peer: peerId, name: request?.name ?? `${LABEL[id]} ${peerId}`, ...(request?.username ? { username: request.username } : {}) })
    this.save()
    const channel = this.live.get(id)
    if (channel) {
      if (channel.personalMenus) await this.sendMenu(id, peerId, menuCommands(this.port?.commands() ?? []))
      await channel.send(peerId, `You're in. ${HELP}`).catch(() => {})
    }
    return this.status()
  }

  /** The user blocked someone: the bot ignores them from now on, without telling them. */
  block(id: ChannelId, peer: string): ChannelStatus[] {
    const r = this.record(id)
    const person = r.pending.find((p) => p.peer === peer) ?? r.paired.find((p) => p.peer === peer) ?? { peer, name: `${LABEL[id]} ${peer}` }
    this.forget(id, peer)
    if (!r.blocked.some((p) => p.peer === peer)) r.blocked.push({ peer, name: person.name, ...(person.username ? { username: person.username } : {}) })
    this.save()
    return this.status()
  }

  /** Removes someone from the allowed, waiting and blocked lists (they can ask again). */
  unpair(id: ChannelId, peer: string): ChannelStatus[] {
    this.forget(id, peer)
    this.save()
    return this.status()
  }

  private forget(id: ChannelId, peer: string): void {
    const r = this.record(id)
    for (const p of r.paired) if (p.peer === peer && p.chatId) this.routes.delete(p.chatId)
    if (r.paired.some((p) => p.peer === peer)) {
      this.menus.delete(`${id}:${peer}`)
      void this.live.get(id)?.setCommands?.([], peer).catch(() => {})
    }
    r.paired = r.paired.filter((p) => p.peer !== peer)
    r.pending = r.pending.filter((p) => p.peer !== peer)
    r.blocked = r.blocked.filter((p) => p.peer !== peer)
  }

  setDeliver(on: boolean): ChannelStatus[] {
    this.load().deliverRoutines = on
    this.save()
    return this.status()
  }

  /** A routine's notification, to every paired chat when the user asked for that. */
  deliver(text: string): void {
    if (!this.load().deliverRoutines) return
    for (const id of IDS) {
      const channel = this.live.get(id)
      for (const p of this.record(id).paired) void (channel?.sendFormatted ? channel.sendFormatted(p.peer, text) : channel?.send(p.peer, text))?.catch(() => {})
    }
  }

  private events(id: ChannelId): ChannelEvents {
    return {
      message: (from, text, extra) => void this.onMessage(id, from, text, extra),
      answer: (peer, approvalId, answer) => {
        // Someone blocked or removed since the buttons were sent answers nothing.
        if (!this.record(id).paired.some((p) => p.peer === peer)) return
        if (typeof answer === 'object') approvals.reply(approvalId, answer.text)
        else approvals.answer(approvalId, answer)
      },
      choice: (peer, value) => void this.onChoice(id, peer, value),
      complete: (peer, option, value) => this.complete(id, peer, option, value),
      ended: (error) => {
        this.live.delete(id)
        this.errors.set(id, error)
        this.emit('changed', this.status())
      }
    }
  }

  /** Slash command suggestions (Discord): models for /model, skills and commands for /run; nothing for strangers. */
  async complete(id: ChannelId, peer: string, option: string, value: string): Promise<{ name: string; value: string }[]> {
    if (!this.port || !this.record(id).paired.some((p) => p.peer === peer)) return []
    const q = value.trim().toLowerCase().replace(/^\//, '')
    // A pack's skill option (/seo skill:…): its own skills.
    if (option.startsWith('skill:')) {
      const pack = skillMenu(this.port.commands()).find((e) => e.pack && e.key === option.slice('skill:'.length))?.pack ?? []
      return pack
        .filter((s) => !q || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q))
        .slice(0, 25)
        .map((s) => ({ name: `${s.name}${s.description ? `: ${s.description}` : ''}`, value: s.name }))
    }
    if (option === 'name') {
      const models = await this.port.models()
      return models.filter((m) => !q || m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q)).slice(0, 25).map((m) => ({ name: m.name, value: m.id }))
    }
    const kinds: Record<string, string> = { plugin: 'Plugin', mcp: 'MCP', skill: 'Skill' }
    return this.port
      .commands()
      .filter((c) => kinds[c.kind] && (!q || c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q)))
      .slice(0, 25)
      .map((c) => ({ name: `/${c.name} · ${kinds[c.kind]}${c.description ? `: ${c.description}` : ''}`, value: `/${c.name}` }))
  }

  /** Someone new: a request for the user at the PC, and one reply telling them so. */
  private async request(id: ChannelId, channel: Channel, from: Sender, text: string): Promise<void> {
    const r = this.record(id)
    if (r.blocked.some((p) => p.peer === from.peer)) return
    const expired = this.expire(r)
    if (r.pending.some((p) => p.peer === from.peer)) {
      if (expired) this.save()
      return
    }
    if (r.pending.length >= MAX_PENDING) return
    r.pending.push({ peer: from.peer, name: from.name, ...(from.username ? { username: from.username } : {}), text: (text || '(a file)').slice(0, 200), at: Date.now() })
    this.save()
    this.port?.requestNotice(LABEL[id], from.username ? `${from.name} (@${from.username})` : from.name)
    await channel
      .send(from.peer, `This bot belongs to someone's Llama Run. They've been asked whether to let you in.\nYour ${LABEL[id]} id is ${from.peer}.`)
      .catch(() => {})
  }

  /** A model button from /model. */
  private async onChoice(id: ChannelId, peer: string, value: string): Promise<void> {
    const channel = this.live.get(id)
    const paired = this.record(id).paired.find((p) => p.peer === peer)
    if (!channel || !paired || !this.port) return
    // A skill picked from a pack's buttons runs as its /command.
    if (value.startsWith('skill:')) return this.onMessage(id, { peer, name: paired.name, ...(paired.username ? { username: paired.username } : {}) }, `/${value.slice('skill:'.length)}`)
    if (!value.startsWith('model:')) return
    const model = value.slice('model:'.length)
    const name = (await this.port.models()).find((m) => m.id === model)?.name ?? model
    this.pickModel(paired, model)
    await channel.send(peer, paired.chatId ? `This chat now uses ${name}.` : `Your next chat starts with ${name}.`).catch(() => {})
  }

  private pickModel(paired: Paired, model: string): void {
    paired.model = model
    if (paired.chatId) this.port!.setModel(paired.chatId, model)
    this.save()
  }

  /** Exposed for tests. */
  async onMessage(id: ChannelId, from: Sender, raw: string, extra: MessageExtra = {}): Promise<void> {
    const channel = this.live.get(id)
    if (!channel || !this.port) return
    const paired = this.record(id).paired.find((p) => p.peer === from.peer)
    if (!paired) return this.request(id, channel, from, raw)
    const port = this.port
    // A menu that failed to arrive earlier gets another try.
    if (channel.personalMenus) void this.sendMenu(id, from.peer, menuCommands(port.commands()))
    const text = fromMenu(raw, port.commands())
    const command = /^\/([a-z]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text.trim())
    const name = command?.[1].toLowerCase()
    const arg = command?.[2]?.trim() ?? ''
    const reply = (t: string): Promise<void> => channel.send(from.peer, t).catch(() => {})

    if (name === 'start' || name === 'help') return reply(HELP)
    if (name === 'new') {
      if (paired.chatId) this.routes.delete(paired.chatId)
      paired.chatId = undefined
      this.save()
      return reply('Started a new chat.')
    }
    if (name === 'stop') {
      if (paired.chatId && port.busy(paired.chatId)) {
        port.stop(paired.chatId)
        return reply('Stopped.')
      }
      return reply('Nothing is running.')
    }
    if (name === 'usage') return reply(port.usage(paired.chatId) || 'No usage yet.')
    if (name === 'status') {
      const running = paired.chatId ? port.busy(paired.chatId) : false
      const model = paired.chatId ? port.model(paired.chatId) : (paired.model ?? port.model(undefined))
      return reply(`Model: ${model}\nChat: ${paired.chatId ? 'ongoing' : 'none yet (your next message starts one)'}\nReply running: ${running ? 'yes' : 'no'}`)
    }
    if (name === 'compact') {
      if (!paired.chatId) return reply('Nothing to compact yet.')
      if (port.busy(paired.chatId)) return reply('Wait for the reply to finish, or /stop it.')
      await reply('Compacting…')
      return port.compact(paired.chatId).then(
        () => reply('Done: older messages are summarised.'),
        (err: Error) => reply(`Couldn't compact: ${err.message}`)
      )
    }
    if (name === 'model') return this.modelCommand(channel, paired, arg, reply)
    // A skill pack from the menu (/li, /seo): buttons for its skills, unless a skill has exactly that name and words follow.
    const packKey = /^\/([a-z0-9_]+)(?:@\w+)?\s*$/i.exec(raw.trim())?.[1]?.toLowerCase()
    const pack = packKey ? skillMenu(port.commands()).find((e) => e.pack && e.key === packKey)?.pack : undefined
    if (pack && channel.choose) {
      return channel.choose(
        from.peer,
        `${pack.length} ${packKey} skills. Pick one, or send /${menuName(pack[0].name)} with what you want.`,
        pack.map((s) => ({ label: s.name, value: `skill:${s.name}` }))
      )
    }
    if (name === 'tools') {
      const tools = port.tools?.() ?? []
      if (!tools.length) return reply('No tools right now.')
      const groups = new Map<string, string[]>()
      for (const t of tools) groups.set(t.server, [...(groups.get(t.server) ?? []), t.name])
      return reply([...groups].map(([server, names]) => `${server} (${names.length}):\n${names.join(', ')}`).join('\n\n'))
    }
    // A plugin's /command: it answers itself, without the model.
    if (text.trim().startsWith('/') && port.pluginCommand) {
      const ran = await port.pluginCommand(paired.chatId, text).catch((err: Error) => ({ chatId: paired.chatId ?? '', reply: `That command failed: ${err.message}` }))
      if (ran) {
        if (ran.chatId && ran.chatId !== paired.chatId) {
          paired.chatId = ran.chatId
          this.routes.set(ran.chatId, { id, peer: from.peer })
          this.save()
        }
        if (!ran.reply) return reply('Done.')
        return void (await (channel.sendFormatted ? channel.sendFormatted(from.peer, ran.reply) : channel.send(from.peer, ran.reply)).catch(() => {}))
      }
    }

    if (extra.messageId) void channel.react?.(from.peer, extra.messageId, '👀')
    for (const file of extra.missed ?? []) await reply(`Couldn't download ${file}. Files can be up to 20 MB.`)
    const attachments: ChatAttachment[] = []
    for (const file of extra.files ?? []) {
      const a = await port.attach?.(file).catch(() => null)
      if (a) attachments.push(a)
      else await reply(`Couldn't read ${file.name}.`)
    }
    const message = text.trim() || (attachments.length ? (attachments.some((a) => a.kind === 'image') ? 'What do you see in this?' : 'Here is a file.') : '')
    if (!message) return

    // An open question in their chat: this message is the answer.
    const open = paired.chatId ? approvals.current(paired.chatId) : null
    if (((open?.kind === 'question' && open.other !== false) || open?.kind === 'plan') && !attachments.length) {
      approvals.reply(open.id, message)
      return
    }
    // A reply is running: this message waits its turn here, then goes in the same way as any other (as a
    // remote message, with its files, and answered in this chat), not as if it had been typed on the desktop.
    // Blocked, removed or disconnected while this waited or ran: nothing more goes in from them, and
    // nothing more goes back to them.
    const allowed = (): boolean => this.live.get(id) === channel && this.record(id).paired.includes(paired)
    let release = (): void => {}
    if (paired.chatId && port.busy(paired.chatId)) {
      const chatId = paired.chatId
      void reply('Queued: it goes in when the current reply finishes. /stop stops the reply.')
      const before = this.lanes.get(chatId) ?? Promise.resolve()
      const mine = new Promise<void>((resolve) => (release = resolve))
      const lane = before.then(() => mine)
      this.lanes.set(chatId, lane)
      void lane.then(() => this.lanes.get(chatId) === lane && this.lanes.delete(chatId))
      await before
      while (port.busy(chatId) && allowed()) await new Promise((r) => setTimeout(r, QUEUE_POLL_MS))
    }
    if (!allowed()) return release()
    const typing = setInterval(() => void channel.typing(from.peer), 4500)
    void channel.typing(from.peer)
    let unwatch = (): void => {}
    const stream = channel.draft && channel.edit && port.watch ? new StreamedReply(channel as Channel & Required<Pick<Channel, 'draft' | 'edit'>>, from.peer) : null
    const images: string[] = []
    try {
      const run = await port.ask(paired.chatId, message, LABEL[id], { ...(!paired.chatId && paired.model ? { model: paired.model } : {}), ...(attachments.length ? { attachments } : {}) })
      if (run.chatId !== paired.chatId) {
        paired.chatId = run.chatId
        this.routes.set(run.chatId, { id, peer: from.peer })
        this.save()
      }
      unwatch =
        port.watch?.(run.chatId, (event) => {
          if (!allowed()) return
          if (event.type === 'delta') stream?.add(event.text)
          else if (event.type === 'tool') stream?.tool(`Using ${event.tool.name}…`)
          else if (event.type === 'tool-done') {
            stream?.tool(null)
            const saved = event.part.name === 'image_generate' && event.part.status === 'done' ? savedImage(event.part.result) : null
            if (saved) images.push(saved)
          }
        }) ?? unwatch
      const done = await run.done
      unwatch()
      if (done.status === 'cancelled' || !allowed()) return void (await stream?.abandon())
      if (done.status === 'error') {
        await stream?.abandon()
        return reply(`Something went wrong: ${done.error ?? 'the reply failed'}`)
      }
      const content = done.content || (images.length ? '' : '(no text in the reply)')
      if (content) {
        if (stream) await stream.finish(content)
        else if (channel.sendFormatted) await channel.sendFormatted(from.peer, content)
        else await reply(content)
      } else await stream?.abandon()
      for (const path of images) await channel.sendImage?.(from.peer, path).catch(() => {})
    } catch (err) {
      unwatch()
      await stream?.abandon()
      if (allowed()) await reply(`Couldn't send that to Llama Run: ${(err as Error).message}`)
    } finally {
      clearInterval(typing)
      release()
    }
  }

  private async modelCommand(channel: Channel, paired: Paired, arg: string, reply: (t: string) => Promise<void>): Promise<void> {
    const port = this.port!
    const models = await port.models()
    const current = paired.chatId ? port.model(paired.chatId) : (paired.model ?? port.model(undefined))
    if (!arg) {
      if (channel.choose) {
        return channel.choose(
          paired.peer,
          `Model: ${models.find((m) => m.id === current)?.name ?? current}\nPick one:`,
          models.map((m) => ({ label: `${m.id === current ? '✓ ' : ''}${m.name}`, value: `model:${m.id}` }))
        )
      }
      return reply(`Model: ${current}\n\n${models.map((m, i) => `${i + 1}. ${m.name}${m.id === current ? ' (current)' : ''}`).join('\n')}\n\nSend /model <number or name> to switch.`)
    }
    const n = /^\d+$/.test(arg) ? Number(arg) : 0
    const q = arg.toLowerCase()
    const pick = n ? models[n - 1] : (models.find((m) => m.id.toLowerCase() === q || m.name.toLowerCase() === q) ?? models.find((m) => m.name.toLowerCase().includes(q)))
    if (!pick) return reply(`No model matches "${arg}". Send /model to see the list.`)
    this.pickModel(paired, pick.id)
    return reply(paired.chatId ? `This chat now uses ${pick.name}.` : `Your next chat starts with ${pick.name}.`)
  }

  stop(): void {
    for (const id of IDS) this.close(id)
  }
}

export const channelHub = new ChannelHub()
