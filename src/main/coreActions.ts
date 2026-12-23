import { spawn as nodeSpawn, type SpawnOptions } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, extname, join, relative, resolve, sep } from 'node:path'
import { dialog, shell, BrowserWindow } from 'electron'
import type { ApprovalRequest, PluginPermission } from '@shared/types'
import type { Approval } from './assistant/approval'
import { desktopCall, type DesktopMethod } from './desktop'
import { terminalHasKeyboard } from './terminal'

/**
 * Opening and running things on the user's PC belongs to Llama Run, not to plugins: files and folders,
 * web addresses, installed apps, commands in a terminal window, lock, sleep, sign out, restart, shut down
 * and Settings pages. Plugins reach them through the SDK (llamarun.app), the model through the built-in
 * open_file and open_url tools and through plugin tools. Who asked decides what happens:
 *
 * - the user, picking a result in the overlay or typing a /command: it runs (restart, shut down and sign
 *   out still confirm);
 * - the model, through a tool: what can't run code (folders, documents, media, Start-menu apps without
 *   arguments) opens within the tool's permission; programs, scripts, macro-enabled Office files, other
 *   shortcuts, unknown types, other URL schemes and network paths ask on every call; terminal commands go
 *   through the same approval as run_command; lock runs and the other power actions ask;
 * - the plugin on its own (background work): what its permissions allowed before.
 *
 * The Windows calls plugins once made with native code go the same way: the user's pick runs; the model may list
 * windows and draw icons, and is asked every time before it reads or changes the clipboard, pastes, switches
 * windows or empties the Recycle Bin; a plugin on its own needs "clipboard", "windows" or "filesystem".
 *
 * The caller is never what the plugin says: the plugin host tags each call into a plugin and only accepts
 * that tag back while the call runs (see PluginHost's origins).
 */

export type Caller = 'user' | 'model' | 'plugin'

export type PowerAction = 'lock' | 'sleep' | 'hibernate' | 'signout' | 'restart' | 'shutdown'
export const POWER_ACTIONS: Record<PowerAction, string> = {
  lock: 'Lock',
  sleep: 'Sleep',
  hibernate: 'Hibernate',
  signout: 'Sign out',
  restart: 'Restart',
  shutdown: 'Shut down'
}
/** End the session: unsaved work may be lost, so even the user's own pick confirms. */
const ENDS_SESSION = new Set<PowerAction>(['signout', 'restart', 'shutdown'])

export type CoreAction =
  | { kind: 'open_path'; path: string }
  | { kind: 'open_url'; url: string }
  | { kind: 'launch_app'; appId: string; args?: string }
  | { kind: 'terminal'; command: string; shell?: 'powershell' | 'cmd' }
  | { kind: 'power'; action: PowerAction }
  | { kind: 'settings'; page: string }
  // Windows calls plugins once made with native code (desktop.ts does them).
  | { kind: 'list_windows' }
  | { kind: 'focus_window'; hwnd: number; title?: string }
  | { kind: 'clipboard_sequence' }
  | { kind: 'clipboard_read' }
  | { kind: 'clipboard_write'; text: string }
  /** Puts text on the clipboard and presses Ctrl+V in the window that has focus a moment later. */
  | { kind: 'paste'; text: string }
  | { kind: 'empty_recycle_bin' }
  /** The icon Explorer shows for a path or `shell:AppsFolder\<app id>`: only draws a picture. */
  | { kind: 'shell_icon'; target: string; size?: number }

/** What a path is, as far as opening it goes. */
export type PathKind = 'folder' | 'content' | 'start-shortcut' | 'shortcut' | 'program' | 'macro' | 'network' | 'unknown'

/** Files that can't run code when opened with their default app: images, audio, video, PDF, plain text, Office files without macros, HTML. */
const CONTENT = new Set(
  [
    // images
    'png', 'jpg', 'jpeg', 'jfif', 'gif', 'bmp', 'webp', 'tif', 'tiff', 'ico', 'heic', 'heif', 'avif', 'svg', 'raw', 'cr2', 'nef', 'dng',
    // audio
    'mp3', 'wav', 'flac', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wma', 'aiff', 'aif', 'mid', 'midi',
    // video
    'mp4', 'm4v', 'mkv', 'avi', 'mov', 'wmv', 'webm', 'mpg', 'mpeg', '3gp', 'flv',
    // documents
    'pdf', 'txt', 'md', 'markdown', 'log', 'csv', 'tsv', 'json',
    'docx', 'xlsx', 'pptx', 'ppsx', 'potx', 'dotx', 'xltx', 'odt', 'ods', 'odp', 'epub',
    'html', 'htm'
  ].map((e) => `.${e}`)
)
/** Office files that can carry macros (the old binary formats can too). */
const MACRO = new Set(
  ['docm', 'dotm', 'xlsm', 'xltm', 'xlam', 'xlsb', 'pptm', 'potm', 'ppsm', 'ppam', 'sldm', 'doc', 'dot', 'xls', 'xlt', 'xla', 'ppt', 'pot', 'pps', 'ppa', 'mdb', 'accdb', 'accde'].map((e) => `.${e}`)
)
const SHORTCUTS = new Set(['.lnk', '.url', '.appref-ms'])
/** Named in prompts as programs or scripts; anything else that isn't content is "a file of a type Llama Run doesn't know". */
const PROGRAMS = new Set(
  [
    'exe', 'com', 'pif', 'scr', 'bat', 'cmd', 'ps1', 'psm1', 'psd1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'msi', 'msp', 'mst', 'msc', 'cpl',
    'hta', 'jar', 'py', 'pyw', 'pyz', 'reg', 'inf', 'chm', 'settingcontent-ms', 'application', 'gadget', 'scf', 'sct', 'xbap', 'appx', 'msix',
    'appxbundle', 'msixbundle', 'diagcab', 'library-ms', 'search-ms', 'theme', 'themepack', 'deskthemepack', 'ws', 'sh'
  ].map((e) => `.${e}`)
)

const inside = (path: string, folder: string): boolean => {
  const rel = relative(folder, path)
  return !!rel && !rel.startsWith('..') && !/^[a-zA-Z]:/.test(rel) && !rel.startsWith(sep)
}

/** What opening `path` would do, from its name (Windows picks the app by extension too). */
export function classifyPath(path: string, isDir: boolean, startMenuRoots: string[]): PathKind {
  // \\server\share, \\?\..., \\.\device and //server: another computer or a device, never just a file here.
  if (/^[\\/]{2}/.test(path)) return 'network'
  // A colon past the drive letter is an alternate data stream (report.pdf:evil.exe): not what the name says.
  if (path.indexOf(':', 2) !== -1) return 'unknown'
  const name = basename(path)
  // Windows drops trailing dots and spaces ("x.exe." runs x.exe), so the name can't be trusted.
  if (/[. ]$/.test(name)) return 'unknown'
  if (isDir) return /\.\{[0-9a-f-]+\}$/i.test(name) ? 'unknown' : 'folder' // folder.{CLSID} opens a shell object
  const ext = extname(name).toLowerCase()
  if (CONTENT.has(ext)) return 'content'
  if (MACRO.has(ext)) return 'macro'
  if (SHORTCUTS.has(ext)) return startMenuRoots.some((root) => inside(resolve(path), resolve(root))) ? 'start-shortcut' : 'shortcut'
  if (PROGRAMS.has(ext)) return 'program'
  return 'unknown'
}

/** Web pages and e-mail: what a browser opens without running anything on the PC. */
export function isWebUrl(url: string): boolean {
  return /^(https?:\/\/|mailto:)/i.test(url.trim())
}

/** Facts about an action that need the disk or the app list; decide() itself is pure. */
export interface ActionFacts {
  /** open_path: what the path is. shell_icon: only whether it is on the network. */
  pathKind?: PathKind
  /** open_path: inside the plugin's own data folder. */
  insideData?: boolean
  /** launch_app: the id is one of the Start menu's apps. */
  startApp?: boolean
  /** shell_icon: of a file or folder (not an app id). */
  iconOfPath?: boolean
  /** The plugin's permissions (for its own background calls). */
  grants?: PluginPermission[]
}

export type Verdict =
  | { effect: 'run' }
  /** The user's own pick that ends the session: a plain confirm. */
  | { effect: 'confirm'; title: string; detail: string; label: string }
  /** Asks on every call, with no "Allow always". */
  | { effect: 'ask'; title: string; detail: string }
  /** A terminal command: the same approval as run_command (the user's command rules). */
  | { effect: 'command' }
  | { effect: 'deny'; reason: string }

const has = (grants: PluginPermission[] | undefined, p: PluginPermission): boolean => !!grants && (grants.includes('unrestricted') || grants.includes(p))

const PATH_ASKS: Record<Exclude<PathKind, 'folder' | 'content' | 'start-shortcut'>, string> = {
  program: 'It is a program or script: opening it runs it.',
  macro: 'It is an Office file that can run macros.',
  shortcut: 'It is a shortcut outside the Start menu: it can start any program.',
  network: 'It is on another computer or a device.',
  unknown: 'Llama Run doesn’t know what this kind of file does when it opens; it may run code.'
}

/** Whether `action` runs, asks or is refused for `caller`. */
export function decide(action: CoreAction, caller: Caller, facts: ActionFacts = {}): Verdict {
  if (caller === 'user') {
    if (action.kind === 'power' && ENDS_SESSION.has(action.action)) {
      const name = POWER_ACTIONS[action.action]
      return { effect: 'confirm', title: `${name}?`, detail: 'Unsaved work in open apps may be lost.', label: name }
    }
    return { effect: 'run' }
  }
  if (caller === 'model') {
    switch (action.kind) {
      case 'open_path': {
        const kind = facts.pathKind ?? 'unknown'
        if (kind === 'folder' || kind === 'content' || kind === 'start-shortcut') return { effect: 'run' }
        return { effect: 'ask', title: 'Let the model open this?', detail: PATH_ASKS[kind] }
      }
      case 'open_url':
        return isWebUrl(action.url) ? { effect: 'run' } : { effect: 'ask', title: 'Let the model open this link?', detail: 'It isn’t a web page: another app on your PC handles it.' }
      case 'launch_app':
        if (facts.startApp && !action.args?.trim()) return { effect: 'run' }
        return {
          effect: 'ask',
          title: 'Let the model start this program?',
          detail: facts.startApp ? 'An app from your Start menu, with arguments the model chose.' : 'It isn’t one of your Start menu’s apps.'
        }
      case 'terminal':
        return { effect: 'command' }
      case 'power':
        return action.action === 'lock'
          ? { effect: 'run' }
          : { effect: 'ask', title: `Let the model ${POWER_ACTIONS[action.action].toLowerCase()} this PC?`, detail: ENDS_SESSION.has(action.action) ? 'Unsaved work in open apps may be lost.' : '' }
      case 'settings':
      case 'list_windows':
      case 'clipboard_sequence':
        return { effect: 'run' }
      case 'shell_icon':
        return facts.pathKind === 'network' ? { effect: 'ask', title: 'Let the model look up this icon?', detail: PATH_ASKS.network } : { effect: 'run' }
      case 'focus_window':
        return { effect: 'ask', title: 'Let the model switch to this window?', detail: 'It brings the window to the front.' }
      case 'clipboard_read':
        return { effect: 'ask', title: 'Let the model read your clipboard?', detail: 'What you copied last goes to the model.' }
      case 'clipboard_write':
        return { effect: 'ask', title: 'Let the model change your clipboard?', detail: 'What you copied is replaced with this text.' }
      case 'paste':
        return { effect: 'ask', title: 'Let the model paste this?', detail: 'It goes on your clipboard and is pasted into the window that has focus.' }
      case 'empty_recycle_bin':
        return { effect: 'ask', title: 'Let the model empty the Recycle Bin?', detail: 'Windows asks once more before deleting.' }
    }
  }
  // The plugin's own background work: what its permissions allowed before.
  const grants = facts.grants
  switch (action.kind) {
    case 'open_path':
      return facts.insideData || has(grants, 'filesystem') ? { effect: 'run' } : { effect: 'deny', reason: 'can only open files in its data folder without the "filesystem" permission' }
    case 'open_url':
      return isWebUrl(action.url) ? { effect: 'run' } : { effect: 'deny', reason: 'can only open http(s) and mailto links on its own' }
    case 'launch_app':
    case 'terminal':
    case 'settings':
      return has(grants, 'subprocess') ? { effect: 'run' } : { effect: 'deny', reason: 'needs the "subprocess" permission to start programs on its own' }
    case 'power':
      return has(grants, 'subprocess') || has(grants, 'native') ? { effect: 'run' } : { effect: 'deny', reason: 'needs the "subprocess" permission to do that on its own' }
    case 'list_windows':
    case 'focus_window':
      return has(grants, 'windows') ? { effect: 'run' } : { effect: 'deny', reason: 'needs the "windows" permission to see or switch windows' }
    case 'clipboard_sequence':
    case 'clipboard_read':
    case 'clipboard_write':
    case 'paste':
      return has(grants, 'clipboard') ? { effect: 'run' } : { effect: 'deny', reason: 'needs the "clipboard" permission to use the clipboard' }
    case 'empty_recycle_bin':
      return has(grants, 'filesystem') ? { effect: 'run' } : { effect: 'deny', reason: 'needs the "filesystem" permission to empty the Recycle Bin' }
    case 'shell_icon':
      return !facts.iconOfPath || facts.insideData || has(grants, 'filesystem')
        ? { effect: 'run' }
        : { effect: 'deny', reason: 'can only draw icons of apps and of files in its data folder without the "filesystem" permission' }
  }
}

// ------------------------------------------------------------------ Start menu apps

export interface StartApp {
  name: string
  appId: string
}

/** `Get-StartApps | ConvertTo-Json` output as apps (one object when there is one app). */
export function parseStartApps(raw: string): StartApp[] {
  const text = raw.trim()
  if (!text) return []
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return []
  }
  const list = Array.isArray(data) ? data : [data]
  return list.flatMap((item) => {
    const name = String((item as { Name?: unknown })?.Name ?? '').trim()
    const appId = String((item as { AppID?: unknown })?.AppID ?? '').trim()
    return name && appId ? [{ name, appId }] : []
  })
}

/** An app id `shell:AppsFolder` can open, with nothing that could break out of the argument. */
const APP_ID = /^[^"<>|\r\n\0]{1,1024}$/

// ------------------------------------------------------------------ doing it

export interface ActionContext {
  caller: Caller
  /** The chat whose model asked (its card shows the question); none: a dialog asks. */
  chatId?: string
  signal?: AbortSignal
  /** For the plugin's own calls. */
  grants?: PluginPermission[]
  dataDir?: string
  /** Who is asking, for prompts ("Quick Launch"). */
  who?: string
  /** A call tried again (a fix being checked): what the user allowed the first time runs without asking. */
  allowed?: ReadonlySet<string>
  /** Nobody to ask (a call tried again in the background): what would ask is refused instead. */
  unattended?: boolean
  /** Told what the user allowed (its actionKey), so trying the call again needn't ask. */
  onAllowed?(key: string): void
}

/** Names an action for remembering that the user allowed it during one call. */
export function actionKey(action: CoreAction): string {
  return `${action.kind}:${describe(action)}`
}

export interface ActionDeps {
  isDir(path: string): boolean | null
  /** Where the path really is, links followed: a mapped drive (Z:\\) comes back as its \\\\server\\share path. */
  realPath(path: string): string
  startMenuRoots(): string[]
  startApps(refresh?: boolean): Promise<StartApp[]>
  ask(chatId: string | undefined, request: Omit<ApprovalRequest, 'id'>, signal?: AbortSignal): Promise<Approval>
  confirm(title: string, detail: string, label: string): Promise<boolean>
  /** `signal`: the caller stopped waiting (a sub-agent's Stop), so the question goes away. */
  approveCommand(command: string, cwd: string, chatId: string | undefined, signal?: AbortSignal): Promise<void>
  openPath(path: string): Promise<string>
  openExternal(url: string): Promise<void>
  /** Starts a program and leaves it running; fails if it couldn't start. */
  spawn(file: string, args: string[], options: SpawnOptions): void | Promise<void>
  home(): string
  /** Llama Run's Windows helper (desktop.ts). */
  desktop(method: DesktopMethod, params?: Record<string, unknown>): Promise<unknown>
  /** Runs `fn` after `ms` without waiting for it. */
  later(fn: () => void, ms: number): void
  /** Llama Run's terminal (the user's own shell) has the keyboard: keys sent now would go into it. */
  terminalHasKeyboard?(): boolean
}

let appCache: { at: number; apps: StartApp[] } | null = null
const APP_CACHE_MS = 15 * 60_000

function readStartApps(): Promise<StartApp[]> {
  if (process.platform !== 'win32') return Promise.resolve([])
  return new Promise((done) => {
    const ps = nodeSpawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-StartApps | Select-Object Name,AppID | ConvertTo-Json -Compress'],
      { windowsHide: true }
    )
    let out = ''
    ps.stdout?.on('data', (d: Buffer) => (out += d.toString('utf8')))
    ps.on('error', () => done([]))
    ps.on('close', () => done(parseStartApps(out)))
  })
}

export const defaultDeps: ActionDeps = {
  realPath: (path) => {
    try {
      return realpathSync.native(path)
    } catch {
      return path
    }
  },
  isDir: (path) => {
    try {
      return statSync(path).isDirectory()
    } catch {
      return null
    }
  },
  startMenuRoots: () =>
    [process.env.APPDATA, process.env.ProgramData].filter((d): d is string => !!d).map((d) => join(d, 'Microsoft', 'Windows', 'Start Menu')),
  startApps: async (refresh = false) => {
    if (!refresh && appCache && Date.now() - appCache.at < APP_CACHE_MS) return appCache.apps
    const apps = await readStartApps()
    // None at all means the listing failed: it's asked for again next time.
    if (apps.length) appCache = { at: Date.now(), apps }
    return apps
  },
  ask: async (chatId, request, signal) => (await import('./assistant/approval')).askApproval(chatId, request, signal),
  confirm: async (title, detail, label) => {
    const parent = BrowserWindow.getFocusedWindow() ?? undefined
    const options = { type: 'warning' as const, title, message: title, detail, buttons: [label, 'Cancel'], defaultId: 1, cancelId: 1, noLink: true }
    const { response } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)
    return response === 0
  },
  approveCommand: async (command, cwd, chatId, signal) => (await import('./assistant/builtins')).approveCommand(command, cwd, chatId, false, undefined, undefined, signal),
  openPath: (path) => shell.openPath(path),
  openExternal: (url) => shell.openExternal(url),
  spawn: (file, args, options) =>
    new Promise((done, fail) => {
      const child = nodeSpawn(file, args, { stdio: 'ignore', ...options })
      child.once('spawn', done)
      child.on('error', (err) => fail(new Error(`${file} couldn't start: ${err.message}`)))
      child.unref()
    }),
  home: () => process.env.USERPROFILE || homedir(),
  desktop: (method, params) => desktopCall(method, params),
  later: (fn, ms) => void setTimeout(fn, ms),
  terminalHasKeyboard
}

/** How long after a pick the overlay is gone and the window behind it has focus again. */
export const PASTE_DELAY_MS = 250
const APPS_FOLDER = /^shell:AppsFolder\\/i

/** The Start menu's apps (cached for a while; `refresh` reads them again). */
export function listStartApps(refresh = false, deps: ActionDeps = defaultDeps): Promise<StartApp[]> {
  return deps.startApps(refresh)
}

/** What a prompt shows as "what will run". */
function describe(action: CoreAction): string {
  switch (action.kind) {
    case 'open_path':
      return action.path
    case 'open_url':
      return action.url
    case 'launch_app':
      return action.args?.trim() ? `${action.appId} ${action.args}` : action.appId
    case 'terminal':
      return action.command
    case 'power':
      return POWER_ACTIONS[action.action]
    case 'settings':
      return `ms-settings:${action.page}`
    case 'focus_window':
      return action.title ?? `Window ${action.hwnd}`
    case 'clipboard_write':
    case 'paste':
      return action.text
    case 'shell_icon':
      return action.target
    case 'list_windows':
      return 'Your open windows'
    case 'clipboard_sequence':
    case 'clipboard_read':
      return 'Your clipboard'
    case 'empty_recycle_bin':
      return 'Empty the Recycle Bin'
  }
}

const UNC = /^[\\/]{2}/

/**
 * A path written with a drive letter that a link carries onto a share other than its drive's own. Making Windows
 * contact a host the user hasn't connected to can send their Windows sign-in to it, so that is a network path. A
 * mapped drive (Z:\ is \\nas\share) is a connection the user made: a file that stays on it is like a local one.
 */
export function reachesOtherShare(path: string, realPath: (p: string) => string): boolean {
  const drive = /^([a-z]):/i.exec(path)
  if (!drive) return false
  const real = realPath(path)
  if (!UNC.test(real)) return false
  const root = realPath(`${drive[1]}:\\`).replace(/[\\/]+$/, '').toLowerCase()
  const here = real.replace(/\//g, '\\').toLowerCase()
  return !(UNC.test(root) && (here === root || here.startsWith(root.replace(/\//g, '\\') + '\\')))
}

/** Checks `action` for its caller, asks when it must, and does it. Throws when it may not happen. */
export async function performAction(action: CoreAction, ctx: ActionContext, deps: ActionDeps = defaultDeps): Promise<unknown> {
  const facts: ActionFacts = { grants: ctx.grants }
  if (action.kind === 'open_path') {
    action = { ...action, path: resolve(action.path) }
    if (UNC.test(action.path)) {
      // \\server\share and device paths are looked up only once allowed: a look-up already reaches that server
      // (Windows can send it the user's sign-in), and one that doesn't answer holds the app until it gives up.
      facts.pathKind = 'network'
    } else {
      const isDir = deps.isDir(action.path)
      if (isDir === null) throw new Error(`${action.path} doesn't exist`)
      facts.pathKind = classifyPath(action.path, isDir, deps.startMenuRoots())
      if (reachesOtherShare(action.path, deps.realPath)) facts.pathKind = 'network'
    }
    facts.insideData = !!ctx.dataDir && (resolve(ctx.dataDir) === action.path || inside(action.path, resolve(ctx.dataDir)))
  } else if (action.kind === 'open_url') {
    if (!/^[a-z][a-z0-9+.-]*:/i.test(action.url.trim())) throw new Error(`${action.url} isn't a link`)
  } else if (action.kind === 'launch_app') {
    const appId = action.appId.toLowerCase()
    if (!APP_ID.test(action.appId)) throw new Error('That isn’t an app id')
    const known = (apps: StartApp[]): boolean => apps.some((a) => a.appId.toLowerCase() === appId)
    facts.startApp = known(await deps.startApps()) || known(await deps.startApps(true))
  } else if (action.kind === 'settings') {
    if (!/^[a-z0-9-]*$/i.test(action.page)) throw new Error(`No Settings page "${action.page}"`)
  } else if (action.kind === 'power') {
    if (!(action.action in POWER_ACTIONS)) throw new Error(`No power action "${String(action.action)}"`)
  } else if (action.kind === 'shell_icon') {
    if (!APPS_FOLDER.test(action.target)) {
      action = { ...action, target: resolve(action.target) }
      facts.iconOfPath = true
      // Windows contacts the server of a network path to draw its icon, as it does to open it.
      if (UNC.test(action.target) || reachesOtherShare(action.target, deps.realPath)) facts.pathKind = 'network'
      facts.insideData = !!ctx.dataDir && (resolve(ctx.dataDir) === action.target || inside(action.target, resolve(ctx.dataDir)))
    }
  } else if (action.kind === 'focus_window') {
    if (!Number.isSafeInteger(action.hwnd) || action.hwnd <= 0) throw new Error('That isn’t a window')
  }

  const verdict = decide(action, ctx.caller, facts)
  const key = actionKey(action)
  if (verdict.effect !== 'run' && verdict.effect !== 'deny') {
    if (ctx.allowed?.has(key)) return run(action, deps, ctx.caller)
    if (ctx.unattended) throw new Error(`Nobody is here to allow it (${describe(action)}), so it wasn't done.`)
  }
  switch (verdict.effect) {
    case 'deny':
      throw new Error(`${ctx.who ?? 'The plugin'} ${verdict.reason}`)
    case 'confirm':
      if (!(await deps.confirm(verdict.title, verdict.detail, verdict.label))) throw new Error('The user said no.')
      break
    case 'ask': {
      const answer = await deps.ask(
        ctx.chatId,
        { title: verdict.title, command: describe(action), detail: [verdict.detail, ctx.who ? `Asked through ${ctx.who}.` : ''].filter(Boolean).join(' '), alwaysLabel: '' },
        ctx.signal
      )
      if (answer === 'deny') throw new Error(`The user didn't allow it (${describe(action)}). Ask them how to continue.`)
      break
    }
    case 'command':
      await deps.approveCommand(describe(action), deps.home(), ctx.chatId, ctx.signal)
      break
  }
  // Whoever asked was stopped while the question waited: an answer given after that starts nothing.
  if (ctx.signal?.aborted) throw new Error(`Stopped, so it wasn't done (${describe(action)}).`)
  if (verdict.effect !== 'run') ctx.onAllowed?.(key)
  return run(action, deps, ctx.caller)
}

async function run(action: CoreAction, deps: ActionDeps, caller: Caller): Promise<unknown> {
  switch (action.kind) {
    case 'open_path': {
      const error = await deps.openPath(action.path)
      if (error) throw new Error(error)
      return `Opened ${action.path}`
    }
    case 'open_url':
      await deps.openExternal(action.url.trim())
      return `Opened ${action.url.trim()}`
    case 'launch_app': {
      const args = action.args?.trim()
      // With arguments: a program started directly (Store apps take none through the Apps folder).
      if (args) await deps.spawn(action.appId, [args], { detached: true, windowsVerbatimArguments: true })
      else await deps.spawn('explorer.exe', [`shell:AppsFolder\\${action.appId}`], { detached: true })
      return `Started ${action.appId}`
    }
    case 'terminal': {
      // detached: the terminal gets a console window of its own and outlives Llama Run.
      const cwd = deps.home()
      if (action.shell === 'cmd') await deps.spawn('cmd.exe', ['/k', action.command], { cwd, detached: true, windowsVerbatimArguments: true })
      else await deps.spawn('powershell.exe', ['-NoExit', '-NoLogo', '-Command', action.command], { cwd, detached: true })
      return 'Started it in a terminal window; its output shows there.'
    }
    case 'power': {
      const suspend = (hibernate: boolean): [string, string[]] => [
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.Application]::SetSuspendState('${hibernate ? 'Hibernate' : 'Suspend'}', $false, $false)`]
      ]
      const commands: Record<PowerAction, [string, string[]]> = {
        lock: ['rundll32.exe', ['user32.dll,LockWorkStation']],
        sleep: suspend(false),
        hibernate: suspend(true),
        signout: ['shutdown.exe', ['/l']],
        restart: ['shutdown.exe', ['/r', '/t', '0']],
        shutdown: ['shutdown.exe', ['/s', '/t', '0']]
      }
      const [file, args] = commands[action.action]
      await deps.spawn(file, args, { windowsHide: true, detached: true })
      return `Done: ${POWER_ACTIONS[action.action]}`
    }
    case 'settings':
      await deps.openExternal(`ms-settings:${action.page}`)
      return `Opened ms-settings:${action.page}`
    case 'list_windows':
      // Llama Run's own windows belong to this process: they aren't listed.
      return deps.desktop('list_windows', { skip_pid: process.pid })
    case 'focus_window':
      return deps.desktop('focus_window', { hwnd: action.hwnd })
    case 'clipboard_sequence':
      return deps.desktop('clipboard_sequence')
    case 'clipboard_read':
      return deps.desktop('clipboard_read')
    case 'clipboard_write':
      return deps.desktop('clipboard_write', { text: action.text })
    case 'paste': {
      // Llama Run's terminal is the user's own shell: only the user pastes into it, never the model or a plugin.
      const intoTerminal = (): boolean => caller !== 'user' && deps.terminalHasKeyboard?.() === true
      if (intoTerminal()) throw new Error("Llama Run's terminal has the keyboard, and only the user types there: nothing was pasted.")
      const ok = await deps.desktop('clipboard_write', { text: action.text })
      if (ok === false) throw new Error('The clipboard is busy: another app has it open')
      // The caller returns first (the overlay hides), then the window behind gets Ctrl+V.
      deps.later(() => {
        if (!intoTerminal()) void deps.desktop('send_paste').catch(() => undefined)
      }, PASTE_DELAY_MS)
      return true
    }
    case 'empty_recycle_bin':
      await deps.desktop('empty_recycle_bin')
      return 'Asked Windows to empty the Recycle Bin.'
    case 'shell_icon':
      return deps.desktop('shell_icon', { target: action.target, size: action.size ?? 48 })
  }
}

/** Reads a core action from what the SDK sends (app.* calls); throws on anything malformed. */
export function actionFromParams(method: string, p: Record<string, unknown>): CoreAction {
  const text = (key: string): string => {
    const value = p[key]
    if (typeof value !== 'string' || !value.trim()) throw new Error(`"${key}" is required`)
    return value
  }
  switch (method) {
    case 'app.open_path':
      return { kind: 'open_path', path: text('path') }
    case 'app.open_url':
      return { kind: 'open_url', url: text('url') }
    case 'app.launch_app':
      return { kind: 'launch_app', appId: text('app_id'), args: typeof p.args === 'string' ? p.args : '' }
    case 'app.run_in_terminal':
      return { kind: 'terminal', command: text('command'), shell: p.shell === 'cmd' ? 'cmd' : 'powershell' }
    case 'app.system_action': {
      const action = text('action') as PowerAction
      if (!(action in POWER_ACTIONS)) throw new Error(`No system action "${action}". Use one of: ${Object.keys(POWER_ACTIONS).join(', ')}`)
      return { kind: 'power', action }
    }
    case 'app.open_settings':
      return { kind: 'settings', page: typeof p.page === 'string' ? p.page : '' }
    case 'app.list_windows':
      return { kind: 'list_windows' }
    case 'app.focus_window':
      return { kind: 'focus_window', hwnd: Number(p.hwnd), title: typeof p.title === 'string' ? p.title : undefined }
    case 'app.clipboard_sequence':
      return { kind: 'clipboard_sequence' }
    case 'app.read_clipboard':
      return { kind: 'clipboard_read' }
    case 'app.write_clipboard':
      if (typeof p.text !== 'string') throw new Error('"text" is required')
      return { kind: 'clipboard_write', text: p.text }
    case 'app.paste':
      if (typeof p.text !== 'string') throw new Error('"text" is required')
      return { kind: 'paste', text: p.text }
    case 'app.empty_recycle_bin':
      return { kind: 'empty_recycle_bin' }
    case 'app.shell_icon':
      return { kind: 'shell_icon', target: text('target'), size: typeof p.size === 'number' ? p.size : undefined }
  }
  throw new Error(`Unknown action ${method}`)
}

/** The app.* methods that are core actions (see actionFromParams). */
export const CORE_METHODS = [
  'app.open_path', 'app.open_url', 'app.launch_app', 'app.run_in_terminal', 'app.system_action', 'app.open_settings',
  'app.list_windows', 'app.focus_window', 'app.clipboard_sequence', 'app.read_clipboard', 'app.write_clipboard', 'app.paste',
  'app.empty_recycle_bin', 'app.shell_icon'
]
