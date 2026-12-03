// Plugin windows installed as Windows apps (SDK 1.9). An app is Start menu and desktop shortcuts that run
// Llama Run with --plugin-app=<id>, which opens that plugin's window on its own, with its own taskbar icon
// (an AppUserModelID per app) and remembered size and place. The window is the plugin's ordinary sandboxed
// panel, so an app has exactly the power its panel has, plus the app permissions the user allowed. Nothing
// here calls a model or needs the network, and updates, self-repairs and changes reach the app by
// themselves because it is the same plugin.
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { app, globalShortcut, Menu, nativeImage, shell, Tray, type ShortcutDetails } from 'electron'
import type { PluginAppInfo, PluginAppPermission } from '@shared/types'
import { iconPath, userDataPath } from '../paths'
import { monogramBitmap, monogramColour, monogramLetter } from './monogram'
import { APP_PERMISSION_IDS, type PluginAppManifest } from './manifest'

export const APP_ARG = '--plugin-app'
/** With --plugin-app: run this action of the app (a task on its taskbar button's jump list) instead of opening it. */
export const ACTION_ARG = '--plugin-action'
/** At most this many of a plugin's actions go on its jump list. */
export const MAX_JUMP_TASKS = 10
/** Shortcuts made from a separate profile (LLAMARUN_USER_DATA) open that profile, not the user's own. */
export const PROFILE_ARG = '--llamarun-user-data'
/** Llama Run's own AppUserModelID (its taskbar button). */
export const LLAMARUN_AUMID = 'com.krishbaidya.llamarun'
const AUMID_PREFIX = `${LLAMARUN_AUMID}.app.`
/** Plugin ids are folder names made of these (see install.ts idFor). */
const PLUGIN_ID = /^[A-Za-z0-9_.-]{1,100}$/

export const APP_PERMISSIONS: Record<PluginAppPermission, { label: string; description: string }> = {
  always_on_top: { label: 'Stay on top', description: 'It can keep its window above other windows.' },
  shortcut: { label: 'Keyboard shortcut', description: 'A key combination opens it from anywhere while Llama Run runs.' },
  notifications: { label: 'Notifications', description: 'It can show Windows notifications. Clicking one opens it.' },
  tray: { label: 'Notification area icon', description: 'An icon next to the clock opens it.' }
}

// ------------------------------------------------------------ arguments

/**
 * A Windows command line's arguments, split the way programs read them (CommandLineToArgvW): spaces separate,
 * quotes group, and backslashes are literal except before a quote. For the part after the program name.
 */
export function parseCommandLine(line: string): string[] {
  const args: string[] = []
  let current = ''
  let started = false
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === '\\') {
      let n = 0
      while (line[i] === '\\') (n++, i++)
      if (line[i] === '"') {
        current += '\\'.repeat(Math.floor(n / 2))
        if (n % 2) current += '"'
        else quoted = !quoted
      } else {
        current += '\\'.repeat(n)
        i--
      }
      started = true
    } else if (c === '"') {
      // Two quotes in a row inside a quoted part stand for one.
      if (quoted && line[i + 1] === '"') {
        current += '"'
        i++
      } else quoted = !quoted
      started = true
    } else if ((c === ' ' || c === '\t') && !quoted) {
      if (started) args.push(current)
      current = ''
      started = false
    } else {
      current += c
      started = true
    }
  }
  if (started) args.push(current)
  return args
}

/** The argument Llama Run's uninstaller runs it with to delete every plugin app shortcut it wrote (resources/installer.nsh). */
export const UNINSTALL_SHORTCUTS_ARG = '--uninstall-app-shortcuts'

/** What finding app shortcuts reads. Faked in tests. */
export interface ShortcutScan {
  /** File names directly in a folder ([] when it can't be read). */
  list(dir: string): string[]
  /** A plain file, not a link or junction. */
  isPlainFile(path: string): boolean
  /** The shortcut's target and arguments, or null when it isn't one. */
  read(path: string): { target?: string; args?: string } | null
}

/**
 * The plugin app shortcuts in `dirs` (only directly in them) that run `exe` with a real `--plugin-app=<id>`
 * argument, as Llama Run reads it. A quoted value that merely contains that text, or a link to another program,
 * doesn't count.
 */
export function findAppShortcuts(dirs: readonly string[], exe: string, scan: ShortcutScan): string[] {
  const want = resolve(exe).toLowerCase()
  const found: string[] = []
  for (const dir of dirs) {
    for (const name of scan.list(dir)) {
      if (extname(name).toLowerCase() !== '.lnk') continue
      const path = join(dir, name)
      if (!scan.isPlainFile(path)) continue
      const link = scan.read(path)
      if (!link?.target || resolve(link.target).toLowerCase() !== want) continue
      if (pluginAppArg(parseCommandLine(link.args ?? ''))) found.push(path)
    }
  }
  return found
}

/** Deletes every plugin app shortcut this Llama Run wrote, for any profile (run by the uninstaller). Returns how many. */
export function removeAllAppShortcuts(): number {
  const scan: ShortcutScan = {
    list: (dir) => {
      try {
        return readdirSync(dir)
      } catch {
        return []
      }
    },
    isPlainFile: (path) => {
      try {
        return lstatSync(path).isFile()
      } catch {
        return false
      }
    },
    read: (path) => {
      try {
        return shell.readShortcutLink(path)
      } catch {
        return null
      }
    }
  }
  let removed = 0
  for (const path of findAppShortcuts(realDeps.places(), process.execPath, scan)) {
    try {
      rmSync(path)
      removed++
    } catch {
      // Left in place; the uninstaller reports a count, not each file.
    }
  }
  return removed
}

/** The plugin id in `--plugin-app=<id>`, or null when there is none (or it isn't a plugin id). */
export function pluginAppArg(argv: readonly string[]): string | null {
  for (const arg of argv) {
    if (!arg.startsWith(`${APP_ARG}=`)) continue
    const id = arg.slice(APP_ARG.length + 1).replace(/^"(.*)"$/, '$1')
    if (PLUGIN_ID.test(id) && id !== '.' && id !== '..') return id
  }
  return null
}

/** The action in `--plugin-action=<action>` (a jump-list task), or null. Its name is checked against the plugin's actions later. */
export function pluginActionArg(argv: readonly string[]): string | null {
  const arg = argv.find((a) => a.startsWith(`${ACTION_ARG}=`) || a.startsWith(`"${ACTION_ARG}=`))
  const action = arg?.replace(/^"(.*)"$/, '$1').slice(ACTION_ARG.length + 1)
  return action && isTaskAction(action) ? action : null
}

/** An action that can be a jump-list task: short, one line, no quotes (it must survive a command line; see quote()). */
export function isTaskAction(action: string): boolean {
  // eslint-disable-next-line no-control-regex
  return action.length > 0 && action.length <= 100 && !/[\u0000-\u001f\u007f"]/.test(action) && action.trim() === action
}

/** A task on an app's jump list (Electron's JumpListItem of type "task"). */
export interface JumpTask {
  type: 'task'
  title: string
  description: string
  program: string
  args: string
  iconPath: string
  iconIndex: number
}

/** The jump-list tasks for an installed app: one per action, each running it through --plugin-action. */
export function jumpTasksFor(record: { id: string; name: string; icon: string }, actions: readonly string[], launcher: { target: string; args: string[] }): JumpTask[] {
  return actions
    .filter(isTaskAction)
    .slice(0, MAX_JUMP_TASKS)
    .map((action) => ({
      type: 'task',
      title: action,
      description: `${record.name}: ${action}`,
      program: launcher.target,
      args: [...launcher.args, `${APP_ARG}=${record.id}`, `${ACTION_ARG}=${action}`].map(quote).join(' '),
      iconPath: record.icon,
      iconIndex: 0
    }))
}

/** The profile folder in `--llamarun-user-data=<path>`, or null. */
export function profileArg(argv: readonly string[]): string | null {
  const arg = argv.find((a) => a.startsWith(`${PROFILE_ARG}=`))
  const path = arg?.slice(PROFILE_ARG.length + 1).replace(/^"(.*)"$/, '$1')
  return path ? path : null
}

/**
 * Running from source (`electron [switches] <app folder> [args]`): the app folder, which is the first
 * argument after the executable that isn't a switch (switches like --inspect can come before it).
 */
export function sourceAppArg(argv: readonly string[]): string | null {
  return argv.slice(1).find((a) => !a.startsWith('-')) ?? null
}

/** Each app's own AppUserModelID: its own taskbar button, grouping and pins. */
export function aumidFor(id: string, profile: string | undefined = process.env.LLAMARUN_USER_DATA): string {
  const clean = id.replace(/[^A-Za-z0-9.-]/g, '-')
  const suffix = clean === id ? '' : `-${createHash('sha1').update(id).digest('hex').slice(0, 6)}`
  // A separate profile (LLAMARUN_USER_DATA) gets ids of its own, so its jump lists and buttons don't mix with the user's.
  const scope = profile ? `.p${createHash('sha1').update(profile.toLowerCase()).digest('hex').slice(0, 8)}` : ''
  return `${AUMID_PREFIX}${clean}${suffix}`.slice(0, 128 - scope.length) + scope
}

/** One command-line argument, quoted for Windows when it needs to be. */
function quote(arg: string): string {
  if (arg && !/[\s"]/.test(arg)) return arg
  // CommandLineToArgvW's rules: backslashes are literal unless they come before a quote (or the closing one).
  const body = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')
  return `"${body}"`
}

export function commandLine(target: string, args: string[]): string {
  return [target, ...args].map(quote).join(' ')
}

/** A name Windows accepts for a shortcut file. */
export function fileNameFor(name: string, fallback: string): string {
  const clean = name
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 60)
  return /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(clean) || !clean ? fallback : clean
}

// ------------------------------------------------------------ window bounds

export interface AppBounds {
  x: number
  y: number
  width: number
  height: number
  maximized?: boolean
}

export interface Area {
  x: number
  y: number
  width: number
  height: number
}

/**
 * Where an app's window opens: where it was, if enough of its title bar is still on a screen to grab it,
 * otherwise centred by the system at its last size (or the size the plugin asks for).
 */
export function fitBounds(
  saved: AppBounds | undefined,
  areas: Area[],
  fallback: { width: number; height: number }
): { x?: number; y?: number; width: number; height: number; maximized: boolean } {
  const largest = areas.reduce<Area | null>((best, a) => (!best || a.width * a.height > best.width * best.height ? a : best), null)
  const clampSize = (w: number, h: number): { width: number; height: number } => ({
    width: Math.round(Math.max(260, Math.min(w, largest?.width ?? w))),
    height: Math.round(Math.max(180, Math.min(h, largest?.height ?? h)))
  })
  if (!saved || ![saved.x, saved.y, saved.width, saved.height].every(Number.isFinite)) {
    return { ...clampSize(fallback.width, fallback.height), maximized: false }
  }
  const size = clampSize(saved.width, saved.height)
  // The top 32 pixels (the title bar) must overlap a work area by at least 100 x 20.
  const grabbable = areas.some((a) => {
    const w = Math.min(saved.x + size.width, a.x + a.width) - Math.max(saved.x, a.x)
    const h = Math.min(saved.y + 32, a.y + a.height) - Math.max(saved.y, a.y)
    return w >= 100 && h >= 20
  })
  return grabbable ? { x: Math.round(saved.x), y: Math.round(saved.y), ...size, maximized: !!saved.maximized } : { ...size, maximized: !!saved.maximized }
}

/**
 * How much bigger (or further over) Windows made a new window than it was asked for: a frameless window's
 * resize border, rounded through display scaling. Saved bounds have it taken off, so a window reopened at
 * them comes back at the size the user left it, not a few pixels bigger each time. Implausible values
 * (Windows moved or shrank it to fit a screen) count as none.
 */
export function driftOf(asked: { x?: number; y?: number; width: number; height: number }, got: AppBounds): AppBounds {
  const small = (n: number): number => (Number.isFinite(n) && Math.abs(n) <= 24 ? n : 0)
  return {
    x: asked.x === undefined ? 0 : small(got.x - asked.x),
    y: asked.y === undefined ? 0 : small(got.y - asked.y),
    width: small(got.width - asked.width),
    height: small(got.height - asked.height)
  }
}

export function withoutDrift(bounds: AppBounds, drift: AppBounds | undefined): AppBounds {
  if (!drift) return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
  return { x: bounds.x - drift.x, y: bounds.y - drift.y, width: bounds.width - drift.width, height: bounds.height - drift.height }
}

// ------------------------------------------------------------ icons

/**
 * An .ico holding PNG images (Windows Vista and later read these). Shortcuts and taskbar buttons
 * need an .ico; plugins ship a PNG.
 */
export function encodeIco(images: { size: number; png: Buffer }[]): Buffer {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(images.length, 4)
  const entries: Buffer[] = []
  let offset = 6 + 16 * images.length
  for (const { size, png } of images) {
    const e = Buffer.alloc(16)
    e.writeUInt8(size >= 256 ? 0 : size, 0)
    e.writeUInt8(size >= 256 ? 0 : size, 1)
    e.writeUInt8(0, 2)
    e.writeUInt8(0, 3)
    e.writeUInt16LE(1, 4)
    e.writeUInt16LE(32, 6)
    e.writeUInt32LE(png.length, 8)
    e.writeUInt32LE(offset, 12)
    offset += png.length
    entries.push(e)
  }
  return Buffer.concat([header, ...entries, ...images.map((i) => i.png)])
}

function icoFromImage(file: string): Buffer | null {
  if (extname(file).toLowerCase() === '.ico') {
    try {
      return readFileSync(file)
    } catch {
      return null
    }
  }
  const image = nativeImage.createFromPath(file)
  if (image.isEmpty()) return null
  return encodeIco([16, 24, 32, 48, 64, 256].map((size) => ({ size, png: image.resize({ width: size, height: size, quality: 'best' }).toPNG() })))
}

// ------------------------------------------------------------ what a plugin's app is

/** A plugin's app as its manifest (or its name and icon) describes it. */
export interface AppSpec {
  id: string
  name: string
  /** The icon file in the plugin folder (app.icon, else icon.png), if there is one. */
  iconFile?: string
  width?: number
  height?: number
  action?: string
  permissions: PluginAppPermission[]
  shortcut?: string
  declared: boolean
  /** The windows its code can open (see windowsOf). */
  windows: PluginWindows
  /** Its actions now (an opener is only one of these). */
  actions?: readonly string[]
}

/** Which kinds of window a plugin's code can open. */
export interface PluginWindows {
  /** Llama Run windows (ui.panel, or panels declared in plugin.json): these can be installed as apps. */
  panel: boolean
}

export const NO_WINDOWS: PluginWindows = { panel: false }

const PANEL_CALL = /\bui\s*\.\s*panel\s*\(/
// `from llamarun.ui import panel` (also `import Panel, panel as p`, or in parentheses over several lines).
const PANEL_IMPORT = /^[ \t]*from[ \t]+llamarun\.ui[ \t]+import[ \t]+(\([^)]*\)|[^\n]*)/gm
const SCAN_MAX_FILE_BYTES = 500_000

/** Does this Python source open a Llama Run window? Comments don't count. */
export function opensPanel(source: string): boolean {
  const code = source.replace(/^[ \t]*#.*$/gm, '')
  if (PANEL_CALL.test(code)) return true
  for (const match of code.matchAll(PANEL_IMPORT)) {
    for (const part of match[1].replace(/[()]/g, '').split(',')) {
      const m = /^\s*panel(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(part.replace(/#.*$/gm, ''))
      if (m && new RegExp(`(^|[^\\w.])${m[1] ?? 'panel'}\\s*\\(`, 'm').test(code.replace(match[0], ''))) return true
    }
  }
  return false
}
const SCAN_SKIP = new Set(['.deps', '__pycache__', '.git', '.venv', 'node_modules', 'tests', '.pytest_cache'])
const SCAN_EXTENSIONS = new Set(['.py', '.pyw'])
const SCAN_MAX_FILES = 200
const SCAN_MAX_BYTES = 2_000_000

/**
 * Whether a plugin can open a Llama Run window, read from its code. Windows of its own (tkinter, Qt, wx, a program
 * it starts), HUD overlays and toasts don't count: those can't be installed as apps. Read once per version (the host
 * caches it); nothing runs.
 */
export function windowsOf(folder: string, declaredPanels: Record<string, string> = {}): PluginWindows {
  const found: PluginWindows = { panel: Object.keys(declaredPanels).length > 0 }
  let files = 0
  let bytes = 0
  const walk = (dir: string, depth: number): void => {
    if (depth > 6 || found.panel) return
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    for (const name of names) {
      if (SCAN_SKIP.has(name) || files >= SCAN_MAX_FILES || bytes >= SCAN_MAX_BYTES) continue
      const full = join(dir, name)
      let st: ReturnType<typeof lstatSync>
      try {
        // lstat: links (and junctions) are never followed out of the plugin's folder.
        st = lstatSync(full)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) {
        walk(full, depth + 1)
      } else if (st.isFile() && SCAN_EXTENSIONS.has(extname(name).toLowerCase())) {
        // Sized before reading: a huge file is skipped, and the total stays under the cap.
        if (st.size > SCAN_MAX_FILE_BYTES || bytes + st.size > SCAN_MAX_BYTES) continue
        files++
        bytes += st.size
        let text: string
        try {
          text = readFileSync(full, 'utf8')
        } catch {
          continue
        }
        if (!found.panel && opensPanel(text)) found.panel = true
      }
      if (found.panel) return
    }
  }
  walk(folder, 0)
  return found
}

export function appSpec(
  plugin: { id: string; name: string; folder: string; app?: PluginAppManifest; windows?: PluginWindows; actions?: readonly string[] },
  exists: (p: string) => boolean = existsSync
): AppSpec {
  const declared = plugin.app
  const inside = (p: string): string | undefined => {
    const full = resolve(plugin.folder, p)
    const rel = relative(plugin.folder, full)
    return !rel.startsWith('..') && !/^[a-zA-Z]:/.test(rel) && exists(full) ? full : undefined
  }
  return {
    id: plugin.id,
    name: declared?.name ?? plugin.name,
    iconFile: (declared?.icon && inside(declared.icon)) || inside('icon.png'),
    width: declared?.width,
    height: declared?.height,
    action: declared?.action,
    permissions: declared?.permissions ?? [],
    shortcut: declared?.shortcut,
    declared: !!declared,
    windows: plugin.windows ?? NO_WINDOWS,
    ...(plugin.actions ? { actions: plugin.actions } : {})
  }
}

// ------------------------------------------------------------ installed apps

/** Which of a plugin's windows is its app window: the one that opened as it. */
export interface AppPanelHint {
  tsx?: string
  title?: string
  /** The action that opened it, for plugins that create their window there. */
  action?: string
}

export interface InstalledApp {
  id: string
  name: string
  /** Shortcut files written for it. Only these are ever deleted, and only while they still open this app. */
  shortcuts: string[]
  /** The .ico its shortcuts and window use. */
  icon: string
  iconHash: string
  /** The command its shortcuts run, so they are rewritten when Llama Run moves (another install folder). */
  launch?: string
  /** The AppUserModelID its shortcuts carry, so they are rewritten when it changes. */
  aumid?: string
  granted: PluginAppPermission[]
  /** The keyboard shortcut it declares (used with the "shortcut" permission). */
  shortcut?: string
  panel?: AppPanelHint
  /** The action the user chose to open it with on its plugin page (null: its own window). Wins over the one remembered in `panel`. */
  opener?: string | null
  bounds?: AppBounds
  /** Kept above other windows (with "always_on_top"). */
  pinned?: boolean
  installedAt: number
}

/** What PluginApps does to the world: files, shortcuts and the command shortcuts run. Faked in tests. */
export interface AppDeps {
  files: {
    exists(path: string): boolean
    read(path: string): Buffer | null
    write(path: string, data: Buffer | string): void
    remove(path: string): void
  }
  shell: {
    writeShortcutLink(path: string, operation: 'create' | 'replace', options: ShortcutDetails): boolean
    readShortcutLink(path: string): ShortcutDetails
  }
  /** Where shortcuts go: the Start menu's Programs folder and the desktop. */
  places(): string[]
  /** Where the list of apps and their icons live. */
  dataDir(): string
  /** What a shortcut runs, before --plugin-app. */
  launcher(): { target: string; args: string[] }
  /** An .ico from a plugin's icon file, or null when it can't be read. */
  toIco(file: string): Buffer | null
  /** An .ico of the plugin's initial (see monogram.ts), for plugins without an icon; null when it has no letter. */
  monogram?(name: string, id: string): Buffer | null
  /** Llama Run's own .ico, for plugins with neither an icon nor a letter to draw. */
  defaultIcon(): string
  /** A small PNG (as a data: URL) of an .ico, for the tray and the Plugins page; null when it can't be read. */
  thumbnail?(icoFile: string): string | null
  now(): number
}

/** The app's icon for the screen: a small thumbnail made once per icon (the .ico itself holds every size up to 256px). */
function iconUrl(
  cache: Map<string, { key: string; url: string }>,
  id: string,
  record: InstalledApp,
  deps: Pick<AppDeps, 'files' | 'thumbnail'>
): { icon?: string } {
  const key = `${record.icon}|${record.iconHash}`
  let hit = cache.get(id)
  if (hit?.key !== key) {
    let url = ''
    if (record.iconHash !== 'default') {
      if (deps.thumbnail) url = deps.thumbnail(record.icon) ?? ''
      else {
        const bytes = deps.files.read(record.icon)
        url = bytes ? `data:image/x-icon;base64,${bytes.toString('base64')}` : ''
      }
    }
    hit = { key, url }
    cache.set(id, hit)
  }
  return hit.url ? { icon: hit.url } : {}
}

export class PluginApps extends EventEmitter<{ changed: [string] }> {
  private apps: Record<string, InstalledApp> | null = null
  /** Installed apps' icon thumbnails, by app (remade when its icon changes). */
  private readonly iconUrls = new Map<string, { key: string; url: string }>()

  constructor(private readonly deps: AppDeps) {
    super()
  }

  private get store(): Record<string, InstalledApp> {
    if (!this.apps) {
      const raw = this.deps.files.read(join(this.deps.dataDir(), 'apps.json'))
      try {
        this.apps = raw ? (JSON.parse(raw.toString('utf8')) as Record<string, InstalledApp>) : {}
      } catch {
        this.apps = {}
      }
    }
    return this.apps
  }

  private save(id: string): void {
    this.deps.files.write(join(this.deps.dataDir(), 'apps.json'), JSON.stringify(this.store, null, 2))
    this.emit('changed', id)
  }

  get(id: string): InstalledApp | null {
    return this.store[id] ?? null
  }

  list(): InstalledApp[] {
    return Object.values(this.store)
  }

  /** The arguments its shortcuts (and a pinned taskbar button) run Llama Run with. */
  argsFor(id: string): string[] {
    return [...this.deps.launcher().args, `${APP_ARG}=${id}`]
  }

  /** Writes its shortcuts (Start menu and desktop) and remembers it. Installing again refreshes them. */
  install(spec: AppSpec, granted: PluginAppPermission[]): InstalledApp {
    const existing = this.get(spec.id)
    const record: InstalledApp = {
      ...(existing ?? { shortcuts: [], installedAt: this.deps.now() }),
      id: spec.id,
      name: spec.name,
      icon: '',
      iconHash: '',
      granted: granted.filter((p) => spec.permissions.includes(p)),
      ...(spec.shortcut ? { shortcut: spec.shortcut } : {})
    }
    if (!spec.shortcut) delete record.shortcut
    this.place(record, spec, existing)
    if (!record.shortcuts.length) throw new Error(`Couldn't create shortcuts for ${spec.name}`)
    this.store[spec.id] = record
    this.save(spec.id)
    return record
  }

  /**
   * After an update: a new name or icon rewrites its shortcuts, and permissions it no longer
   * declares are dropped. Does nothing when nothing changed.
   */
  refresh(spec: AppSpec): boolean {
    const record = this.get(spec.id)
    if (!record) return false
    const granted = record.granted.filter((p) => spec.permissions.includes(p))
    const iconHash = this.iconFor(spec).hash
    // Its AppUserModelID too (a profile's ids changed): shortcuts carry it. Records from before kept the plain one.
    const aumidChanged = (record.aumid ?? aumidFor(spec.id, undefined)) !== aumidFor(spec.id)
    const rewrite = record.name !== spec.name || record.iconHash !== iconHash || record.launch !== this.launchFor(spec.id) || aumidChanged
    const changed = rewrite || granted.length !== record.granted.length || record.shortcut !== spec.shortcut
    if (!changed) return false
    const next: InstalledApp = { ...record, name: spec.name, granted }
    if (spec.shortcut) next.shortcut = spec.shortcut
    else delete next.shortcut
    if (rewrite) this.place(next, spec, record)
    this.store[spec.id] = next
    this.save(spec.id)
    return true
  }

  /** Deletes its shortcuts and icon and forgets it. Returns whether it was installed. */
  remove(id: string): boolean {
    const record = this.get(id)
    if (!record) return false
    for (const path of record.shortcuts) this.deleteShortcut(path, id)
    if (record.icon && this.isOurs(record.icon)) this.deps.files.remove(record.icon)
    delete this.store[id]
    this.save(id)
    return true
  }

  /** Sets the app permissions the user allows (only ones it declares). */
  setGranted(id: string, granted: PluginAppPermission[], declared: PluginAppPermission[]): InstalledApp {
    const record = this.get(id)
    if (!record) throw new Error('Not installed as an app')
    record.granted = APP_PERMISSION_IDS.filter((p) => granted.includes(p) && declared.includes(p))
    if (!record.granted.includes('always_on_top')) delete record.pinned
    this.save(id)
    return record
  }

  allows(id: string, permission: PluginAppPermission): boolean {
    return !!this.get(id)?.granted.includes(permission)
  }

  setBounds(id: string, bounds: AppBounds): void {
    const record = this.get(id)
    if (!record) return
    record.bounds = bounds
    this.deps.files.write(join(this.deps.dataDir(), 'apps.json'), JSON.stringify(this.store, null, 2))
  }

  setPinned(id: string, pinned: boolean): void {
    const record = this.get(id)
    if (!record || !record.granted.includes('always_on_top')) return
    record.pinned = pinned
    this.save(id)
  }

  /** The user's own choice of what opens it (null: its own window), which nothing it opens later changes. */
  setOpener(id: string, action: string | null): void {
    const record = this.get(id)
    if (!record || record.opener === action) return
    record.opener = action
    this.save(id)
  }

  /**
   * The action that opens its window: the user's choice, else the one that opened it before, else the one it
   * declares; null for its own window. With `actions` (the plugin's actions now), one an update renamed or
   * removed is skipped, so the next one that still exists is used.
   */
  openerOf(id: string, declared?: string, actions?: readonly string[]): string | null {
    const exists = (a: string | undefined): a is string => !!a && (!actions || actions.includes(a))
    const record = this.get(id)
    if (record?.opener === null) return null
    if (exists(record?.opener ?? undefined)) return record!.opener!
    if (exists(record?.panel?.action)) return record!.panel!.action!
    return exists(declared) ? declared : null
  }

  /** Whether the user chose what opens it on its plugin page (an action or its own window). */
  hasChosenOpener(id: string): boolean {
    return this.get(id)?.opener !== undefined
  }

  /** Remembers which window is the app's, so it opens as the app however it is opened. */
  setPanel(id: string, panel: AppPanelHint): void {
    const record = this.get(id)
    if (!record) return
    const next = { ...record.panel, ...panel }
    if (JSON.stringify(next) === JSON.stringify(record.panel)) return
    record.panel = next
    this.save(id)
  }

  /** Is a window the plugin is opening its app window? (It said so, or it is the one that opened as the app.) */
  isAppPanel(id: string, params: { app?: unknown; tsx?: unknown; title?: unknown }): boolean {
    if (params.app === true) return true
    const hint = this.get(id)?.panel
    if (!hint) return false
    if (hint.tsx) return params.tsx === hint.tsx
    return !!hint.title && params.title === hint.title && params.tsx === undefined
  }

  /** What the plugin page shows about a plugin's app. */
  info(spec: AppSpec): PluginAppInfo | undefined {
    const record = this.get(spec.id)
    // Offered for every plugin that can open a Llama Run window, declared as an app or not.
    if (!spec.declared && !record && !spec.windows.panel) return undefined
    return {
      name: spec.name,
      declared: spec.declared,
      opensWith: (record ? this.openerOf(spec.id, spec.action, spec.actions) : spec.action) ?? undefined,
      installed: !!record,
      permissions: spec.permissions.map((id) => ({ id, ...APP_PERMISSIONS[id] })),
      granted: record?.granted ?? [],
      ...(spec.shortcut ? { shortcut: spec.shortcut } : {}),
      ...(record ? iconUrl(this.iconUrls, spec.id, record, this.deps) : {})
    }
  }

  // ---------------------------------------------------------------- internals

  private isOurs(path: string): boolean {
    const rel = relative(this.deps.dataDir(), path)
    return !!rel && !rel.startsWith('..') && !/^[a-zA-Z]:/.test(rel)
  }

  private launchFor(id: string): string {
    return commandLine(this.deps.launcher().target, this.argsFor(id))
  }

  private iconFor(spec: AppSpec): { bytes: Buffer | null; hash: string } {
    const bytes = (spec.iconFile ? this.deps.toIco(spec.iconFile) : null) ?? this.deps.monogram?.(spec.name, spec.id) ?? null
    return { bytes, hash: bytes ? createHash('sha1').update(bytes).digest('hex').slice(0, 16) : 'default' }
  }

  /** Does the shortcut at `path` still open this app? (So a file someone else put there is never touched.) */
  private opens(path: string, id: string): boolean {
    try {
      // This app in this profile: another profile's shortcut for the same plugin is that profile's.
      const args = parseCommandLine(this.deps.shell.readShortcutLink(path).args ?? '')
      return pluginAppArg(args) === id && profileArg(args) === profileArg(this.argsFor(id))
    } catch {
      return false
    }
  }

  private deleteShortcut(path: string, id: string): void {
    if (this.deps.files.exists(path) && this.opens(path, id)) this.deps.files.remove(path)
  }

  /** Writes the icon and the shortcuts for `record` (renaming old shortcuts of `previous`). */
  private place(record: InstalledApp, spec: AppSpec, previous: InstalledApp | null): void {
    const { bytes, hash } = this.iconFor(spec)
    let icon = this.deps.defaultIcon()
    if (bytes) {
      // A new file name per icon: Windows caches shortcut icons by path.
      icon = join(this.deps.dataDir(), `${spec.id.replace(/[^A-Za-z0-9_-]/g, '_')}-${hash}.ico`)
      if (!this.deps.files.exists(icon)) this.deps.files.write(icon, bytes)
    }
    if (previous?.icon && previous.icon !== icon && this.isOurs(previous.icon)) this.deps.files.remove(previous.icon)
    record.icon = icon
    record.iconHash = hash

    const { target } = this.deps.launcher()
    const args = this.argsFor(spec.id).map(quote).join(' ')
    const base = fileNameFor(spec.name, spec.id)
    const written: string[] = []
    for (const dir of this.deps.places()) {
      const old = previous?.shortcuts.find((p) => dirname(p) === dir)
      const candidates = [join(dir, `${base}.lnk`), join(dir, `${base} (Llama Run).lnk`)]
      // A file of the same name that doesn't open this app belongs to something else: take the next name.
      const path = candidates.find((p) => p === old || !this.deps.files.exists(p) || this.opens(p, spec.id))
      if (!path) continue
      const ok = this.deps.shell.writeShortcutLink(path, this.deps.files.exists(path) ? 'replace' : 'create', {
        target,
        args,
        description: `${spec.name}, a Llama Run app`,
        icon,
        iconIndex: 0,
        appUserModelId: aumidFor(spec.id)
      })
      if (!ok) continue
      written.push(path)
      if (old && old !== path) this.deleteShortcut(old, spec.id)
    }
    // Shortcuts in places no longer used (none today, but never leave strays).
    for (const old of previous?.shortcuts ?? []) if (!written.includes(old) && !this.deps.places().includes(dirname(old))) this.deleteShortcut(old, spec.id)
    record.shortcuts = written
    record.launch = this.launchFor(spec.id)
    record.aumid = aumidFor(spec.id)
  }
}

// ------------------------------------------------------------ the real one

const realDeps: AppDeps = {
  files: {
    exists: existsSync,
    read: (path) => {
      try {
        return readFileSync(path)
      } catch {
        return null
      }
    },
    write: (path, data) => {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, data)
    },
    remove: (path) => rmSync(path, { force: true })
  },
  shell: {
    writeShortcutLink: (path, operation, options) => {
      mkdirSync(dirname(path), { recursive: true })
      return shell.writeShortcutLink(path, operation, options)
    },
    readShortcutLink: (path) => shell.readShortcutLink(path)
  },
  places: () => {
    // For trying apps without touching the real Start menu and desktop.
    const testDir = process.env.LLAMARUN_SHORTCUTS_DIR
    if (testDir) return [join(resolve(testDir), 'Start Menu'), join(resolve(testDir), 'Desktop')]
    return [join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs'), app.getPath('desktop')]
  },
  dataDir: () => userDataPath('PluginApps'),
  launcher: () => {
    const args: string[] = []
    // Running from source (electron .): the app folder comes first, as for the protocol handler.
    const source = process.defaultApp ? sourceAppArg(process.argv) : null
    if (source) args.push(resolve(source))
    if (process.env.LLAMARUN_USER_DATA) args.push(`${PROFILE_ARG}=${resolve(process.env.LLAMARUN_USER_DATA)}`)
    return { target: process.execPath, args }
  },
  toIco: icoFromImage,
  monogram: (name, id) => {
    const letter = monogramLetter(name, id)
    const pixels = letter && monogramBitmap(letter, monogramColour(id), 256)
    if (!pixels) return null
    try {
      const image = nativeImage.createFromBitmap(pixels, { width: 256, height: 256 })
      return encodeIco([16, 24, 32, 48, 64, 256].map((size) => ({ size, png: (size === 256 ? image : image.resize({ width: size, height: size, quality: 'best' })).toPNG() })))
    } catch {
      return null // Llama Run's own icon, rather than no app
    }
  },
  defaultIcon: () => iconPath('icon.ico'),
  thumbnail: (icoFile) => {
    try {
      const image = nativeImage.createFromPath(icoFile)
      return image.isEmpty() ? null : image.resize({ width: 64, height: 64, quality: 'best' }).toDataURL()
    } catch {
      return null
    }
  },
  now: () => Date.now()
}

export const pluginApps = new PluginApps(realDeps)

// ------------------------------------------------------------ shortcut keys and tray icons

/** What the app permissions "shortcut" and "tray" set up while Llama Run runs. Faked in tests. */
export interface ExtrasDeps {
  registerShortcut(accelerator: string, onPress: () => void): boolean
  unregisterShortcut(accelerator: string): void
  addTray(icon: string, name: string, open: () => void, hide: () => void): { destroy(): void }
  /** Sets the jump list of the taskbar button with this AppUserModelID (null clears it). */
  /** Returns false when Windows refused it (it is tried again on the next sync). */
  setJumpList?(aumid: string, tasks: JumpTask[] | null): boolean
  /** What a jump-list task runs, before its arguments. */
  launcher?(): { target: string; args: string[] }
  log(message: string): void
}

/** Keeps each installed app's keyboard shortcut and tray icon in step with what the user allowed. */
export class AppExtras {
  private shortcuts = new Map<string, string>()
  private trays = new Map<string, { icon: string; name: string; handle: { destroy(): void } }>()
  /** The jump list last set for each app, so it is only rewritten when it changes. */
  private jumpLists = new Map<string, string>()

  constructor(
    private readonly apps: PluginApps,
    private readonly deps: ExtrasDeps,
    private readonly open: (id: string) => void,
    /** A plugin's actions (its jump-list tasks). */
    private readonly actionsOf: (id: string) => string[] = () => []
  ) {}

  sync(): void {
    const wanted = new Map(this.apps.list().map((a) => [a.id, a]))
    this.syncJumpLists(wanted)
    for (const [id, accelerator] of this.shortcuts) {
      const a = wanted.get(id)
      if (!a || !a.granted.includes('shortcut') || a.shortcut !== accelerator) {
        this.deps.unregisterShortcut(accelerator)
        this.shortcuts.delete(id)
      }
    }
    for (const [id, tray] of this.trays) {
      const a = wanted.get(id)
      if (!a || !a.granted.includes('tray') || a.icon !== tray.icon || a.name !== tray.name) {
        tray.handle.destroy()
        this.trays.delete(id)
      }
    }
    for (const a of wanted.values()) {
      if (a.granted.includes('shortcut') && a.shortcut && !this.shortcuts.has(a.id)) {
        if (this.deps.registerShortcut(a.shortcut, () => this.open(a.id))) this.shortcuts.set(a.id, a.shortcut)
        else this.deps.log(`${a.name}: ${a.shortcut} is taken by another app`)
      }
      if (a.granted.includes('tray') && !this.trays.has(a.id)) {
        // "Hide this icon" turns the tray permission off (the plugin page can turn it back on).
        const hide = (): void => {
          const now = this.apps.get(a.id)
          if (now) this.apps.setGranted(a.id, now.granted.filter((p) => p !== 'tray'), now.granted)
          this.sync()
        }
        this.trays.set(a.id, { icon: a.icon, name: a.name, handle: this.deps.addTray(a.icon, a.name, () => this.open(a.id), hide) })
      }
    }
  }

  private syncJumpLists(wanted: Map<string, InstalledApp>): void {
    const { setJumpList, launcher } = this.deps
    if (!setJumpList || !launcher) return
    for (const id of [...this.jumpLists.keys()]) {
      if (wanted.has(id)) continue
      if (setJumpList(aumidFor(id), null)) this.jumpLists.delete(id)
    }
    for (const a of wanted.values()) {
      const tasks = jumpTasksFor(a, this.actionsOf(a.id), launcher())
      const key = JSON.stringify(tasks)
      if (this.jumpLists.get(a.id) === key) continue
      // Only a list Windows took is remembered, so a failed one is written again next time.
      // A failed update keeps what last worked, so the next refresh tries again.
      if (setJumpList(aumidFor(a.id), tasks.length ? tasks : null)) this.jumpLists.set(a.id, key)
    }
  }

  stop(): void {
    for (const accelerator of this.shortcuts.values()) this.deps.unregisterShortcut(accelerator)
    for (const tray of this.trays.values()) tray.handle.destroy()
    this.shortcuts.clear()
    this.trays.clear()
  }
}

export const realExtrasDeps = (log: (message: string) => void): ExtrasDeps => ({
  registerShortcut: (accelerator, onPress) => {
    try {
      return globalShortcut.register(accelerator, onPress)
    } catch {
      return false
    }
  },
  unregisterShortcut: (accelerator) => globalShortcut.unregister(accelerator),
  addTray: (icon, name, open, hide) => {
    const tray = new Tray(nativeImage.createFromPath(icon))
    tray.setToolTip(name)
    tray.on('click', open)
    const menu = Menu.buildFromTemplate([
      { label: `Open ${name}`, click: open },
      { type: 'separator' },
      { label: 'Hide this icon', click: hide }
    ])
    tray.on('right-click', () => tray.popUpContextMenu(menu))
    return { destroy: () => tray.destroy() }
  },
  setJumpList: (aumid, tasks) => {
    if (process.platform !== 'win32') return true
    // Electron writes the jump list of the process's AppUserModelID: lend it this app's for the call. All of this is
    // synchronous, so no window is created under the borrowed id.
    const own = LLAMARUN_AUMID
    try {
      app.setAppUserModelId(aumid)
      const result = app.setJumpList(tasks ? [{ type: 'tasks', items: tasks }] : null)
      if (result === 'ok') return true
      log(`jump list for ${aumid}: ${result}`)
      return false
    } catch (err) {
      log(`jump list for ${aumid}: ${(err as Error).message}`)
      return false
    } finally {
      app.setAppUserModelId(own)
    }
  },
  launcher: () => realDeps.launcher(),
  log
})
