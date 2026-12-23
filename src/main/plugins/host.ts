import { EventEmitter } from 'node:events'
import { attachArgs, recentFailures, recordHealth, reduceExceptionMessage, reduceMessage, signatureFromText } from './health'
import { isEvolved } from './versions'
import { recordReach, writeWatchFile, type ReachEntry } from './reach'
import { recordCall } from './minedTests'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, watch, type FSWatcher } from 'node:fs'
import { join, resolve } from 'node:path'
import { app, dialog, globalShortcut, Notification, shell } from 'electron'
import type {
  PluginAppPermission,
  ChatAttachment,
  ChatEvent,
  ChatMessage,
  McpToolInfo,
  PluginAttachmentFile,
  PluginSearchResult,
  PluginButtonContext,
  PluginInfo,
  PluginPermission,
  PluginSurfaces,
  PluginToolCall,
  PluginRuntimeStatus,
  PluginState,
  SlashCommand,
  UiNode
} from '@shared/types'
import { requestedThinking } from '@shared/thinking'
import { contextWindowFor } from '../chats/context'
import { BUILTIN_COMMANDS, chatService, modelInfo } from '../chats/service'
import { memoryStore } from '../memory/store'
import { installSkills } from '../skills/install'
import { skillStore } from '../skills/store'
import { availableModelIds, generate } from '../llm'
import { mcp, type McpToolResult } from '../mcp/manager'
import { iconPath, logsDir, pluginDataKey, pluginDataPath, pluginsDir, pythonExecutable } from '../paths'
import { moveAside, moveDataToIds } from './dataFolders'
import { settings } from '../settings'
import { openChatWindow } from '../windows/chat'
import { Broker, type BrokerPeer } from './broker'
import { installPlugin, installRequirements, removePluginFolder } from './install'
import { confirmPluginInstall, directoryServer, listServers, requestMcpServer, searchDirectory } from './installRequests'
import { searchMarketplace } from './marketplace'
import { orderPlugins, readManifest, type PluginManifest } from './manifest'
import { allows, effectiveGrants, openablePath, opensAsDocument, opensOffline, openTarget } from './permissions'
import { approveToolCall, pluginToolKey } from './toolPermissions'
import { actionFromParams, CORE_METHODS, listStartApps, performAction, type Caller } from '../coreActions'
import { randomUUID } from 'node:crypto'
import { PluginProcess, type LoadInfo } from './process'
import { closePluginDialogs, showPluginDialog } from './ui/dialogs'
import { hudHost } from './ui/hud'
import {
  appWindowOpen,
  closePanel,
  focusAppWindow,
  setAppBadge,
  closePluginPanels,
  openPanel,
  refreshAppWindows,
  reloadPluginPanels,
  renderPanel,
  setPanelOnTop,
  setPanelState,
  setPanelTitle,
  showFile
} from './ui/panels'
import { APP_PERMISSIONS as APP_PERMISSION_LABELS, AppExtras, appSpec, pluginApps, realExtrasDeps, windowsOf, type AppPanelHint, type AppSpec } from './apps'
import { openSettings } from '../windows/settings'
import { pluginSettings } from './ui/settingsForms'
import { attachmentFiles, renderedHtml, searchResults, SurfaceRegistry } from './surfaces'
import { usageStore } from '../usage'
import { forgetStorePlugin } from './storeOrigin'

/** Whether memory is on in Settings (it is unless turned off). */
const memoryOn = (): boolean => settings.get('memoryEnabled') !== false

function memoryOnOrThrow(): void {
  if (!memoryOn()) throw new Error("Memory is turned off in Llama Run's settings")
}

export interface BeforeGenerationResult {
  input_text: string
  model: string
  cancel: boolean
  cancelled_by: string | null
  /** Why it was cancelled, when the canceller said. */
  reason?: string
  /** Context hooks added for this turn (session start and prompt hooks). */
  context?: string
}

/** The chat a hook event belongs to. */
export interface HookScope {
  chatId: string
  /** The folder the chat works in. */
  cwd: string
}

/**
 * Hook handlers built into Llama Run that run in-process on the plugin events,
 * before any plugin's. The user's hooks.json (Claude Code's format) is one:
 * UserPromptSubmit runs on before_text_generation, SessionStart on
 * session_start, PreToolUse / PostToolUse on before / after_tool_call and Stop
 * on stop.
 */
export interface BuiltinHooks {
  /** How it is named in notes, e.g. "your hooks". */
  label: string
  /** Whether it has anything for an event right now, so a chat can skip the work. */
  watches(event: 'prompt' | 'session_start' | 'tool' | 'stop'): boolean
  onPrompt(scope: HookScope, prompt: string): Promise<{ blocked: boolean; reason: string; context: string }>
  onSessionStart(scope: HookScope): Promise<string>
  onBeforeToolCall(scope: HookScope, tool: string, args: Record<string, unknown>): Promise<{ blocked: boolean; reason: string }>
  onAfterToolCall(scope: HookScope, tool: string, args: Record<string, unknown>, result: string, isError: boolean): Promise<string>
  /** Text to send back so the model keeps going, or null to let the reply end. */
  onStop(scope: HookScope, again: boolean): Promise<string | null>
}

type HookName = 'before_text_generation' | 'after_text_generation' | 'before_tool_call' | 'after_tool_call' | 'session_start' | 'stop'

export interface AfterGenerationResult {
  input_text: string
  response_text: string
  model: string
}

const HOOK_TIMEOUT_MS = 120_000
/** Tools can ask the user things (an install dialog, say), so they get longer than hooks. */
const TOOL_TIMEOUT_MS = 15 * 60_000
const MAX_RESTARTS = 5

interface PluginRecord {
  id: string
  folder: string
  linked: boolean
  manifest: PluginManifest | null
  /** Manifest or dependency problem: the plugin can't start. */
  problem?: string
  /** Last load or runtime error reported by the plugin. */
  error?: string
  process: PluginProcess | null
  load: LoadInfo | null
  starting: Promise<void> | null
  state: PluginState
  crashes: number[]
  restartTimer?: NodeJS.Timeout
  blocked: Set<PluginPermission>
  icon?: string
  watcher?: FSWatcher
  /** The folder it watches (a link can be pointed at another one). */
  watched?: string
  /** Global shortcuts the plugin registered: its id -> accelerator. */
  shortcuts?: Map<string, string>
  /** Text the plugin adds to every chat turn's instructions: its key -> text. */
  context?: Map<string, string>
  /** Slash commands it added to the chat box: name -> [description, args hint]. */
  commands?: Map<string, [string, string]>
  /** Theme CSS it applies to the app's windows. */
  css?: string
  /** The action running now (a window it opens can then be opened again by its app). */
  action?: string
}

/** Command names: letters, digits, - and _, starting with a letter. */
const COMMAND_NAME = /^[a-z][a-z0-9_-]{0,31}$/
const MAX_CONTEXT_CHARS = 4000
const MAX_CSS_CHARS = 100_000
const COMMAND_TIMEOUT_MS = 5 * 60_000
/** Drawing a code block or a tool card. */
const RENDER_TIMEOUT_MS = 30_000
/** A click the user made: the plugin may ask them things. */
const CLICK_TIMEOUT_MS = 5 * 60_000
/** How long the overlay waits for a search provider's results (SDK 1.10); late ones are dropped. */
const SEARCH_TIMEOUT_MS = 1_200

/** Images (data: URLs) a plugin posts with a message. */
function postedImages(value: unknown): ChatAttachment[] {
  if (!Array.isArray(value)) return []
  return value.slice(0, 6).flatMap((v, i): ChatAttachment[] => {
    const src = typeof v === 'string' ? v : (v as { src?: unknown })?.src
    if (typeof src !== 'string') return []
    const m = /^data:(image\/[\w.+-]+);base64,/.exec(src)
    if (!m) return []
    return [{ id: `${Date.now()}-${i}`, kind: 'image', name: `image-${i + 1}`, mimeType: m[1], size: src.length, dataUrl: src }]
  })
}

const withoutFolder = <T extends { folder: string }>({ folder: _folder, ...rest }: T): Omit<T, 'folder'> => rest

/** What a plugin gets back for a chat turn it sent. */
function turnResult(chatId: string, m: ChatMessage): Record<string, unknown> {
  return {
    chat_id: chatId,
    message_id: m.id,
    text: m.content,
    status: m.status,
    error: m.error ?? null,
    model: m.model ?? null,
    tools: m.tools ?? []
  }
}

class PermissionDenied extends Error {}

/**
 * For the model's calls through a plugin without "network": the real path of a document that LlamaRun's offline
 * viewer shows in place of its app, because the app could reach the internet (as openTarget does for the plugin's
 * own calls). Null for folders, missing paths and files that open offline or ask anyway (programs and the like).
 */
function offlineViewerPath(path: string): string | null {
  try {
    const real = realpathSync.native(resolve(path))
    return statSync(real).isFile() && opensAsDocument(real) && !opensOffline(real) ? real : null
  } catch {
    return null
  }
}

/**
 * Supervises plugins. Each one runs in its own bundled-Python process with
 * the permissions the user granted; the SDK's host calls (models, MCP, UI,
 * other plugins) come back here over JSON-RPC and are checked per plugin.
 */
/** Who started a call into a plugin, for the app.* calls it makes while handling it (see coreActions). */
interface CallOrigin {
  caller: Exclude<Caller, 'plugin'>
  chatId?: string
  signal?: AbortSignal
  /** A failed call tried again after a fix: what the user allowed the first time; nothing else asks. */
  replay?: ReadonlySet<string>
  /** Told each thing the user allowed while the call ran. */
  allowed?(key: string): void
}

class PluginHost extends EventEmitter<{
  changed: [PluginInfo[]]
  status: [PluginRuntimeStatus]
  commands: [SlashCommand[]]
  css: [string]
  /** Buttons, renderers, status items, pages and the rest changed (SDK 1.6). */
  surfaces: [PluginSurfaces]
  /** A plugin's Settings page drew a new tree. */
  pageTree: [{ plugin: string; id: string; tree: UiNode }]
}> {
  private records = new Map<string, PluginRecord>()
  private order: string[] = []
  private ready: Promise<void> | null = null
  /** The one-time move of data folders to their ids was tried in this run (see moveDataFolders). */
  private dataMoved = false
  /** Numbers the settings changes sent to plugins, which handle them on several threads: an older one never wins. */
  private settingsChanges = 0
  private runtime: PluginRuntimeStatus = { state: 'stopped', pythonPath: pythonExecutable() }
  private changedTimer: NodeJS.Timeout | null = null
  private surfacesTimer: NodeJS.Timeout | null = null
  private readonly surfaceRegistry = new SurfaceRegistry()
  readonly broker = new Broker(() => this.peers())
  /** Plugins asked to open their app window: the first window each opens is it. */
  private readonly appOpening = new Set<string>()
  /** Apps a shortcut opened as Llama Run started (see expectApp). */
  private readonly appExpected = new Set<string>()
  /** Opens in progress, so overlapping ones share one. */
  private readonly appOpens = new Map<string, Promise<void>>()
  private extras: AppExtras | null = null
  /**
   * Calls into plugins that someone started, while they run: a random token -> who started it. The token
   * goes with the call (tools.call, ui.search_select, commands.run) and the SDK sends it back with the
   * app.* calls the plugin makes while handling it; anything else (a made-up token, one of another
   * plugin's, one whose call ended) counts as the plugin's own background work.
   */
  private readonly origins = new Map<string, { plugin: string } & CallOrigin>()

  /** Runs `request` with a fresh origin token for this call, forgotten when it ends. */
  private async withOrigin<T>(plugin: string, origin: CallOrigin, request: (token: string) => Promise<T>): Promise<T> {
    const token = randomUUID()
    this.origins.set(token, { plugin, ...origin })
    try {
      return await request(token)
    } finally {
      this.origins.delete(token)
    }
  }

  constructor() {
    super()
    hudHost.onClick = (pluginId, hudId, event) => {
      void this.records.get(pluginId)?.process?.request('ui.event', { id: hudId, event }).catch(() => {})
    }
  }

  get status(): PluginRuntimeStatus {
    return this.runtime
  }

  /** Drops a plugin's record and its place in the order together, so a refresh in between never finds half of it. */
  private forget(id: string): void {
    this.records.delete(id)
    this.order = this.order.filter((x) => x !== id)
  }

  get list(): PluginInfo[] {
    return this.order.map((id) => this.info(this.records.get(id)!))
  }

  // ---------------------------------------------------------------- lifecycle

  /** Reads the installed plugins and loads them; done once each has loaded or failed to. */
  start(): Promise<void> {
    this.open()
    return this.ready!
  }

  /** Reads the installed plugins and starts loading them, without waiting: one stuck in on_load holds nothing else up. */
  open(): void {
    if (this.ready) return
    const python = pythonExecutable()
    if (existsSync(python)) this.setStatus({ state: 'running', pythonPath: python, error: undefined })
    else this.setStatus({ state: 'unavailable', pythonPath: python, error: `Bundled Python not found at ${python}. Run "npm run fetch-python".` })
    this.discover()
    this.ready = this.startAll()
  }

  private async startAll(): Promise<void> {
    await Promise.allSettled(this.order.map((id) => this.startPlugin(this.records.get(id)!)))
  }

  async stop(): Promise<void> {
    await Promise.allSettled([...this.records.values()].map((r) => this.stopPlugin(r)))
    for (const r of this.records.values()) r.watcher?.close()
    hudHost.close()
    this.setStatus({ state: 'stopped' })
    this.flushLog()
  }

  /** Reads every plugin folder (and dev links) and computes the load order. */
  private discover(): void {
    mkdirSync(pluginsDir(), { recursive: true })
    const folders = new Map<string, { folder: string; linked: boolean }>()
    for (const name of readdirSync(pluginsDir())) {
      const folder = join(pluginsDir(), name)
      // Not an error for a link whose target is gone: it's only not a plugin.
      if (!name.startsWith('.') && statSync(folder, { throwIfNoEntry: false })?.isDirectory()) folders.set(name, { folder, linked: false })
    }
    for (const [id, folder] of Object.entries(settings.get('pluginLinks'))) {
      if (existsSync(folder)) folders.set(id, { folder, linked: true })
    }

    for (const [id, record] of this.records) {
      if (!folders.has(id)) {
        void this.stopPlugin(record)
        record.watcher?.close()
        this.forget(id)
      }
    }
    for (const [id, { folder, linked }] of folders) {
      const existing = this.records.get(id)
      const record: PluginRecord = existing ?? {
        id,
        folder,
        linked,
        manifest: null,
        process: null,
        load: null,
        starting: null,
        state: 'stopped',
        crashes: [],
        blocked: new Set()
      }
      record.folder = folder
      record.linked = linked
      record.problem = undefined
      try {
        record.manifest = readManifest(folder)
      } catch (err) {
        record.manifest = null
        record.problem = (err as Error).message
      }
      const icon = join(folder, 'icon.png')
      record.icon = existsSync(icon) ? `data:image/png;base64,${readFileSync(icon).toString('base64')}` : undefined
      // An update may rename the app or change its icon: its shortcuts follow.
      if (record.manifest && pluginApps.get(id)) {
        try {
          pluginApps.refresh(this.appSpecOf(record)!)
          // Also new or renamed actions: its jump list follows (only what changed is rewritten).
          this.extras?.sync()
        } catch (err) {
          this.log('warning', `couldn't refresh its app shortcuts: ${(err as Error).message}`, record.manifest.name)
        }
      }
      if (record.watcher && record.watched !== folder) {
        record.watcher.close()
        record.watcher = undefined
      }
      if (linked && !record.watcher) this.watchLinked(record)
      this.records.set(id, record)
    }

    // A plugin's data folder is named after its id. Ids that would share one (Notes and notes, notes.pro
    // and notes_pro) can't be installed together; of two installed before that was refused, the first
    // keeps it, even while its plugin.json doesn't load, and the other doesn't run.
    const byFolder = new Map<string, PluginRecord[]>()
    for (const r of [...this.records.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
      const key = pluginDataKey(r.id)
      byFolder.set(key, [...(byFolder.get(key) ?? []), r])
    }
    for (const [, [first, ...rest]] of byFolder)
      for (const r of rest) {
        if (!r.manifest) continue
        r.problem = `its id would share a data folder with plugin "${first.id}" (ids that differ only in capitals or punctuation share one): uninstall one of them`
        if (r.process?.running) void this.stopPlugin(r)
      }

    const valid = [...this.records.values()].filter((r) => r.manifest && !r.problem)
    // A module belongs to the plugin that had it first, not to whichever id sorts first: a plugin
    // installed later with the same module can't take over its services or shared data, not even
    // while the owner's plugin.json doesn't load. Case-blind, because Windows folder names are.
    const owners = settings.get('pluginModules')
    const claims = new Map<string, PluginRecord[]>()
    for (const r of valid.sort((a, b) => a.id.localeCompare(b.id))) {
      const name = r.manifest!.module.toLowerCase()
      claims.set(name, [...(claims.get(name) ?? []), r])
    }
    const claimed: Record<string, string> = {}
    for (const [name, rs] of claims) {
      const recorded = owners[name]
      const owner = rs.find((r) => r.id === recorded) ?? (recorded && this.records.has(recorded) ? undefined : rs[0])
      if (owner && recorded !== owner.id) claimed[name] = owner.id
      for (const r of rs) {
        if (r === owner) continue
        r.problem = `module "${r.manifest!.module}" is already used by plugin "${owner?.id ?? recorded}"`
        // It may have been running before the owner came back (an update renamed its module).
        if (r.process?.running) void this.stopPlugin(r)
      }
    }
    if (Object.keys(claimed).length) settings.set({ pluginModules: { ...owners, ...claimed } })
    if (!this.dataMoved) {
      this.dataMoved = true
      this.moveDataFolders({ ...owners, ...claimed }, byFolder)
    }
    const candidates = valid.filter((r) => !r.problem)
    const versions = Object.fromEntries(candidates.map((r) => [r.manifest!.module, r.manifest!.version]))
    const { order, problems } = orderPlugins(
      candidates.map((r) => ({ id: r.id, module: r.manifest!.module, dependencies: r.manifest!.dependencies })),
      versions
    )
    for (const [id, problem] of problems) this.records.get(id)!.problem = problem
    const rest = [...this.records.values()].filter((r) => !order.some((o) => o.id === r.id)).map((r) => r.id).sort()
    this.order = [...order.map((o) => o.id), ...rest]
    this.emitChanged()
  }

  /**
   * On the first start of this version, before any plugin runs: each installed plugin's data moves from
   * PluginData/<module> to PluginData/<its id>. Only a module's owner takes its old folder, and only
   * the first of two ids that share a folder.
   */
  private moveDataFolders(owners: Record<string, string>, byFolder: Map<string, PluginRecord[]>): void {
    const moves: { id: string; module: string }[] = []
    for (const [name, id] of Object.entries(owners)) {
      const record = this.records.get(id)
      if (!record || byFolder.get(pluginDataKey(id))?.[0] !== record) continue
      // The module's own spelling where plugin.json loads (case matters outside Windows).
      const module = record.manifest?.module.toLowerCase() === name ? record.manifest.module : name
      moves.push({ id, module })
    }
    for (const problem of moveDataToIds(moves)) this.log('warning', `couldn't move its data to its new folder, will try again next start: ${problem}`)
  }

  private grantsOf(record: PluginRecord): PluginPermission[] | null {
    const granted = settings.get('pluginGrants')[record.id]
    if (!granted || !record.manifest) return null
    return effectiveGrants(record.manifest.permissions, granted)
  }

  private enabled(record: PluginRecord): boolean {
    return settings.get('pluginsEnabled')[record.id] !== false
  }

  private startPlugin(record: PluginRecord): Promise<void> {
    if (record.starting) return record.starting
    if (record.process?.running) return Promise.resolve()
    const run = async (): Promise<void> => {
      if (!record.manifest || record.problem) {
        record.state = 'error'
        return
      }
      if (!this.enabled(record)) {
        record.state = 'disabled'
        return
      }
      const grants = this.grantsOf(record)
      if (!grants) {
        record.state = 'needs-consent'
        return
      }
      if (this.runtime.state === 'unavailable') {
        record.state = 'error'
        record.error = this.runtime.error
        return
      }
      const manifest = record.manifest
      record.state = 'starting'
      record.error = undefined
      record.blocked.clear()
      this.emitChanged()
      const proc = new PluginProcess({
        id: record.id,
        name: manifest.name,
        folder: record.folder,
        dataDir: pluginDataPath(record.id),
        grants,
        debug: !app.isPackaged,
        watch: writeWatchFile(record.id, manifest.version),
        handlers: this.hostApi(record, grants),
        onNotification: (method, params) => this.onNotification(record, method, params),
        log: (level, message) => {
          this.log(level, message, manifest.name)
          if (level === 'error') recordHealth(record.id, manifest.version, 'error', message)
        }
      })
      record.process = proc
      proc.on('exit', (code) => this.onCrash(record, code))
      try {
        const info = await proc.start()
        record.load = info
        record.error = info.error ?? undefined
        record.state = info.loaded ? 'running' : 'error'
        if (!info.loaded) recordHealth(record.id, manifest.version, 'load', info.error ?? 'did not load')
        // For the logs only: users don't need to know which Python plugins run on.
        if (info.pythonVersion && info.pythonVersion !== this.runtime.pythonVersion) this.log('info', `plugins run on Python ${info.pythonVersion}`)
        this.setStatus({ pythonVersion: info.pythonVersion })
      } catch (err) {
        record.process = null
        // Stopped while it loaded: not a failure of the plugin's.
        if (proc.stopped) {
          record.state = 'stopped'
          return
        }
        record.error = (err as Error).message
        record.state = 'error'
        recordHealth(record.id, manifest.version, 'load', record.error)
      }
    }
    record.starting = run().finally(() => {
      record.starting = null
      this.emitChanged()
      // An app on the user's other computer: asked once, now that it runs here.
      if (record.state === 'running') void this.offerSyncedApp(record.id)
    })
    return record.starting
  }

  private async stopPlugin(record: PluginRecord): Promise<void> {
    if (record.starting) {
      record.process?.kill()
      await record.starting.catch(() => {})
    }
    // After the wait, during which it may have crashed and planned a restart.
    clearTimeout(record.restartTimer)
    const proc = record.process
    record.process = null
    record.load = null
    this.cleanupSurfaces(record)
    if (proc) await proc.stop()
    record.state = 'stopped'
  }

  private async restartPlugin(record: PluginRecord): Promise<void> {
    const reopen = appWindowOpen(record.id)
    await this.stopPlugin(record)
    record.crashes = []
    await this.startPlugin(record)
    if (reopen) void this.openApp(record.id)
  }

  private cleanupSurfaces(record: PluginRecord): void {
    hudHost.removePlugin(record.id)
    closePluginPanels(record.id)
    closePluginDialogs(record.id)
    pluginSettings.forget(record.id)
    this.broker.forget(record.id)
    for (const accelerator of record.shortcuts?.values() ?? []) globalShortcut.unregister(accelerator)
    record.shortcuts?.clear()
    record.context?.clear()
    if (record.commands?.size) {
      record.commands.clear()
      this.emit('commands', this.commands())
    }
    if (record.css) {
      record.css = undefined
      this.emit('css', this.css())
    }
    if (this.surfaceRegistry.forget(record.id)) this.surfacesChanged()
  }

  // ------------------------------------------- chat window and Settings surfaces (SDK 1.6)

  /** What running plugins added to the chat window and Settings. */
  surfaces(): PluginSurfaces {
    return this.surfaceRegistry.snapshot(this.order, (id) => this.pluginName(id), (id) => !!this.records.get(id)?.process)
  }

  private surfacesChanged(): void {
    if (this.surfacesTimer) return
    this.surfacesTimer = setTimeout(() => {
      this.surfacesTimer = null
      this.emit('surfaces', this.surfaces())
    }, 30)
  }

  private running(pluginId: string): PluginProcess {
    const proc = this.records.get(pluginId)?.process
    if (!proc?.running) throw new Error(`${this.pluginName(pluginId)} is not running`)
    return proc
  }

  /** HTML for a fenced code block in a reply, from the plugin that draws its language. */
  async renderBlock(language: string, code: string): Promise<string | null> {
    const pluginId = this.surfaceRegistry.rendererFor(String(language).toLowerCase())
    if (!pluginId) return null
    const out = await this.running(pluginId).request('ui.render_block', { language, code: String(code) }, RENDER_TIMEOUT_MS)
    return renderedHtml(out)
  }

  /** A plugin's button was clicked. Composer buttons may hand back text for the chat box. */
  async clickButton(pluginId: string, id: string, context: PluginButtonContext): Promise<string | null> {
    if (!this.surfaceRegistry.hasButton(pluginId, id)) throw new Error('That button is gone')
    const ctx = {
      chat_id: context?.chatId ?? null,
      message_id: context?.messageId ?? null,
      message_text: context?.messageText ?? null,
      role: context?.role ?? null,
      draft: context?.draft ?? null
    }
    const out = await this.running(pluginId).request('ui.button', { id, context: ctx }, CLICK_TIMEOUT_MS)
    return typeof out === 'string' && out ? out : null
  }

  async clickStatus(pluginId: string, id: string): Promise<void> {
    if (!this.surfaceRegistry.isClickable(pluginId, id)) return
    await this.running(pluginId).request('ui.status_click', { id }, CLICK_TIMEOUT_MS)
  }

  /**
   * HTML for a tool call's card, from the plugin that offers the tool (and
   * only for its own tools: `server` must be its name and the tool one it offers).
   */
  async renderToolCard(server: string, tool: string, call: PluginToolCall): Promise<string | null> {
    const record = this.order
      .map((id) => this.records.get(id)!)
      .find((r) => r.manifest?.name === server && r.load?.tools.some((t) => t.name === tool) && this.surfaceRegistry.hasToolCard(r.id, tool))
    if (!record?.process?.running || !allows(this.grantsOf(record) ?? [], 'tools')) return null
    const out = await record.process.request(
      'ui.render_card',
      { tool, arguments: call?.args ?? {}, result: call?.result ?? null, status: call?.status ?? 'done' },
      RENDER_TIMEOUT_MS
    )
    return renderedHtml(out)
  }

  /** Files from a plugin's attach-menu entry. */
  async attach(pluginId: string, id: string, chatId: string | null): Promise<PluginAttachmentFile[]> {
    if (!this.surfaceRegistry.hasAttachSource(pluginId, id)) throw new Error('That attachment source is gone')
    return attachmentFiles(await this.running(pluginId).request('ui.attach', { id, chat_id: chatId }, CLICK_TIMEOUT_MS))
  }

  /**
   * Results for what is typed in the overlay, from every running plugin's search
   * providers (SDK 1.10), best first. A provider that fails or is slow adds nothing. `shown` are the
   * results the overlay shows now: their lists stay pickable until this new list replaces them.
   * The text goes whole: a result may run it (a command, a link), and a cut one would do something else.
   */
  async search(query: string, shown: { plugin: string; provider: string; id: string }[] = []): Promise<PluginSearchResult[]> {
    const text = String(query ?? '')
    if (!text.trim() || text.trimStart().startsWith('/')) return []
    const lists = await Promise.all(
      this.surfaceRegistry.searchProviders(this.order).map(async ({ plugin, id, label }) => {
        const record = this.records.get(plugin)
        if (!record?.process?.running || !allows(this.grantsOf(record) ?? [], 'search')) return []
        try {
          // Result ids are "<list>.<n>": the lists of what is shown.
          const keep = [...new Set(shown.filter((r) => r.plugin === plugin && r.provider === id).map((r) => String(r.id).split('.')[0]))]
          const out = await record.process.request('ui.search', { id, query: text, keep }, SEARCH_TIMEOUT_MS)
          return searchResults(out, { plugin, pluginName: this.pluginName(plugin), provider: id, providerLabel: label || this.pluginName(plugin) })
        } catch {
          return []
        }
      })
    )
    // Stable: equal scores keep plugin load order.
    return lists.flat().sort((a, b) => b.score - a.score)
  }

  /** A search result was picked. Text it hands back goes in the overlay's input box. */
  async searchSelect(pluginId: string, provider: string, id: string): Promise<string | null> {
    if (!this.surfaceRegistry.hasSearchProvider(pluginId, provider)) throw new Error('That search provider is gone')
    // The user picked it: what it opens or runs is theirs (see coreActions).
    const out = await this.withOrigin(pluginId, { caller: 'user' }, (origin) =>
      this.running(pluginId).request('ui.search_select', { id: provider, result: id, origin }, CLICK_TIMEOUT_MS)
    )
    return typeof out === 'string' ? out : null
  }

  pageTree(pluginId: string, id: string): UiNode | null {
    return this.surfaceRegistry.pageTree(pluginId, id)
  }

  /** A callback from a plugin's Settings page. */
  pageEvent(pluginId: string, id: string, event: string, payload: unknown, handler?: string): Promise<unknown> {
    if (!this.surfaceRegistry.hasPage(pluginId, id)) return Promise.reject(new Error('That page is gone'))
    if (event !== '$callback') return Promise.reject(new Error('invalid event name'))
    return this.sendUiEvent(pluginId, id, event, payload, handler)
  }

  // ------------------------------------------------- chat context, commands, theme

  /** What running plugins add to every turn's instructions. */
  contextText(): string {
    const blocks: string[] = []
    for (const id of this.order) {
      const r = this.records.get(id)!
      const texts = [...(r.context?.values() ?? [])].filter(Boolean)
      if (r.process && texts.length) blocks.push(`## From the ${r.manifest?.name ?? id} plugin\n${texts.join('\n')}`)
    }
    return blocks.join('\n\n')
  }

  /** Slash commands running plugins added. */
  commands(): SlashCommand[] {
    return this.order.flatMap((id) => {
      const r = this.records.get(id)!
      if (!r.process) return []
      return [...(r.commands?.entries() ?? [])].map(([name, [description, args]]) => ({
        name,
        description,
        kind: 'plugin' as const,
        plugin: r.manifest?.name ?? id,
        ...(args ? { args } : {})
      }))
    })
  }

  /** The plugin that registered the command typed at the start of `text`, if any. */
  matchCommand(text: string): { plugin: string; name: string } | null {
    const m = /^\/([a-z][a-z0-9_-]*)(?:\s|$)/i.exec(text.trim())
    if (!m) return null
    const name = m[1].toLowerCase()
    for (const id of this.order) {
      const r = this.records.get(id)!
      if (r.process && r.commands?.has(name)) return { plugin: id, name }
    }
    return null
  }

  async runCommand(pluginId: string, name: string, args: string, chatId: string): Promise<string | null> {
    const proc = this.records.get(pluginId)?.process
    if (!proc) throw new Error('The plugin is not running')
    // The user typed it (in a chat or a messaging app): what it opens or runs is theirs.
    const reply = await this.withOrigin(pluginId, { caller: 'user' }, (origin) => proc.request('commands.run', { name, args, chat_id: chatId, origin }, COMMAND_TIMEOUT_MS))
    return typeof reply === 'string' && reply.trim() ? reply : null
  }

  pluginName(id: string): string {
    return this.records.get(id)?.manifest?.name ?? id
  }

  /** Whether the plugin has the "network" permission (what it posts in a chat may then load from the internet). */
  mayReachNetwork(id: string): boolean {
    const record = this.records.get(id)
    return !!record && allows(this.grantsOf(record) ?? [], 'network')
  }

  /** Theme CSS from every running plugin, in load order. */
  css(): string {
    return this.order
      .map((id) => this.records.get(id)!)
      .filter((r) => r.css && r.process)
      .map((r) => `/* ${r.manifest?.name} */\n${r.css}`)
      .join('\n')
  }

  /**
   * Streams a chat turn a plugin started back to it as `chats.stream`
   * notifications (numbered, since the plugin handles them on a thread pool),
   * and resolves with the finished reply.
   */
  private async followTurn(record: PluginRecord, chatId: string, stream: string, done: Promise<ChatMessage>): Promise<unknown> {
    let seq = 0
    const send = (params: Record<string, unknown>): void => {
      if (stream) record.process?.notify('chats.stream', { stream, seq: seq++, ...params })
    }
    const forward = (e: ChatEvent): void => {
      if (e.type === 'delta' && e.chatId === chatId) send({ type: 'token', text: e.text })
      else if (e.type === 'tool' && e.chatId === chatId) send({ type: 'tool', name: e.tool.name, server: e.tool.server })
    }
    chatService.on('event', forward)
    send({ type: 'start', chat_id: chatId })
    try {
      return turnResult(chatId, await done)
    } finally {
      chatService.off('event', forward)
    }
  }

  private onCrash(record: PluginRecord, code: number | null): void {
    record.process = null
    record.load = null
    this.cleanupSurfaces(record)
    const now = Date.now()
    record.crashes = record.crashes.filter((t) => now - t < 60_000).concat(now)
    this.log('error', `plugin process exited unexpectedly (code ${code})`, record.manifest?.name ?? record.id)
    if (record.manifest) recordHealth(record.id, record.manifest.version, 'crash', `process exited unexpectedly (code ${code})`)
    if (record.crashes.length > MAX_RESTARTS) {
      record.state = 'error'
      record.error = 'Keeps crashing. Reload the plugin to try again.'
      this.emitChanged()
      return
    }
    record.state = 'crashed'
    record.error = `Restarting after a crash (exit code ${code})`
    this.emitChanged()
    const delay = Math.min(30_000, 1000 * 2 ** (record.crashes.length - 1))
    record.restartTimer = setTimeout(() => void this.startPlugin(record), delay)
  }

  /** Dev-linked plugins restart when their Python changes and reload panels when their TSX changes. */
  private watchLinked(record: PluginRecord): void {
    let timer: NodeJS.Timeout | null = null
    let python = false
    try {
      const folder = record.folder
      record.watched = folder
      record.watcher = watch(folder, { recursive: true }, (_event, file) => {
        const name = String(file ?? '')
        // npm writes node_modules/.package-lock.json last, after an install or update: panels
        // rebuild on that rather than on each of the thousands of package files.
        const packages = /(^|[\\/])node_modules[\\/]\.package-lock\.json$/.test(name)
        if (!name || (!packages && /(^|[\\/])(\.deps|__pycache__|\.git|node_modules)([\\/]|$)/.test(name))) return
        if (!packages && !/\.(tsx?|jsx?|css)$/.test(name)) python = true
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => {
          const restart = python
          python = false
          this.log('info', `source changed (${name}); ${restart ? 'restarting' : 'reloading panels'}`, record.manifest?.name ?? record.id)
          if (restart) void this.reload(record.id)
          else if (record.manifest) void reloadPluginPanels(record.id, this.panelPlugin(record))
        }, 300)
      })
      // Its folder was deleted or moved away.
      record.watcher.on('error', () => {
        record.watcher?.close()
        record.watcher = undefined
      })
    } catch (err) {
      this.log('warning', `can't watch ${record.folder}: ${(err as Error).message}`)
    }
  }

  // ------------------------------------------------------------ public API

  async reload(id?: string): Promise<PluginInfo[]> {
    this.open()
    if (id) {
      const record = this.records.get(id)
      if (!record) throw new Error(`Unknown plugin: ${id}`)
      const reopen = appWindowOpen(id)
      await this.stopPlugin(record)
      this.discover()
      const fresh = this.records.get(id)
      if (fresh) {
        fresh.crashes = []
        await this.startPlugin(fresh)
        if (reopen) void this.openApp(id)
      }
    } else {
      await Promise.allSettled([...this.records.values()].map((r) => this.stopPlugin(r)))
      this.discover()
      await this.startAll()
    }
    return this.list
  }

  /**
   * Replaces a plugin's files while it's stopped (an update, a rollback, an improvement),
   * then starts it again. Returns how it came back.
   */
  swap(id: string, replace: () => void | Promise<void>): Promise<PluginInfo | undefined> {
    // One swap per plugin at a time: an update, a rollback and a repair never stop, copy or restart over each other.
    const before = this.swaps.get(id) ?? Promise.resolve()
    const mine = before.catch(() => undefined).then(() => this.swapNow(id, replace))
    const tail = mine.catch(() => undefined)
    this.swaps.set(id, tail)
    void tail.then(() => this.swaps.get(id) === tail && this.swaps.delete(id))
    return mine
  }

  private swaps = new Map<string, Promise<unknown>>()

  private async swapNow(id: string, replace: () => void | Promise<void>): Promise<PluginInfo | undefined> {
    this.open()
    const record = this.records.get(id)
    // An update, repair or change reaches the installed app as it is: its window comes back on the new version.
    const reopen = appWindowOpen(id)
    if (record) await this.stopPlugin(record)
    try {
      await replace()
    } finally {
      this.discover()
      const fresh = this.records.get(id)
      if (fresh) {
        fresh.crashes = []
        await this.startPlugin(fresh)
        if (reopen) void this.openApp(id)
      }
    }
    return this.list.find((p) => p.id === id)
  }

  /** Picks up a plugin folder that appeared after startup (a bundled plugin that finished setting up). */
  async adopt(id: string): Promise<void> {
    this.open()
    this.discover()
    const record = this.records.get(id)
    if (record) await this.startPlugin(record)
  }

  async setEnabled(id: string, enabled: boolean): Promise<PluginInfo[]> {
    settings.set({ pluginsEnabled: { ...settings.get('pluginsEnabled'), [id]: enabled } })
    this.open()
    const record = this.records.get(id)
    if (record) {
      if (enabled) {
        record.crashes = []
        await this.startPlugin(record)
      } else {
        await this.stopPlugin(record)
        record.state = 'disabled'
      }
    }
    this.emitChanged()
    return this.list
  }

  /** Store the permissions the user approved (a subset of what the plugin asks for) and restart it. */
  async setGrants(id: string, grants: PluginPermission[]): Promise<PluginInfo[]> {
    const record = this.records.get(id)
    if (!record?.manifest) throw new Error(`Unknown plugin: ${id}`)
    const allowed = effectiveGrants(record.manifest.permissions, grants)
    // A plugin installed without a review (synced from the user's other computer) gets its packages
    // only now that it's approved.
    if (!record.linked && existsSync(join(record.folder, 'requirements.txt')) && !existsSync(join(record.folder, '.deps'))) await installRequirements(record.folder)
    settings.set({ pluginGrants: { ...settings.get('pluginGrants'), [id]: allowed } })
    await this.restartPlugin(record)
    return this.list
  }

  /** Unloads, deletes the folder (or just the link, for dev plugins) and forgets the grants. */
  async remove(id: string): Promise<PluginInfo[]> {
    const record = this.records.get(id)
    if (record) {
      await this.stopPlugin(record)
      record.watcher?.close()
    }
    // Its app goes with it: shortcuts, icon, keyboard shortcut and tray icon.
    if (pluginApps.remove(id)) this.extras?.sync()
    pluginApps.forgetWindows(id)
    ;(await import('../sync/appOffers')).forgetAppOffers(id)
    if (record?.linked) {
      const links = { ...settings.get('pluginLinks') }
      delete links[id]
      settings.set({ pluginLinks: links })
    } else {
      removePluginFolder(id)
    }
    const enabled = { ...settings.get('pluginsEnabled') }
    const grants = { ...settings.get('pluginGrants') }
    delete enabled[id]
    delete grants[id]
    // Its data folder stays, as it always has, except where a plugin installed before such ids were refused
    // shares its name: that one doesn't get this one's data.
    const sharing = [...this.records.keys()].filter((other) => pluginDataKey(other) === pluginDataKey(id)).sort()
    if (sharing.length > 1 && sharing[0] === id) {
      try {
        moveAside(pluginDataPath(id))
      } catch (err) {
        this.log('warning', `couldn't move the data of uninstalled plugin "${id}" aside: ${(err as Error).message}`)
      }
    }
    // Its module is free again.
    const modules = Object.fromEntries(Object.entries(settings.get('pluginModules')).filter(([, owner]) => owner !== id))
    settings.set({ pluginsEnabled: enabled, pluginGrants: grants, pluginModules: modules })
    forgetStorePlugin(id)
    this.forget(id)
    this.discover()
    // The others keep running. Only one that needed this plugin stops, and one that clashed with it may start.
    await Promise.allSettled([...this.records.values()].map((r) => (r.problem && r.process?.running ? this.stopPlugin(r) : undefined)))
    await this.startAll()
    return this.list
  }

  async runAction(id: string, action: string): Promise<void> {
    const record = this.records.get(id)
    if (!record?.process?.running) throw new Error(`${record?.manifest?.name ?? id} isn't running`)
    record.action = action
    try {
      await record.process.request('events.custom', { action })
    } finally {
      if (record.action === action) record.action = undefined
    }
  }

  // ------------------------------------------------------------- apps (SDK 1.9)

  private appSpecOf(record: PluginRecord): AppSpec | null {
    if (!record.manifest) return null
    return appSpec({
      id: record.id,
      name: record.manifest.name,
      folder: record.folder,
      app: record.manifest.app,
      windows: windowsOf(record.manifest?.panels, pluginApps.hasSeenWindow(record.id)),
      actions: Object.keys(record.manifest.actions ?? {})
    })
  }

  /** Sets up installed apps' keyboard shortcuts and tray icons (with those app permissions) and their jump lists (their actions). */
  /** "Install it as an app here too?" for a store plugin the account has as an app (sync/appOffers.ts). */
  private async offerSyncedApp(id: string): Promise<void> {
    const { offerSyncedApp } = await import('../sync/appOffers')
    await offerSyncedApp(id, {
      candidate: (pluginId) => {
        const record = this.records.get(pluginId)
        const spec = record?.state === 'running' ? this.appSpecOf(record) : null
        return spec && !pluginApps.get(pluginId) ? spec.name : null
      },
      ask: async (name) => {
        const { response } = await dialog.showMessageBox({
          type: 'question',
          title: 'Llama Run',
          message: `Install ${name} as an app here too?`,
          detail: "It's installed as an app on your other computer. As an app it gets its own Start menu and desktop shortcuts and opens in its own window.",
          buttons: ['Install as app', 'No thanks'],
          defaultId: 0,
          cancelId: 1,
          noLink: true
        })
        return response === 0
      },
      install: async (pluginId) => void (await this.installApp(pluginId)),
      log: (message) => this.log('warning', message)
    })
  }

  startApps(): void {
    this.extras ??= new AppExtras(
      pluginApps,
      realExtrasDeps((message) => this.log('warning', message)),
      (id) => void this.openApp(id),
      (id) => Object.keys(this.records.get(id)?.manifest?.actions ?? {})
    )
    this.extras.sync()
  }

  stopApps(): void {
    this.extras?.stop()
  }

  /**
   * A shortcut is opening this app as Llama Run starts (before plugins load): the first window its plugin opens,
   * even while it loads, is the app's. openApp follows.
   */
  expectApp(id: string): void {
    if (this.records.get(id)?.process?.running) return
    this.appOpening.add(id)
    this.appExpected.add(id)
  }

  /**
   * Opens a plugin's app window (from its shortcut, keyboard shortcut, tray icon or notification). The plugin
   * opens it itself (`app.open`), so it is the plugin's own window. With `action` (a task on its jump list), that
   * action runs instead, starting the plugin first if needed. No model is called.
   */
  openApp(id: string, options: { action?: string } = {}): Promise<void> {
    if (options.action !== undefined) return this.openAppNow(id, options)
    // Two quick launches (a double-click, the shortcut and the tray) open one window.
    const pending = this.appOpens.get(id)
    if (pending) return pending
    const opening = this.openAppNow(id, options).finally(() => this.appOpens.delete(id))
    this.appOpens.set(id, opening)
    return opening
  }

  private async openAppNow(id: string, options: { action?: string }): Promise<void> {
    const installed = pluginApps.get(id)
    await this.start()
    const record = this.records.get(id)
    const expected = this.appExpected.delete(id)
    if (!record?.manifest || !installed || options.action !== undefined) this.appOpening.delete(id)
    if (!record?.manifest) {
      if (installed) {
        // Its plugin was deleted outside Llama Run: the app's shortcuts go too.
        pluginApps.remove(id)
        this.extras?.sync()
        hudHost.toast('Llama Run', { message: `${installed.name} isn't installed any more`, description: 'Its shortcuts were removed.', kind: 'info' })
      }
      return
    }
    const name = installed?.name ?? record.manifest.name
    if (!installed) {
      hudHost.toast('Llama Run', { message: `${name} isn't installed as an app`, description: 'Install it as an app from its window or its plugin page.', kind: 'info' })
      openSettings(`/plugins/${id}`)
      return
    }
    // Started for this: the first window it opens as it starts is the app's (and nothing more is asked of it).
    const fresh = expected || !record.process?.running
    // Its window already opened while it loaded (expectApp): it is shown, nothing more to do below.
    const opened = expected && !this.appOpening.has(id) && !!record.process?.running
    if (fresh && !opened && options.action === undefined) this.appOpening.add(id)
    if (!record.process?.running) await this.startPlugin(record)
    if (!record.process?.running) {
      this.appOpening.delete(id)
      const why = record.state === 'needs-consent' ? 'It needs your approval first.' : record.state === 'disabled' ? 'Its plugin is turned off.' : record.error ?? record.problem ?? 'Its plugin didn’t start.'
      hudHost.toast('Llama Run', { message: `${name} couldn’t open`, description: why, kind: 'error' })
      openSettings(`/plugins/${id}`)
      return
    }
    if (options.action !== undefined) {
      this.appOpening.delete(id)
      const action = options.action
      if (!(action in (record.manifest.actions ?? {}))) {
        hudHost.toast('Llama Run', { message: `${name} has no “${action.slice(0, 80)}” any more`, description: 'Its jump list is updated.', kind: 'info' })
        this.extras?.sync()
        return
      }
      try {
        await this.runAction(id, action)
      } catch (err) {
        hudHost.toast('Llama Run', { message: `${name}: ${action} failed`, description: (err as Error).message.slice(0, 300), kind: 'error' })
      }
      return
    }
    const spec = this.appSpecOf(record)!
    const opener = pluginApps.openerOf(id, spec.action, spec.actions)
    // The user chose what opens it: only a window that came from that choice is its app window.
    const chosen = pluginApps.hasChosenOpener(id)
    // Already open: bring that window forward instead of asking the plugin (which might open a second one).
    if (!fresh && focusAppWindow(id, chosen ? opener : undefined)) return
    // Opened already as it started (its first Llama Run window became the app's)?
    if (fresh && !this.appOpening.has(id)) return
    this.appOpening.add(id)
    try {
      // A remembered window is offered only when it came from the opener now in use: one from another action
      // (still registered in the plugin, even closed) must not win over the user's choice.
      const { action: rememberedBy, ...remembered } = installed.panel ?? {}
      const hint = !chosen || (rememberedBy ?? null) === opener ? remembered : {}
      await record.process.request('app.open', { hint, action: opener }, CLICK_TIMEOUT_MS)
    } catch (err) {
      this.log('warning', `couldn't open its app window: ${(err as Error).message}`, name)
      hudHost.toast('Llama Run', { message: `${name} couldn’t open its window`, description: (err as Error).message.slice(0, 300), kind: 'error' })
    } finally {
      this.appOpening.delete(id)
    }
  }

  /**
   * Installs a plugin as an app: Start menu and desktop shortcuts. App permissions it declares are asked
   * about once, here (unless `granted` says already), in Llama Run's own dialog; with none, nothing is asked.
   */
  async installApp(id: string, options: { granted?: PluginAppPermission[]; hint?: AppPanelHint; opener?: string | null } = {}): Promise<PluginInfo[]> {
    const record = this.records.get(id)
    const spec = record ? this.appSpecOf(record) : null
    if (!record || !spec) throw new Error(`Unknown plugin: ${id}`)
    let granted = options.granted
    if (!granted && spec.permissions.length && !pluginApps.get(id)) {
      const answer = (await showPluginDialog(
        { id, name: spec.name, icon: record.icon },
        {
          kind: 'form',
          title: `Install ${spec.name} as an app?`,
          message: 'It opens from the Start menu and the desktop in its own window, and works offline. It also asks for:',
          fields: spec.permissions.map((p) => ({
            type: 'Checkbox',
            props: { name: p, label: p === 'shortcut' && spec.shortcut ? `Keyboard shortcut (${spec.shortcut})` : APP_PERMISSION_LABELS[p].label, description: APP_PERMISSION_LABELS[p].description, default: true }
          })),
          confirmLabel: 'Install',
          cancelLabel: 'Cancel'
        }
      )) as Record<string, unknown> | null
      if (!answer) return this.list
      granted = spec.permissions.filter((p) => answer[p] !== false)
    }
    pluginApps.install(spec, granted ?? pluginApps.get(id)?.granted ?? [])
    const hint = options.hint?.action && !(options.hint.action in (record.manifest?.actions ?? {})) ? { ...options.hint, action: undefined } : options.hint
    if (hint) pluginApps.setPanel(id, hint)
    if (options.opener !== undefined) pluginApps.setOpener(id, options.opener !== null && options.opener in (record.manifest?.actions ?? {}) ? options.opener : null)
    this.log('info', `installed as an app (${pluginApps.get(id)!.shortcuts.length} shortcuts)`, spec.name)
    this.extras?.sync()
    refreshAppWindows(id)
    this.emitChanged()
    // Installed here however it was asked for: the offer from the other computer is answered.
    const offers = await import('../sync/appOffers')
    if (offers.offerPending(id)) offers.answerOffer(id, true)
    hudHost.toast('Llama Run', { message: `${spec.name} is installed as an app`, description: 'Open it from the Start menu or the desktop.', kind: 'success' })
    return this.list
  }

  /** "Remove app": deletes its shortcuts. The plugin stays. */
  async removeApp(id: string): Promise<PluginInfo[]> {
    if (pluginApps.remove(id)) {
      this.extras?.sync()
      refreshAppWindows(id)
      this.emitChanged()
    }
    return this.list
  }

  /** Which action opens an installed app's window (null: the window it opens as it starts, or its app panel), from the plugin page. */
  async setAppAction(id: string, action: string | null): Promise<PluginInfo[]> {
    const record = this.records.get(id)
    if (!record?.manifest) throw new Error(`Unknown plugin: ${id}`)
    if (action !== null && !(action in (record.manifest.actions ?? {}))) throw new Error(`${record.manifest.name} has no action "${action}"`)
    if (!pluginApps.get(id)) throw new Error(`${record.manifest.name} isn't installed as an app`)
    pluginApps.setOpener(id, action)
    this.emitChanged()
    return this.list
  }

  /** The app permissions the user allows, from the plugin page (no prompt). */
  async setAppPermissions(id: string, granted: PluginAppPermission[]): Promise<PluginInfo[]> {
    const record = this.records.get(id)
    const spec = record ? this.appSpecOf(record) : null
    if (!spec) throw new Error(`Unknown plugin: ${id}`)
    pluginApps.setGranted(id, granted, spec.permissions)
    this.extras?.sync()
    refreshAppWindows(id)
    this.emitChanged()
    return this.list
  }

  /** A notification from an app with the "notifications" app permission: its icon, and a click opens it. */
  notifyAsApp(id: string, title: string, body: string): boolean {
    const installed = pluginApps.get(id)
    if (!installed?.granted.includes('notifications') || !Notification.isSupported()) return false
    const notice = new Notification({ title: title || installed.name, body, icon: installed.icon })
    notice.on('click', () => void this.openApp(id))
    notice.show()
    return true
  }

  manifestOf(id: string): PluginManifest | null {
    return this.records.get(id)?.manifest ?? null
  }

  folderOf(id: string): string | null {
    return this.records.get(id)?.folder ?? null
  }

  settingsView(id: string) {
    const record = this.records.get(id)
    if (!record?.manifest) throw new Error(`Unknown plugin: ${id}`)
    return pluginSettings.view(id, record.manifest.tunables)
  }

  async saveSettings(id: string, values: Record<string, unknown>) {
    const record = this.records.get(id)
    if (!record?.manifest) throw new Error(`Unknown plugin: ${id}`)
    const changed = pluginSettings.save(id, values, record.manifest.tunables)
    if (Object.keys(changed).length && record.process?.running) {
      await record.process.request('settings.changed', { values: changed, number: ++this.settingsChanges }, 30_000).catch((err) => {
        this.log('warning', `settings.changed: ${(err as Error).message}`, record.manifest!.name)
      })
    }
    return pluginSettings.view(id, record.manifest.tunables)
  }

  /** Drops saved values so those declared settings follow their (new) defaults; tells the running plugin. */
  async unsetSettings(id: string, keys: string[]): Promise<void> {
    const record = this.records.get(id)
    if (!record?.manifest || !keys.length) return
    pluginSettings.unset(id, keys)
    const values = pluginSettings.effective(id, record.manifest.tunables)
    const changed = Object.fromEntries(keys.filter((k) => k in values).map((k) => [k, values[k]]))
    if (Object.keys(changed).length && record.process?.running)
      await record.process.request('settings.changed', { values: changed, number: ++this.settingsChanges }, 30_000).catch(() => undefined)
  }

  /** Calls a service another plugin exposes (@llamarun.expose), from the app itself. */
  async callPluginService(module: string, method: string, kwargs: Record<string, unknown>, timeoutMs = 120_000): Promise<unknown> {
    const record = [...this.records.values()].find((r) => r.manifest?.module === module)
    if (!record?.process?.running) throw new Error(`The "${module}" plugin isn't running`)
    if (!record.load?.services.includes(method)) throw new Error(`${record.manifest!.name} doesn't offer "${method}"`)
    return record.process.request('services.call', { method, args: [], kwargs, caller: 'app' }, timeoutMs)
  }

  /** Whether a plugin (by module) is running and offers a service. */
  offersService(module: string, method: string): boolean {
    const record = [...this.records.values()].find((r) => r.manifest?.module === module)
    return !!record?.process?.running && !!record.load?.services.includes(method)
  }

  /** A declared setting's current value (its default when it was never changed). */
  tunableValue(id: string, key: string): number | boolean | undefined {
    const record = this.records.get(id)
    if (!record?.manifest?.tunables[key]) return undefined
    return pluginSettings.effective(id, record.manifest.tunables)[key] as number | boolean
  }

  /** Lets plugins subscribed to app.<topic> know something happened in the app. */
  publishAppEvent(topic: string, data: unknown): void {
    this.broker.publish('app', topic, data)
  }

  // ------------------------------------------------------------- model tools

  /**
   * Tools that running plugins with the "tools" permission offer to models,
   * named as the plugin declared them. A name already in `taken` (an MCP tool,
   * or an earlier plugin's) is skipped, so a plugin can't shadow another tool.
   */
  modelTools(taken: Set<string> = new Set()): McpToolInfo[] {
    const tools: McpToolInfo[] = []
    const names = new Set(taken)
    for (const record of this.toolProviders()) {
      for (const spec of record.load!.tools) {
        if (names.has(spec.name)) {
          this.warnOnce(record, `tool "${spec.name}" is hidden: another tool already has that name`)
          continue
        }
        names.add(spec.name)
        tools.push({ name: spec.name, description: spec.description, server: record.manifest!.name, inputSchema: spec.inputSchema })
      }
    }
    return tools
  }

  /**
   * Runs a tool from `modelTools()` in the plugin that offers it. With `model` (a chat's model called it),
   * the call first asks like an MCP tool (see toolPermissions), and what the tool opens or runs through
   * Llama Run is the model's (see coreActions). Without it (a fix re-running a call), nothing asks and the
   * plugin's own permissions apply.
   */
  async callModelTool(
    name: string,
    args: Record<string, unknown>,
    model?: { chatId?: string; signal?: AbortSignal },
    replay?: { caller?: 'user' | 'model'; allowed?: string[] }
  ): Promise<McpToolResult> {
    const record = this.toolProviders().find((r) => r.load!.tools.some((t) => t.name === name))
    if (!record) throw new Error(`Tool not found: ${name}`)
    // The user already allowed the tool for the call being tried again: only a live call asks.
    if (model) {
      const spec = record.load!.tools.find((t) => t.name === name)!
      try {
        await approveToolCall({ key: pluginToolKey(record.id, name), tool: name, owner: record.manifest!.name, alwaysAsk: spec.alwaysAsk === true }, args, model)
      } catch (err) {
        return { content: [{ type: 'text', text: (err as Error).message }], isError: true }
      }
      // Whoever asked was stopped while the question was open, or right after it: nothing runs for it any more.
      if (model.signal?.aborted) return { content: [{ type: 'text', text: `Stopped before ${name} ran.` }], isError: true }
    }
    // Turned off, updated or stopped while the question was open: not a failure of the tool's.
    const { process } = record
    if (!process?.running) return { content: [{ type: 'text', text: `${record.manifest!.name} stopped before ${name} ran. Try again.` }], isError: true }
    let result: McpToolResult
    // What a call leaves on disk goes with its chat: nothing from one that isn't saved, or that was deleted while
    // the call ran (its delete already cleared what there was).
    const keeps = (): boolean => {
      if (!model?.chatId) return true
      const chat = chatService.get(model.chatId)
      return Boolean(chat && !chat.ephemeral)
    }
    // Who made the call (a call tried again is still theirs), and what the user allowed while it ran.
    const caller = model ? 'model' : replay?.caller
    const allowed: string[] = []
    const call = { caller, allowed, chatId: model?.chatId }
    try {
      const send = (origin?: string): Promise<McpToolResult> =>
        process.request<McpToolResult>('tools.call', { name, arguments: args, ...(origin ? { origin } : {}) }, TOOL_TIMEOUT_MS)
      result = caller
        ? await this.withOrigin(
            record.id,
            model
              ? { caller, ...model, allowed: (key) => void allowed.push(key) }
              : { caller, replay: new Set(replay?.allowed ?? []), allowed: (key) => void allowed.push(key) },
            send
          )
        : await send()
    } catch (err) {
      recordHealth(record.id, record.manifest!.version, 'tool', `${name}: ${(err as Error).message}`, Date.now(), { part: `tool ${name}` })
      if (keeps()) attachArgs(record.id, record.manifest!.version, `tool ${name}`, args, Date.now(), call)
      throw err
    }
    // The plugin reported the failure (app.failure) before it answered: keep the call, to try it again after a fix.
    const content = Array.isArray(result?.content) ? result.content : []
    if (!keeps()) return { content, isError: Boolean(result?.isError) }
    if (result?.isError) attachArgs(record.id, record.manifest!.version, `tool ${name}`, args, Date.now(), call)
    // A successful call is a sample the plugin's mined tests are made from (with what it reached), kept
    // with its chat so deleting the chat deletes it.
    else
      recordCall(record.id, name, args, content, Array.isArray((result as { _effects?: unknown })._effects) ? ((result as unknown as { _effects: [string, string][] })._effects) : [], Date.now(), model?.chatId)
    return { content, isError: Boolean(result?.isError) }
  }

  private toolProviders(): PluginRecord[] {
    return this.order
      .map((id) => this.records.get(id)!)
      .filter((r) => r.process?.running && r.load?.tools?.length && allows(this.grantsOf(r) ?? [], 'tools'))
  }

  private warned = new Set<string>()
  private warnOnce(record: PluginRecord, message: string): void {
    const key = `${record.id}:${message}`
    if (this.warned.has(key)) return
    this.warned.add(key)
    this.log('warning', message, record.manifest?.name)
  }

  /**
   * Installs a plugin another plugin made, after the user agreed, and starts
   * just that plugin: reloading everything would also restart the one asking.
   */
  private async installFor(requester: PluginRecord, grants: PluginPermission[], p: Record<string, unknown>): Promise<unknown> {
    const manifest = requester.manifest!
    const id = String(p.path ?? '').split(/[\\/]/).filter(Boolean).pop() ?? ''
    const existing = this.records.get(id)
    const plan = await confirmPluginInstall(
      { id: requester.id, name: manifest.name, dataDir: pluginDataPath(requester.id), mayReadAnywhere: allows(grants, 'filesystem') },
      p,
      existing?.manifest ? { id, name: existing.manifest.name, version: existing.manifest.version, linked: existing.linked } : undefined
    )
    if (!plan) return null
    const target = this.records.get(plan.inspection.id)
    if (target) await this.stopPlugin(target)
    const installedId = await installPlugin(plan.inspection.source, 'folder', plan.approved)
    this.log('info', `installed plugin ${installedId} for ${manifest.name} with permissions: ${plan.approved.join(', ') || 'none'}`)
    // Plugin Creator may say what the plugin was built from: the first line of its requirements ledger.
    if (typeof p.prompt === 'string' && p.prompt.trim()) void import('./ledger').then((l) => l.recordPrompt(installedId, String(p.prompt)))
    this.discover()
    const record = this.records.get(installedId)
    if (!record) throw new Error('The plugin was installed but could not be found')
    record.crashes = []
    await this.startPlugin(record)
    // Built as "an app for X": installed as one too when the user left that ticked on the install card.
    if (plan.app) {
      try {
        await this.installApp(installedId, { granted: plan.app.granted })
      } catch (err) {
        this.log('warning', `couldn't install it as an app: ${(err as Error).message}`, manifest.name)
      }
    }
    // The test cases it ships (tests/cases.json), run once in a sandboxed copy, so whoever wrote them learns
    // now if the code or a case is wrong: later, every change that goes in by itself has to pass them.
    const tests = record.process?.running && record.manifest ? await import('./declaredCases').then((c) => c.runShippedCases(record.folder, record.manifest!)) : null
    return tests ? { ...this.summary(record), tests } : this.summary(record)
  }

  /** What a plugin with the "install" permission learns about another plugin. */
  private summary(r: PluginRecord): Record<string, unknown> {
    const info = this.info(r)
    return {
      id: info.id,
      name: info.name,
      description: info.description,
      version: info.version,
      module: info.module,
      state: info.state,
      error: info.error ?? null,
      tools: info.tools,
      granted: info.granted
    }
  }

  // ------------------------------------------------------------------- hooks

  private builtins: BuiltinHooks[] = []

  /** Adds hooks built into Llama Run (see BuiltinHooks). */
  addBuiltinHooks(hooks: BuiltinHooks): void {
    if (!this.builtins.includes(hooks)) this.builtins.push(hooks)
  }

  private hookTargets(hook: HookName): PluginRecord[] {
    return this.order
      .map((id) => this.records.get(id)!)
      .filter((r) => r.process?.running && r.load?.hooks.includes(hook) && allows(this.grantsOf(r) ?? [], 'hooks'))
  }

  private async hookFailed(record: PluginRecord, hook: string, err: unknown): Promise<void> {
    const message = (err as Error).message
    this.log('error', `${hook}: ${message}`, record.manifest?.name)
    if (record.manifest) recordHealth(record.id, record.manifest.version, 'hook', `${hook}: ${message}`)
    if (/timed out/.test(message) && record.process) {
      // A plugin that doesn't even answer ping is stuck: restart it.
      try {
        await record.process.request('ping', {}, 5000)
      } catch {
        this.log('error', 'not responding; restarting', record.manifest?.name)
        record.process.kill()
      }
    }
  }

  /**
   * Before a reply: with a scope (a message the user sent), the built-in
   * hooks' session start (for a new chat) and prompt hooks, and plugins'
   * on_session_start, which can add context or (prompt hooks) stop it; then
   * each plugin's on_before_text_generation, which can change it or stop it.
   */
  async beforeTextGeneration(inputText: string, model: string, scope?: HookScope & { newChat?: boolean }): Promise<BeforeGenerationResult> {
    const context: string[] = []
    if (scope) {
      if (scope.newChat) context.push(...(await this.sessionStart(scope)))
      for (const b of this.builtins.filter((x) => x.watches('prompt'))) {
        const out = await b.onPrompt(scope, inputText).catch(() => null)
        if (out?.blocked) return { input_text: inputText, model, cancel: true, cancelled_by: b.label, reason: out.reason }
        if (out?.context) context.push(out.context)
      }
    }
    const extra = context.length ? { context: context.join('\n\n') } : {}
    let ctx = { input_text: inputText, model, cancel: false }
    for (const record of this.hookTargets('before_text_generation')) {
      try {
        const out = await record.process!.request<typeof ctx | null>(
          'events.before_text_generation',
          { input_text: ctx.input_text, model: ctx.model },
          HOOK_TIMEOUT_MS
        )
        if (!out) continue
        ctx = { input_text: String(out.input_text), model: String(out.model || ctx.model), cancel: !!out.cancel }
        if (ctx.cancel) return { ...ctx, cancelled_by: record.manifest!.name }
      } catch (err) {
        await this.hookFailed(record, 'before_text_generation', err)
      }
    }
    return { ...ctx, cancelled_by: null, ...extra }
  }

  /** A new chat's first message: what the built-in hooks and plugins' on_session_start add. */
  private async sessionStart(scope: HookScope): Promise<string[]> {
    const out: string[] = []
    for (const b of this.builtins.filter((x) => x.watches('session_start'))) {
      const text = await b.onSessionStart(scope).catch(() => '')
      if (text) out.push(text)
    }
    for (const record of this.hookTargets('session_start')) {
      try {
        const text = await record.process!.request<string | null>('events.session_start', { chat_id: scope.chatId, cwd: scope.cwd }, HOOK_TIMEOUT_MS)
        if (text && String(text).trim()) out.push(String(text).trim())
      } catch (err) {
        await this.hookFailed(record, 'session_start', err)
      }
    }
    return out
  }

  /** Whether anything watches replies ending, so a chat skips the call when nothing does. */
  hasStopHooks(): boolean {
    return this.builtins.some((b) => b.watches('stop')) || this.hookTargets('stop').length > 0
  }

  /**
   * After a reply the user's message started: the built-in Stop hooks, then
   * each plugin's on_stop. The first that answers with text sends it back as
   * the next message, so the model keeps going. `again`: this reply already
   * continued because of one.
   */
  async replyStopped(scope: HookScope, reply: string, again: boolean): Promise<{ text: string; by: string } | null> {
    for (const b of this.builtins.filter((x) => x.watches('stop'))) {
      const text = await b.onStop(scope, again).catch(() => null)
      if (text !== null) return { text: text || 'Keep going.', by: b.label }
    }
    for (const record of this.hookTargets('stop')) {
      try {
        const text = await record.process!.request<string | null>('events.stop', { chat_id: scope.chatId, cwd: scope.cwd, response_text: reply, again }, HOOK_TIMEOUT_MS)
        if (text && String(text).trim()) return { text: String(text).trim(), by: `the ${record.manifest!.name} plugin` }
      } catch (err) {
        await this.hookFailed(record, 'stop', err)
      }
    }
    return null
  }

  async afterTextGeneration(inputText: string, responseText: string, model: string): Promise<AfterGenerationResult> {
    let result = { input_text: inputText, response_text: responseText, model }
    for (const record of this.hookTargets('after_text_generation')) {
      try {
        const out = await record.process!.request<typeof result | null>('events.after_text_generation', result, HOOK_TIMEOUT_MS)
        if (out) result = { input_text: String(out.input_text), response_text: String(out.response_text), model: String(out.model) }
      } catch (err) {
        await this.hookFailed(record, 'after_text_generation', err)
      }
    }
    return result
  }

  /** Plugins watching tool calls (SDK 1.5), so a chat skips the round trip when none are. */
  hasToolHooks(): boolean {
    return this.builtins.some((b) => b.watches('tool')) || this.hookTargets('before_tool_call').length > 0 || this.hookTargets('after_tool_call').length > 0
  }

  /** The built-in hooks, then each plugin's on_before_tool_call in turn; the first that blocks stops the call. `by` names who. */
  async beforeToolCall(tool: string, args: Record<string, unknown>, scope: HookScope): Promise<{ blocked: boolean; reason: string; by?: string }> {
    for (const b of this.builtins.filter((x) => x.watches('tool'))) {
      const out = await b.onBeforeToolCall(scope, tool, args).catch(() => null)
      if (out?.blocked) return { blocked: true, reason: out.reason || 'blocked', by: b.label }
    }
    for (const record of this.hookTargets('before_tool_call')) {
      try {
        const out = await record.process!.request<{ block?: boolean; reason?: string } | null>('events.before_tool_call', { tool, arguments: args, chat_id: scope.chatId }, HOOK_TIMEOUT_MS)
        if (out?.block) return { blocked: true, reason: String(out.reason || 'blocked'), by: `the ${record.manifest!.name} plugin` }
      } catch (err) {
        await this.hookFailed(record, 'before_tool_call', err)
      }
    }
    return { blocked: false, reason: '' }
  }

  /** What plugins' on_after_tool_call add to a result (a lint error, say), one note per plugin that said something. */
  async afterToolCall(tool: string, args: Record<string, unknown>, result: string, isError: boolean, scope: HookScope): Promise<string[]> {
    const notes: string[] = []
    for (const b of this.builtins.filter((x) => x.watches('tool'))) {
      const out = await b.onAfterToolCall(scope, tool, args, result, isError).catch(() => '')
      if (out.trim()) notes.push(out.trim())
    }
    for (const record of this.hookTargets('after_tool_call')) {
      try {
        const out = await record.process!.request<string | null>('events.after_tool_call', { tool, arguments: args, result, is_error: isError, chat_id: scope.chatId }, HOOK_TIMEOUT_MS)
        if (out && String(out).trim()) notes.push(`${record.manifest!.name}: ${String(out).trim()}`)
      } catch (err) {
        await this.hookFailed(record, 'after_tool_call', err)
      }
    }
    return notes
  }

  // --------------------------------------------------------------- host API

  private peers(): BrokerPeer[] {
    return [...this.records.values()]
      .filter((r) => r.manifest)
      .map((r) => this.peerOf(r))
  }

  private peerOf(r: PluginRecord): BrokerPeer {
    return {
      id: r.id,
      module: r.manifest!.module,
      name: r.manifest!.name,
      dependencies: r.manifest!.dependencies,
      sharedWriters: r.manifest!.sharedWriters,
      process: r.process,
      services: r.load?.services ?? [],
      subscriptions: r.process?.info?.subscriptions ?? r.load?.subscriptions ?? []
    }
  }

  private panelPlugin(record: PluginRecord) {
    return { id: record.id, name: record.manifest!.name, folder: record.folder, panels: record.manifest!.panels }
  }

  /** Methods one plugin can call, bound to it and checked against its grants. */
  private hostApi(record: PluginRecord, grants: PluginPermission[]): Record<string, (p: Record<string, unknown>) => unknown> {
    const manifest = record.manifest!
    const need = (permission: PluginPermission): void => {
      if (!allows(grants, permission)) {
        throw new PermissionDenied(`${manifest.name} doesn't have the "${permission}" permission. Add it to "permissions" in plugin.json.`)
      }
    }
    const needAny = (...permissions: PluginPermission[]): void => {
      if (!permissions.some((p) => allows(grants, p))) need(permissions[0])
    }
    const dataDir = pluginDataPath(record.id)
    const plugin = { id: record.id, name: manifest.name, icon: record.icon }
    return {
      'app.get_version': () => app.getVersion(),
      'app.notify': (p) => {
        if (this.notifyAsApp(record.id, String(p.title), String(p.message))) return null
        if (Notification.isSupported()) {
          new Notification({ title: String(p.title), body: String(p.message), icon: iconPath() }).show()
        }
        return null
      },
      // Opening and running things is Llama Run's (coreActions): who started the call decides, not the plugin.
      // The plugin's own calls keep its permissions here: open_path goes through openTarget (without "network",
      // documents whose apps could reach the internet show in LlamaRun's offline viewer), and links need "network".
      ...Object.fromEntries(
        CORE_METHODS.map((method) => [
          method,
          async (p: Record<string, unknown>) => {
            const origin = this.origins.get(String(p.origin ?? ''))
            const mine = origin?.plugin === record.id ? origin : undefined
            const caller = mine?.caller ?? 'plugin'
            const network = allows(grants, 'network')
            // A link carries whatever is in it off the machine: to the browser, or to a webmail site that handles
            // mailto. That's network access, for the plugin's own calls and for the model's through its tools.
            if (method === 'app.open_url' && caller !== 'user' && (caller === 'plugin' || !network)) {
              const url = String(p.url ?? '')
              if (!/^(https?:|mailto:)/i.test(url)) throw new Error('only http(s) and mailto links can be opened')
              if (!network) throw new PermissionDenied(`${manifest.name} needs the "network" permission to open links`)
              void shell.openExternal(url)
              return null
            }
            if (method === 'app.open_path' && caller === 'plugin') {
              const target = openTarget(String(p.path ?? ''), dataDir, grants)
              if ('denied' in target) throw new PermissionDenied(`${manifest.name} ${target.denied}`)
              if ('viewer' in target) {
                showFile(plugin, target.viewer)
                return null
              }
              const error = await shell.openPath(target.app)
              if (error) throw new Error(error)
              return null
            }
            // For the model, without "network": a document whose app could reach the internet shows in the offline
            // viewer, as for the plugin's own call; the user can open it in its app from there.
            if (method === 'app.open_path' && caller === 'model' && !network) {
              const shown = offlineViewerPath(String(p.path ?? ''))
              if (shown) {
                showFile(plugin, shown)
                return null
              }
            }
            try {
              return await performAction(actionFromParams(method, p), {
                caller,
                chatId: mine?.chatId,
                signal: mine?.signal,
                allowed: mine?.replay,
                unattended: !!mine?.replay,
                onAllowed: mine?.allowed,
                grants,
                dataDir,
                who: manifest.name
              })
            } catch (err) {
              const message = (err as Error).message
              throw /permission/.test(message) ? new PermissionDenied(message) : err
            }
          }
        ])
      ),
      'app.list_apps': async (p) => (await listStartApps(p.refresh === true)).map((a) => ({ name: a.name, app_id: a.appId })),
      // LlamaRun's offline viewer: no permission needed, as nothing leaves the computer.
      'app.show_file': (p) => {
        const target = openablePath(String(p.path ?? ''), dataDir, allows(grants, 'filesystem'), true)
        if (typeof target !== 'string') throw new PermissionDenied(`${manifest.name} ${target.denied}`)
        if (statSync(target).isDirectory()) throw new Error('show_file shows a file: open a folder with open_path')
        showFile(plugin, target)
        return null
      },
      'llm.get_selected_model': () => (need('llm'), settings.get('selectedModel')),
      'llm.get_available_models': () => (need('llm'), availableModelIds()),
      // Headless and event-free: calling this from a hook never re-enters plugin hooks.
      'llm.generate': async (p) => {
        need('llm')
        const model = String(p.model || settings.get('selectedModel'))
        const info = await modelInfo(model)
        const stream = String(p.stream ?? '')
        let seq = 0
        return generate(String(p.prompt ?? ''), {
          model,
          // Counted against the account as this plugin's, in /usage.
          source: `plugin:${record.id}`.slice(0, 80),
          system: p.system ? String(p.system) : undefined,
          // The model's own window, as chats get: never Ollama's small default (which drops the start of a long
          // prompt), and the same num_ctx as chats, so Ollama doesn't reload the model between them.
          contextTokens: contextWindowFor(model, info, settings.all).tokens,
          thinking: requestedThinking(info, p.think, settings.get('modelContext')?.[model]?.thinking),
          onToken: stream ? (text) => record.process?.notify('chats.stream', { stream, seq: seq++, type: 'token', text }) : undefined
        })
      },
      // A chat turn, exactly as if the user typed it: history, MCP tools (with the "mcp"
      // permission), plugin hooks and the tool-call limit. It appears in the chat window.
      'chats.send': (p) => {
        need('chats')
        const { chatId, done } = chatService.ask(p.chat_id ? String(p.chat_id) : null, String(p.text ?? ''), {
          model: p.model ? String(p.model) : undefined,
          via: { plugin: manifest.name, ...(p.voice === true ? { voice: true } : {}) },
          turn: {
            system: p.instructions ? String(p.instructions) : undefined,
            tools: p.tools !== false && allows(grants, 'mcp')
          },
          ephemeral: p.save === false
        })
        return this.followTurn(record, chatId, String(p.stream ?? ''), done)
      },
      'chats.cancel': (p) => (need('chats'), chatService.cancel(String(p.chat_id ?? '')), null),
      'chats.compact': async (p) => {
        need('chats')
        await chatService.compact(String(p.chat_id ?? ''), p.instructions ? String(p.instructions) : undefined)
        return null
      },
      // A message the plugin wrote itself (markdown, ```html previews, images), shown without asking a model.
      'chats.post': (p) => {
        needAny('commands', 'chats')
        const text = String(p.text ?? '')
        const images = postedImages(p.images)
        if (!text.trim() && !images.length) throw new Error('Nothing to post')
        // Without "network" its message is shown without reaching the internet (no remote images, a preview page that can't connect).
        const posted = chatService.post(p.chat_id ? String(p.chat_id) : null, text, manifest.name, images, !allows(grants, 'network'))
        if (p.open === true) openChatWindow(posted.chatId)
        return { chat_id: posted.chatId, message_id: posted.messageId }
      },
      'commands.register': (p) => {
        need('commands')
        const name = String(p.name ?? '').replace(/^\//, '').toLowerCase()
        if (!COMMAND_NAME.test(name)) throw new Error(`"${name}" is not a valid command name. Use letters, digits, - and _.`)
        if (BUILTIN_COMMANDS.some((c) => c.name === name)) throw new Error(`/${name} is built into Llama Run`)
        for (const other of this.records.values()) {
          if (other !== record && other.commands?.has(name)) throw new Error(`/${name} is already used by ${other.manifest?.name}`)
        }
        record.commands ??= new Map()
        record.commands.set(name, [String(p.description ?? '').slice(0, 200), String(p.args ?? '').slice(0, 60)])
        this.emit('commands', this.commands())
        return null
      },
      'commands.unregister': (p) => {
        if (record.commands?.delete(String(p.name ?? '').replace(/^\//, '').toLowerCase())) this.emit('commands', this.commands())
        return null
      },
      'context.set': (p) => {
        need('context')
        const text = String(p.text ?? '').trim()
        if (text.length > MAX_CONTEXT_CHARS) throw new Error(`Keep context under ${MAX_CONTEXT_CHARS} characters`)
        record.context ??= new Map()
        if (text) record.context.set(String(p.key ?? 'default'), text)
        else record.context.delete(String(p.key ?? 'default'))
        return null
      },
      'context.clear': (p) => {
        if (p.key === undefined || p.key === null) record.context?.clear()
        else record.context?.delete(String(p.key))
        return null
      },
      'usage.list': (p) => (need('usage'), usageStore.days(Math.max(1, Math.min(90, Number(p.since_days) || 30)))),
      // Memory turned off in Settings holds for plugins too: nothing saved is handed out and nothing new is
      // kept (deleting still works).
      'memory.list': () => (need('memory'), memoryOn() ? memoryStore.list() : []),
      'memory.add': (p) => (need('memory'), memoryOnOrThrow(), memoryStore.add(String(p.text ?? ''), manifest.name)),
      'memory.update': (p) => (need('memory'), memoryOnOrThrow(), memoryStore.update(String(p.id ?? ''), String(p.text ?? ''), manifest.name)),
      'memory.delete': (p) => (need('memory'), memoryStore.remove(String(p.id ?? ''))),
      'skills.list': () => (need('skills'), skillStore.list().map(withoutFolder)),
      'skills.install': async (p) => {
        need('skills')
        const source = String(p.source ?? p.url ?? '')
        const ok = await showPluginDialog(plugin, {
          kind: 'confirm',
          title: 'Install skills?',
          message: `${manifest.name} wants to install skills from ${source}. Skills can run Python scripts on your computer when your models use them (you are asked first).`,
          confirmLabel: 'Install'
        })
        if (ok !== true) throw new Error('The user declined')
        return (await installSkills(source)).map(withoutFolder)
      },
      'appearance.set_css': (p) => {
        need('appearance')
        const css = String(p.css ?? '')
        if (css.length > MAX_CSS_CHARS) throw new Error('That stylesheet is too large')
        record.css = css.trim() || undefined
        this.emit('css', this.css())
        return null
      },
      'chats.list': () => (need('chats'), chatService.list()),
      'chats.get': (p) => (need('chats'), chatService.get(String(p.chat_id ?? ''))),
      'chats.open': (p) => {
        need('chats')
        const chat = chatService.get(String(p.chat_id ?? ''))
        if (!chat || chat.ephemeral) throw new Error('That chat is not saved, so it cannot be opened')
        openChatWindow(chat.id)
        return null
      },
      'app.shortcut.register': (p) => {
        const id = String(p.id ?? '')
        const accelerator = String(p.accelerator ?? '').trim()
        record.shortcuts ??= new Map()
        const previous = record.shortcuts.get(id)
        if (previous) globalShortcut.unregister(previous)
        record.shortcuts.delete(id)
        let taken: boolean
        let ok = false
        try {
          taken = globalShortcut.isRegistered(accelerator)
          if (!taken) ok = globalShortcut.register(accelerator, () => record.process?.notify('app.shortcut', { id }))
        } catch {
          throw new Error(`"${accelerator}" is not a valid shortcut. Use a form like "Ctrl+Alt+E".`)
        }
        if (taken) throw new Error(`${accelerator} is already used by Llama Run or another plugin`)
        if (!ok) throw new Error(`${accelerator} is already used by another app`)
        record.shortcuts.set(id, accelerator)
        return null
      },
      'app.shortcut.unregister': (p) => {
        const accelerator = record.shortcuts?.get(String(p.id ?? ''))
        if (accelerator) globalShortcut.unregister(accelerator)
        record.shortcuts?.delete(String(p.id ?? ''))
        return null
      },
      'mcp.list_tools': () => (need('mcp'), mcp.tools()),
      'mcp.call_tool': (p) => {
        need('mcp')
        return mcp.callTool(String(p.name), (p.arguments as Record<string, unknown>) ?? {})
      },
      // Browsing and installing: the app asks the user before anything is added.
      'mcp.directory.search': (p) => (needAny('install', 'mcp'), searchDirectory(p)),
      'mcp.directory.get': (p) => (needAny('install', 'mcp'), directoryServer(p)),
      'mcp.list_servers': () => (needAny('install', 'mcp'), listServers()),
      'mcp.add_server': (p) => (need('install'), requestMcpServer({ id: record.id, name: manifest.name }, p)),
      'plugins.installed': () => (need('install'), this.order.map((id) => this.summary(this.records.get(id)!))),
      'plugins.install': (p) => (need('install'), this.installFor(record, grants, p)),
      'plugins.marketplace.search': (p) => (need('install'), searchMarketplace(String(p.query ?? ''))),
      'services.call': (p) => this.broker.callService(this.peerOf(record), p),
      'services.list': () => this.broker.listServices(this.peerOf(record)),
      'shared.get': (p) => this.broker.sharedRequest(this.peerOf(record), 'shared.get', p),
      'shared.set': (p) => this.broker.sharedRequest(this.peerOf(record), 'shared.set', p),
      'shared.delete': (p) => this.broker.sharedRequest(this.peerOf(record), 'shared.delete', p),
      'shared.keys': (p) => this.broker.sharedRequest(this.peerOf(record), 'shared.keys', p),
      'shared.watch': (p) => this.broker.sharedRequest(this.peerOf(record), 'shared.watch', p),
      'renderers.register': (p) => {
        need('renderers')
        this.surfaceRegistry.addRenderer(record.id, p, (id) => this.pluginName(id))
        this.surfacesChanged()
        return null
      },
      'renderers.unregister': (p) => this.unregistered(this.surfaceRegistry.removeRenderer(record.id, p.language)),
      'buttons.register': (p) => {
        need('buttons')
        this.surfaceRegistry.addButton(record.id, p)
        this.surfacesChanged()
        return null
      },
      'buttons.unregister': (p) => this.unregistered(this.surfaceRegistry.removeButton(record.id, p.id)),
      'toolcards.register': (p) => {
        need('tools')
        this.surfaceRegistry.addToolCard(record.id, p.tool)
        this.surfacesChanged()
        return null
      },
      'toolcards.unregister': (p) => this.unregistered(this.surfaceRegistry.removeToolCard(record.id, p.tool)),
      'statusbar.set': (p) => {
        need('statusbar')
        this.surfaceRegistry.setStatusItem(record.id, p)
        this.surfacesChanged()
        return null
      },
      'statusbar.remove': (p) => this.unregistered(this.surfaceRegistry.removeStatusItem(record.id, p.id)),
      'attachments.register': (p) => {
        need('attachments')
        this.surfaceRegistry.addAttachSource(record.id, p)
        this.surfacesChanged()
        return null
      },
      'attachments.unregister': (p) => this.unregistered(this.surfaceRegistry.removeAttachSource(record.id, p.id)),
      // SDK 1.10: results in the overlay. Nothing to redraw: the overlay asks as the user types.
      'search.register': (p) => {
        need('search')
        this.surfaceRegistry.addSearchProvider(record.id, p)
        return null
      },
      'search.unregister': (p) => (this.surfaceRegistry.removeSearchProvider(record.id, p.id), null),
      'pages.register': (p) => {
        need('pages')
        const id = this.surfaceRegistry.addPage(record.id, p)
        this.surfacesChanged()
        const tree = this.surfaceRegistry.pageTree(record.id, id)
        if (tree) this.emit('pageTree', { plugin: record.id, id, tree })
        return null
      },
      'pages.unregister': (p) => this.unregistered(this.surfaceRegistry.removePage(record.id, p.id)),
      'ui.dialog': (p) => showPluginDialog(plugin, p),
      'settings.register': (p) => {
        const values = pluginSettings.register(record.id, (p.schema as UiNode[]) ?? [])
        this.emitChanged()
        return values
      },
      // SDK 1.8: declared settings' values at load.
      'settings.values': () => pluginSettings.effective(record.id, manifest.tunables),
      'settings.set': (p) => {
        pluginSettings.setFromPlugin(record.id, (p.values as Record<string, unknown>) ?? {})
        return null
      }
    }
  }

  private unregistered(removed: boolean): null {
    if (removed) this.surfacesChanged()
    return null
  }

  private onNotification(record: PluginRecord, method: string, params: Record<string, unknown>): void {
    const name = record.manifest?.name ?? record.id
    const viewId = String(params.id ?? '')
    switch (method) {
      case 'app.log': {
        const level = String(params.level)
        const message = String(params.message)
        this.log(level, message, name)
        // Errors a plugin logs, and warnings that carry a traceback, are failures too.
        if (record.manifest && (level === 'error' || (level === 'warning' && message.includes('Traceback (most recent call last)'))))
          recordHealth(record.id, record.manifest.version, 'error', message, Date.now(), { signature: signatureFromText(message, record.folder) })
        return
      }
      case 'app.failure': {
        // Something the plugin ran threw: plugin_host.py sends what failed and its signature.
        const message = String(params.message ?? '')
        const part = String(params.part ?? '').replace(/[^A-Za-z0-9_ ]+/g, '_').slice(0, 80)
        this.log('error', message, name)
        if (!record.manifest) return
        const kind = part.startsWith('tool ') ? 'tool' : /^on_|^hook /.test(part) ? 'hook' : part === 'import' || part === '__init__' ? 'load' : 'error'
        const sig = params.signature as { type?: unknown; frames?: unknown; message?: unknown; package?: unknown } | undefined
        const signature =
          sig && typeof sig.type === 'string' && Array.isArray(sig.frames)
            ? {
                type: reduceMessage(sig.type),
                message: reduceExceptionMessage(String(sig.message ?? '')),
                ...(typeof sig.package === 'string' && sig.package ? { package: reduceMessage(sig.package) } : {}),
                frames: (sig.frames as { file?: unknown; line?: unknown; function?: unknown }[]).slice(-8).map((f) => ({
                  file: String(f.file ?? '').replace(/[^A-Za-z0-9_./-]/g, '_'),
                  line: Number(f.line) || 0,
                  function: reduceMessage(String(f.function ?? ''))
                }))
              }
            : signatureFromText(message, record.folder)
        recordHealth(record.id, record.manifest.version, kind, message, Date.now(), { part, signature })
        return
      }
      case 'sandbox.reach': {
        // Where the plugin went (kept whether or not it had the permission): its baseline.
        const kind = String(params.kind ?? '') as ReachEntry['kind']
        const target = String(params.target ?? '').slice(0, 500)
        if (kind && target) recordReach(record.id, { kind, target })
        return
      }
      case 'sandbox.reachBlocked': {
        // An armed version reached somewhere new: the old version comes back and the user is asked.
        const reason = String(params.reason ?? '')
        this.log('warning', `stopped: it tried to ${reason}`, name)
        const kind = String(params.kind ?? '') as ReachEntry['kind']
        const target = String(params.target ?? '').slice(0, 500)
        if (record.manifest && kind) void import('./selfRepair').then((r) => r.reachBlocked(record.id, record.manifest!.version, { kind, target }))
        return
      }
      case 'sandbox.blocked': {
        const permission = String(params.permission) as PluginPermission
        this.log('warning', `sandbox blocked ${params.detail} (needs "${permission}")`, name)
        if (!record.blocked.has(permission)) {
          record.blocked.add(permission)
          this.emitChanged()
        }
        return
      }
      case 'events.publish':
        this.broker.publish(this.peerOf(record), String(params.topic ?? ''), params.data ?? null)
        return
      case 'events.subscriptions':
        this.emitChanged()
        return
      case 'ui.hud':
        hudHost.hud(record.id, name, params)
        return
      case 'ui.toast':
        hudHost.toast(name, params)
        return
      case 'ui.badge':
        // A count on its app's taskbar button: only for an installed app the user let notify.
        if (pluginApps.allows(record.id, 'notifications')) setAppBadge(record.id, Number(params.count) || 0)
        else this.log('info', 'ui.badge needs it installed as an app with the "notifications" app permission', name)
        return
      case 'ui.panel.open': {
        // The app's window: the plugin marked it, it is the first one opened for app.open, or it opened as the app before.
        const opening = this.appOpening.delete(record.id)
        // It opens Llama Run windows: it can be installed as an app from now on.
        if (pluginApps.sawWindow(record.id)) this.emitChanged()
        const asApp = opening || pluginApps.isAppPanel(record.id, params)
        const spec = asApp ? this.appSpecOf(record) : null
        void openPanel(this.panelPlugin(record), params, {
          app: asApp,
          ...(spec ? { appSize: { width: spec.width, height: spec.height } } : {}),
          ...(record.action ? { openedBy: record.action } : opening && spec && pluginApps.openerOf(record.id, spec.action, spec.actions) ? { openedBy: pluginApps.openerOf(record.id, spec.action, spec.actions)! } : {})
        }).catch((err) => this.log('error', `panel: ${(err as Error).message}`, name))
        return
      }
      case 'ui.panel.top':
        try {
          setPanelOnTop(record.id, viewId, params.on === true)
        } catch (err) {
          this.log('warning', (err as Error).message, name)
        }
        return
      case 'ui.panel.close':
        closePanel(record.id, viewId)
        return
      case 'ui.panel.title':
        setPanelTitle(record.id, viewId, String(params.title ?? ''))
        return
      case 'ui.render':
        if (this.surfaceRegistry.renderPage(record.id, viewId, params.tree as UiNode)) {
          this.emit('pageTree', { plugin: record.id, id: viewId, tree: params.tree as UiNode })
        } else {
          renderPanel(record.id, viewId, params.tree as UiNode)
        }
        return
      case 'ui.state':
        setPanelState(record.id, viewId, (params.state as Record<string, unknown>) ?? {})
        return
      default:
        this.log('warning', `unknown notification ${method}`, name)
    }
  }

  /** A UI event from a panel page, forwarded to the plugin that owns it. */
  sendUiEvent(pluginId: string, viewId: string, event: string, payload: unknown, handler?: string): Promise<unknown> {
    const record = this.records.get(pluginId)
    if (!record?.process?.running) return Promise.reject(new Error('The plugin is not running'))
    return record.process.request('ui.event', { id: viewId, event, payload, handler }, 5 * 60_000)
  }

  // --------------------------------------------------------------- internals

  private info(r: PluginRecord): PluginInfo {
    const m = r.manifest
    const failures = m ? recentFailures(r.id, m.version) : 0
    const grants = settings.get('pluginGrants')[r.id]
    const app = m ? pluginApps.info(this.appSpecOf(r)!) : undefined
    return {
      id: r.id,
      name: m?.name ?? r.id,
      description: m?.description ?? '',
      version: m?.version ?? '',
      author: m?.author ?? '',
      sdkVersion: m?.sdkVersion ?? '',
      module: m?.module ?? '',
      actions: Object.keys(m?.actions ?? {}).sort(),
      enabled: this.enabled(r),
      loaded: !!r.load?.loaded && !!r.process?.running,
      state: r.problem ? 'error' : r.state,
      error: r.problem ?? r.error,
      folder: r.folder,
      icon: r.icon,
      permissions: m?.permissions ?? [],
      granted: m && grants ? effectiveGrants(m.permissions, grants) : [],
      legacy: m?.legacy ?? false,
      dependencies: m?.dependencies ?? {},
      services: r.load?.services ?? [],
      tools: (r.load?.tools ?? []).map((t) => t.name),
      subscriptions: r.process?.info?.subscriptions ?? r.load?.subscriptions ?? [],
      hooks: r.load?.hooks ?? [],
      panels: Object.keys(m?.panels ?? {}),
      hasSettings: pluginSettings.has(r.id, r.manifest?.tunables),
      linked: r.linked,
      blocked: [...r.blocked],
      ...(failures ? { failures } : {}),
      ...(m && isEvolved(r.id, m.version) ? { evolved: true } : {}),
      ...(app ? { app } : {})
    }
  }

  /** The skills/ folders of turned-on plugins: their skills join the user's, like a Claude Code plugin's. */
  skillFolders(): { dir: string; plugin: string }[] {
    return this.order
      .map((id) => this.records.get(id)!)
      .filter((r) => r.manifest && !r.problem && this.enabled(r) && existsSync(join(r.folder, 'skills')))
      .map((r) => ({ dir: join(r.folder, 'skills'), plugin: r.manifest!.name }))
  }

  private skillKey = ''

  private emitChanged(): void {
    if (this.changedTimer) return
    this.changedTimer = setTimeout(() => {
      this.changedTimer = null
      this.emit('changed', this.list)
      // A plugin with skills was turned on or off: the skill list changes with it.
      const key = this.skillFolders().map((f) => f.dir).join('|')
      if (key !== this.skillKey) {
        this.skillKey = key
        skillStore.changed()
      }
    }, 50)
  }

  private setStatus(patch: Partial<PluginRuntimeStatus>): void {
    this.runtime = { ...this.runtime, ...patch }
    this.emit('status', this.runtime)
  }

  log(level: string, message: string, plugin = 'host'): void {
    const line = `${new Date().toISOString()} [${level.toUpperCase()}] [${plugin}] ${message}`
    if (level === 'error' || level === 'warning') console.warn(line)
    else console.log(line)
    if (!this.logLines) setTimeout(() => this.flushLog(), 100)
    this.logLines += `${line}\n`
  }

  private logLines = ''

  /** Writes what was logged since the last time in one go: a plugin that prints a lot doesn't open the file for each line. */
  private flushLog(): void {
    const lines = this.logLines
    this.logLines = ''
    if (!lines) return
    try {
      mkdirSync(logsDir(), { recursive: true })
      appendFileSync(join(logsDir(), 'plugins.log'), lines)
    } catch {
      // ignore logging failures
    }
  }
}

export const pluginHost = new PluginHost()
skillStore.setPluginRoots(() => pluginHost.skillFolders())
