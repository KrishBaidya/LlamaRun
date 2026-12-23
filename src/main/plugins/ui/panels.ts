import { existsSync, realpathSync } from 'node:fs'
import { basename, join, normalize, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, ipcMain, Menu, nativeImage, nativeTheme, net, screen, session, shell, systemPreferences, type WebContents } from 'electron'
import type { PluginViewAppState, PluginViewInit, UiNode } from '@shared/types'
import { localeArguments } from '../../locale'
import { iconPath, userDataPath } from '../../paths'
import { appearance, chromeOptions, materialOptions, trackThemeForTitlebar } from '../../windows/load'
import { aumidFor, commandLine, driftOf, fitBounds, pluginApps, withoutDrift, type AppBounds, type AppPanelHint } from '../apps'
import { compilePanel, PanelCompileError, type CompiledPanel } from './compile'
import { badgeBitmap, badgeText } from '../monogram'
import { panelCsp } from './csp'
import { PANEL_SCHEME } from './panelScheme'
import { addViewed, viewerResponse } from './viewer'
import { opensAsDocument } from '../permissions'

const ORIGIN = `${PANEL_SCHEME}://view`

export interface PanelPlugin {
  id: string
  name: string
  folder: string
  panels: Record<string, string>
}

interface PanelEntry {
  plugin: PanelPlugin
  viewId: string
  title: string
  win: BrowserWindow
  tree?: UiNode
  tsx?: string
  state?: Record<string, unknown>
  error?: string
  /** This is the installed app's window: its own taskbar icon, remembered bounds. */
  app?: boolean
  /** The plugin action that opened it, if one did (so an app can open it again). */
  openedBy?: string
  /** The host took it for the app's window (it said so, or opened as the app) before the app was installed. */
  candidate?: boolean
  /** Stops saving its bounds (when it stops being the app's window). */
  untrack?: () => void
  /** How much bigger Windows made it than asked (its frame), taken off saved bounds so they don't creep. */
  drift?: AppBounds
  /** Settles once its TSX panel is compiled, or has failed to. */
  compiling?: Promise<void>
}

type EventSender = (pluginId: string, viewId: string, event: string, payload: unknown, handler?: string) => Promise<unknown>

/** What a panel window's app menu does, supplied by the plugin host. */
export interface PanelAppActions {
  install(pluginId: string, hint: AppPanelHint): Promise<void>
  remove(pluginId: string): Promise<void>
  openPluginPage(pluginId: string): void
  notify(pluginId: string, title: string, body: string): void
}

export interface OpenPanelOptions {
  /** It opens as the app's window (when the app is installed). */
  app?: boolean
  /** The size the app asks for, used until the user moves or resizes it. */
  appSize?: { width?: number; height?: number }
  openedBy?: string
}

const panels = new Map<string, PanelEntry>()
const byContents = new Map<number, PanelEntry>()
const compiled = new Map<string, Map<string, CompiledPanel>>()
const sessionsReady = new Set<string>()
/** Bumped whenever a plugin's files change, so a compile that started before is thrown away. */
const generation = new Map<string, number>()
/** Windows showing plugin content: app-wide broadcasts skip them. */
export const pluginWindows = new WeakSet<BrowserWindow>()
let sendEvent: EventSender = async () => null

const key = (pluginId: string, viewId: string): string => `${pluginId}\u0000${viewId}`
/**
 * Each plugin's own browser storage, under the name every release has used, so what its panels
 * saved stays theirs. Two ids that would share one (`notes.pro` and `notes_pro`; `Notes` and
 * `notes`, as Electron lowercases the folder a partition is stored in) also share a data folder,
 * so they can't be installed together (checkPluginId), and of two installed before that, only
 * the first runs.
 */
export const partitionFor = (pluginId: string): string => `persist:llamarun-plugin-${pluginId.replace(/[^A-Za-z0-9_-]/g, '_')}`

function devServer(): string | undefined {
  return !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined
}

function shellUrl(): string {
  const dev = devServer()
  return dev ? `${dev}/plugin-view.html` : `${ORIGIN}/plugin-view.html`
}

/** A session per plugin: its own storage, only our scheme, and no network at all. */
function pluginSession(pluginId: string): Electron.Session {
  const partition = partitionFor(pluginId)
  const ses = session.fromPartition(partition)
  if (sessionsReady.has(partition)) return ses
  sessionsReady.add(partition)

  const rendererDir = join(__dirname, '../renderer')
  ses.protocol.handle(PANEL_SCHEME, async (request) => {
    const url = new URL(request.url)
    if (url.host !== 'view') return new Response('not found', { status: 404 })
    // A file open in the viewer (showFile).
    const shown = /^\/~file\/([0-9a-f-]{36})(\/|$)/.exec(url.pathname)
    if (shown) return viewerResponse(pluginId, shown[1])
    const bundle = /^\/~panel\/([A-Za-z_][A-Za-z0-9_]*)\.(js|css)$/.exec(url.pathname)
    if (bundle) {
      const code = compiled.get(pluginId)?.get(bundle[1])
      if (!code) return new Response('not found', { status: 404 })
      return new Response(bundle[2] === 'js' ? code.js : code.css, {
        headers: { 'content-type': bundle[2] === 'js' ? 'text/javascript' : 'text/css', 'cache-control': 'no-store' }
      })
    }
    // The panel page itself and its assets, from the built renderer.
    const file = normalize(join(rendererDir, decodeURIComponent(url.pathname)))
    const rel = relative(rendererDir, file)
    if (rel.startsWith('..') || rel.startsWith(sep) || !existsSync(file)) return new Response('not found', { status: 404 })
    const response = await net.fetch(pathToFileURL(file).toString())
    const headers = new Headers(response.headers)
    if (file.endsWith('.html')) headers.set('content-security-policy', panelCsp(false))
    return new Response(response.body, { status: response.status, headers })
  })

  const dev = devServer()
  const devOrigin = dev ? new URL(dev).host : null
  ses.webRequest.onBeforeRequest((details, callback) => {
    const url = details.url
    const ok =
      url.startsWith(`${PANEL_SCHEME}:`) ||
      url.startsWith('data:') ||
      url.startsWith('blob:') ||
      url.startsWith('devtools:') ||
      (devOrigin !== null && /^(https?|wss?):/.test(url) && new URL(url).host === devOrigin)
    callback({ cancel: !ok })
  })
  // In development Vite serves the page: it gets the same policy the packaged app sends.
  if (devOrigin !== null) {
    ses.webRequest.onHeadersReceived((details, callback) => {
      const headers = { ...details.responseHeaders }
      if (details.resourceType === 'mainFrame') headers['Content-Security-Policy'] = [panelCsp(true)]
      callback({ responseHeaders: headers })
    })
  }
  // Everything that bypasses the request filter (WebRTC's TCP fallback, DNS prefetch and
  // preconnect) meets a proxy that isn't there. Our scheme doesn't use a proxy, and in
  // development the Vite server is on loopback, which Chromium doesn't proxy unless told to.
  void ses.setProxy({
    mode: 'fixed_servers',
    proxyRules: 'http://127.0.0.1:9',
    proxyBypassRules: devOrigin !== null ? '' : '<-loopback>'
  })
  // Only pointer lock (games and 3D views capture the mouse; it needs a click and Esc always
  // releases it). Nothing that reaches devices, files, notifications or the clipboard.
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === 'pointerLock'))
  ses.setPermissionCheckHandler((_wc, permission) => permission === 'pointerLock')
  return ses
}

/**
 * LlamaRun's viewer: a file a plugin shows (app.show_file), or opens without the "network"
 * permission, in a window on the plugin's own session, which can't reach the internet. No
 * JavaScript and no preload. The menu, which the file can't touch, opens it in its own app
 * (a document, not a program) or shows it in its folder, for the user to choose.
 */
export function showFile(plugin: { id: string; name: string }, file: string): void {
  const { token, release } = addViewed(plugin.id, file)
  const win = new BrowserWindow({
    width: 900,
    height: 700,
    show: false,
    title: `${basename(file)} (${plugin.name})`,
    icon: iconPath(),
    autoHideMenuBar: false,
    webPreferences: {
      session: pluginSession(plugin.id),
      javascript: false,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      plugins: false,
      spellcheck: false,
      navigateOnDragDrop: false,
      safeDialogs: true
    }
  })
  // Only while it's still the file that was shown (not something swapped in behind a link since).
  const same = (): boolean => {
    try {
      return realpathSync.native(file) === file
    } catch {
      return false
    }
  }
  win.setMenu(
    Menu.buildFromTemplate([
      ...(opensAsDocument(file) ? [{ label: 'Open in default app', click: () => void (same() && shell.openPath(file)) }] : []),
      { label: 'Show in folder', click: () => same() && shell.showItemInFolder(file) }
    ])
  )
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.once('ready-to-show', () => win.show())
  win.on('closed', release)
  void win.loadURL(`${ORIGIN}/~file/${token}/${encodeURIComponent(basename(file))}`)
}

async function compileFor(entry: PanelEntry): Promise<void> {
  const name = entry.tsx!
  const file = entry.plugin.panels[name]
  if (!file) {
    const known = Object.keys(entry.plugin.panels)
    throw new PanelCompileError(
      `No panel named "${name}". Register it in plugin.json: "ui": {"panels": {"${name}": "ui/${name}.tsx"}}${known.length ? ` (known: ${known.join(', ')})` : ''}`
    )
  }
  const started = generation.get(entry.plugin.id) ?? 0
  const result = await compilePanel(entry.plugin.folder, file, userDataPath('PluginUi', entry.plugin.id), { dev: !app.isPackaged, revision: started })
  // The plugin changed while this compiled: the newer compile's bundle is the one to serve.
  if ((generation.get(entry.plugin.id) ?? 0) !== started) return
  const forPlugin = compiled.get(entry.plugin.id) ?? new Map<string, CompiledPanel>()
  forPlugin.set(name, result)
  compiled.set(entry.plugin.id, forPlugin)
}

/** Compiles the entry's TSX panel, if it has one. What went wrong is shown in the window. */
async function compile(entry: PanelEntry): Promise<void> {
  if (!entry.tsx) return
  entry.error = undefined
  try {
    await compileFor(entry)
  } catch (err) {
    entry.error = (err as Error).message
  }
}

function appStateFor(entry: PanelEntry): PluginViewAppState {
  const record = pluginApps.get(entry.plugin.id)
  const canPin = !!entry.app && !!record?.granted.includes('always_on_top')
  return { installed: !!record, isApp: !!entry.app, pinned: canPin && !!record?.pinned, canPin }
}

function initFor(entry: PanelEntry): PluginViewInit {
  return {
    viewId: entry.viewId,
    pluginId: entry.plugin.id,
    pluginName: entry.plugin.name,
    title: entry.title,
    tree: entry.tree,
    bundle: entry.tsx && !entry.error ? `${ORIGIN}/~panel/${entry.tsx}.js` : undefined,
    stylesheet: entry.tsx && !entry.error ? `${ORIGIN}/~panel/${entry.tsx}.css` : undefined,
    state: entry.state,
    appearance: appearance(),
    error: entry.error,
    app: appStateFor(entry)
  }
}

/** The app's window title: its own name, as its shortcut shows it. */
function windowTitle(entry: { title: string; plugin: PanelPlugin; app?: boolean }): string {
  const name = entry.app ? pluginApps.get(entry.plugin.id)?.name ?? entry.plugin.name : entry.plugin.name
  return entry.title === name ? name : `${entry.title} - ${name}`
}

/** Gives a window the app's identity: its AppUserModelID, icon, pin and remembered bounds. */
function dressAsApp(entry: PanelEntry): void {
  const record = pluginApps.get(entry.plugin.id)
  const win = entry.win
  if (!record || win.isDestroyed()) return
  entry.app = true
  if (process.platform === 'win32') {
    win.setAppDetails({
      appId: aumidFor(record.id),
      appIconPath: record.icon,
      appIconIndex: 0,
      relaunchCommand: commandLine(process.execPath, pluginApps.argsFor(record.id)),
      relaunchDisplayName: record.name
    })
  }
  const icon = nativeImage.createFromPath(record.icon)
  if (!icon.isEmpty()) win.setIcon(icon)
  win.setAlwaysOnTop(!!record.pinned && record.granted.includes('always_on_top'))
  win.setTitle(windowTitle(entry))
  pluginApps.setPanel(record.id, { tsx: entry.tsx, title: entry.tsx ? undefined : entry.title, ...(entry.openedBy ? { action: entry.openedBy } : {}) })

  entry.untrack?.()
  let timer: NodeJS.Timeout | null = null
  const save = (): void => {
    if (timer) clearTimeout(timer)
    timer = null
    if (win.isDestroyed() || win.isMinimized()) return
    pluginApps.setBounds(record.id, { ...withoutDrift(win.getNormalBounds(), entry.drift), maximized: win.isMaximized() })
  }
  const later = (): void => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(save, 400)
  }
  // Looking at the app clears its badge, but not the focus it gets as it opens: a count set while it was closed
  // shows on its new taskbar button until the user comes back to it (or the plugin clears it).
  // Only the first focus within 1.5s of opening is the window's own; anything later is the user.
  let firstFocusBy = win.isVisible() ? 0 : Date.now() + 1500
  const shown = (): void => {
    firstFocusBy = Date.now() + 1500
    // The taskbar button exists only now.
    setImmediate(() => showBadge(entry))
  }
  const seen = (): void => {
    const opening = Date.now() < firstFocusBy
    firstFocusBy = 0
    if (opening) return
    if (!badges.has(record.id)) return
    badges.delete(record.id)
    showBadge(entry)
  }
  win.on('move', later)
  win.on('resize', later)
  win.on('close', save)
  win.on('focus', seen)
  win.on('show', shown)
  showBadge(entry)
  entry.untrack = () => {
    if (timer) clearTimeout(timer)
    win.off('move', later)
    win.off('resize', later)
    win.off('close', save)
    win.off('focus', seen)
    win.off('show', shown)
  }
}

/** Back to an ordinary Llama Run window (its app was removed). */
function undressApp(entry: PanelEntry): void {
  entry.untrack?.()
  entry.untrack = undefined
  entry.app = false
  if (entry.win.isDestroyed()) return
  if (process.platform === 'win32') {
    entry.win.setAppDetails({ appId: 'com.krishbaidya.llamarun', appIconPath: iconPath('icon.ico'), appIconIndex: 0, relaunchCommand: '', relaunchDisplayName: '' })
  }
  entry.win.setAlwaysOnTop(false)
  entry.win.setTitle(windowTitle(entry))
  if (process.platform === 'win32') entry.win.setOverlayIcon(null, '')
  badges.delete(entry.plugin.id)
}

/** After the app was installed, removed or its permissions changed: update its open windows. */
export function refreshAppWindows(pluginId: string, hint?: { viewId: string }): void {
  const installed = !!pluginApps.get(pluginId)
  for (const entry of panels.values()) {
    if (entry.plugin.id !== pluginId) continue
    if (installed && (entry.app || entry.candidate || entry.viewId === hint?.viewId)) dressAsApp(entry)
    else if (!installed && entry.app) undressApp(entry)
    send(entry, 'pluginView:app', appStateFor(entry))
  }
}

/** Whether the plugin's app window is open (so it can come back after the plugin restarts). */
export function appWindowOpen(pluginId: string): boolean {
  return [...panels.values()].some((e) => e.plugin.id === pluginId && e.app && !e.win.isDestroyed())
}

/** Each app's taskbar badge count (ui.badge), kept until its window gets focus, so it shows once the window opens. */
const badges = new Map<string, number>()

// Notifications turned off or the app removed (its window open or not): its badge goes.
pluginApps.on('changed', (id) => {
  if (pluginApps.allows(id, 'notifications') || !badges.delete(id)) return
  for (const e of panels.values()) if (e.plugin.id === id && e.app) showBadge(e)
})

function showBadge(entry: PanelEntry): void {
  if (process.platform !== 'win32' || entry.win.isDestroyed()) return
  // Checked again as it is drawn: only while the user lets the app notify.
  const count = pluginApps.allows(entry.plugin.id, 'notifications') ? badges.get(entry.plugin.id) ?? 0 : 0
  const pixels = count > 0 ? badgeBitmap(count, 32) : null
  if (!pixels) {
    entry.win.setOverlayIcon(null, '')
    return
  }
  const image = nativeImage.createFromBitmap(pixels, { width: 32, height: 32 })
  entry.win.setOverlayIcon(image, `${badgeText(count)} new`)
}

/** Sets an app's taskbar badge (0 clears it). Shown on its app window's taskbar button. */
export function setAppBadge(pluginId: string, count: number): void {
  const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
  // The user is looking at the app already: nothing to flag.
  const looking = [...panels.values()].some((e) => e.plugin.id === pluginId && e.app && !e.win.isDestroyed() && e.win.isFocused())
  if (n && !looking) badges.set(pluginId, n)
  else badges.delete(pluginId)
  for (const e of panels.values()) if (e.plugin.id === pluginId && e.app) showBadge(e)
}

/** Brings the plugin's open app window to the front (restoring it if minimized). Returns whether there was one. */
export function focusAppWindow(pluginId: string, openedBy?: string | null): boolean {
  // With `openedBy`: only a window opened that way (null: not by an action) counts.
  const entry = [...panels.values()].find((e) => e.plugin.id === pluginId && e.app && !e.win.isDestroyed() && (openedBy === undefined || (e.openedBy ?? null) === openedBy))
  if (!entry) return false
  if (entry.win.isMinimized()) entry.win.restore()
  entry.win.show()
  entry.win.focus()
  return true
}

export async function openPanel(plugin: PanelPlugin, params: Record<string, unknown>, options: OpenPanelOptions = {}): Promise<void> {
  const viewId = String(params.id ?? '')
  const existing = panels.get(key(plugin.id, viewId))
  const title = String(params.title ?? plugin.name).slice(0, 200)
  const asApp = !!options.app && !!pluginApps.get(plugin.id)
  if (existing && !existing.win.isDestroyed()) {
    existing.title = title
    if (options.app) existing.candidate = true
    if (asApp && !existing.app) dressAsApp(existing)
    existing.win.setTitle(windowTitle(existing))
    if (existing.win.isMinimized()) existing.win.restore()
    existing.win.show()
    existing.win.focus()
    return
  }

  let width = Math.max(280, Math.min(1600, Number(params.width) || 480))
  let height = Math.max(200, Math.min(1200, Number(params.height) || 560))
  let place: { x?: number; y?: number; maximized?: boolean } = {}
  if (asApp) {
    const fit = fitBounds(
      pluginApps.get(plugin.id)?.bounds,
      screen.getAllDisplays().map((d) => d.workArea),
      { width: options.appSize?.width ?? width, height: options.appSize?.height ?? height }
    )
    ;({ width, height } = fit)
    place = { x: fit.x, y: fit.y, maximized: fit.maximized }
  }
  const win = new BrowserWindow({
    width,
    height,
    ...(place.x !== undefined && place.y !== undefined ? { x: place.x, y: place.y } : {}),
    minWidth: 260,
    minHeight: 180,
    show: false,
    title: windowTitle({ title, plugin, app: asApp }),
    ...chromeOptions(),
    ...materialOptions('mica'),
    webPreferences: {
      session: pluginSession(plugin.id),
      preload: join(__dirname, '../preload/pluginView.js'),
      additionalArguments: localeArguments(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: true,
      navigateOnDragDrop: false,
      safeDialogs: true
    }
  })
  pluginWindows.add(win)
  trackThemeForTitlebar(win)
  // WebRTC doesn't go through the request filter or the CSP: no UDP of its own, and any TCP
  // goes through the session's dead proxy.
  win.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  win.webContents.on('will-attach-webview', (e) => e.preventDefault())
  // A page that objects to closing (an editor with unsaved text) closes anyway: it never holds up quitting.
  win.webContents.on('will-prevent-unload', (e) => e.preventDefault())

  const entry: PanelEntry = {
    plugin,
    viewId,
    title,
    win,
    tree: params.tree as UiNode | undefined,
    tsx: typeof params.tsx === 'string' ? params.tsx : undefined,
    state: (params.state as Record<string, unknown>) ?? {},
    ...(options.openedBy ? { openedBy: options.openedBy } : {}),
    ...(options.app ? { candidate: true } : {}),
    ...(asApp ? { drift: driftOf({ x: place.x, y: place.y, width, height }, win.getBounds()) } : {})
  }
  panels.set(key(plugin.id, viewId), entry)
  byContents.set(win.webContents.id, entry)
  const contentsId = win.webContents.id
  if (asApp) dressAsApp(entry)
  win.once('ready-to-show', () => {
    if (place.maximized) win.maximize()
    win.show()
  })
  win.on('closed', () => {
    entry.untrack?.()
    byContents.delete(contentsId)
    if (panels.get(key(plugin.id, viewId)) === entry) {
      panels.delete(key(plugin.id, viewId))
      void sendEvent(plugin.id, viewId, '$closed', null).catch(() => {})
    }
  })

  // The page loads while the panel compiles (or its cached bundle is checked); its init call waits for the bundle.
  entry.compiling = compile(entry)
  await Promise.all([entry.compiling, win.loadURL(shellUrl())])
}

function send(entry: PanelEntry | undefined, channel: string, payload: unknown): void {
  if (entry && !entry.win.isDestroyed()) entry.win.webContents.send(channel, payload)
}

export function renderPanel(pluginId: string, viewId: string, tree: UiNode): void {
  const entry = panels.get(key(pluginId, viewId))
  if (!entry) return
  entry.tree = tree
  send(entry, 'pluginView:tree', tree)
}

export function setPanelState(pluginId: string, viewId: string, state: Record<string, unknown>): void {
  const entry = panels.get(key(pluginId, viewId))
  if (!entry) return
  entry.state = state
  send(entry, 'pluginView:state', state)
}

export function setPanelTitle(pluginId: string, viewId: string, title: string): void {
  const entry = panels.get(key(pluginId, viewId))
  if (!entry || entry.win.isDestroyed()) return
  entry.title = title
  entry.win.setTitle(windowTitle(entry))
  send(entry, 'pluginView:title', title)
}

/** Keeps the app's window above others, or stops (only with the always_on_top app permission). */
export function setPanelOnTop(pluginId: string, viewId: string, on: boolean): void {
  const entry = panels.get(key(pluginId, viewId))
  if (entry) pinWindow(entry, on)
}

function pinWindow(entry: PanelEntry, on: boolean): void {
  if (!entry.app || !pluginApps.allows(entry.plugin.id, 'always_on_top')) {
    throw new Error(`${entry.plugin.name} needs the "always_on_top" app permission, and to be open as its installed app`)
  }
  pluginApps.setPinned(entry.plugin.id, on)
  if (!entry.win.isDestroyed()) entry.win.setAlwaysOnTop(on)
  send(entry, 'pluginView:app', appStateFor(entry))
}

export function closePanel(pluginId: string, viewId: string): void {
  const entry = panels.get(key(pluginId, viewId))
  if (!entry) return
  panels.delete(key(pluginId, viewId)) // closed by the plugin: don't echo $closed back
  if (!entry.win.isDestroyed()) entry.win.close()
}

export function closePluginPanels(pluginId: string): void {
  compiled.delete(pluginId)
  generation.set(pluginId, (generation.get(pluginId) ?? 0) + 1)
  for (const entry of [...panels.values()]) if (entry.plugin.id === pluginId) closePanel(pluginId, entry.viewId)
}

/** Recompile a plugin's open TSX panels and reload them (dev-linked plugins, on file change). */
export async function reloadPluginPanels(pluginId: string, plugin?: PanelPlugin): Promise<void> {
  compiled.delete(pluginId)
  generation.set(pluginId, (generation.get(pluginId) ?? 0) + 1)
  for (const entry of panels.values()) {
    if (entry.plugin.id !== pluginId || !entry.tsx) continue
    if (plugin) entry.plugin = plugin
    await compile(entry)
    if (!entry.win.isDestroyed()) entry.win.webContents.reload()
  }
}

function entryFor(sender: WebContents): PanelEntry {
  const entry = byContents.get(sender.id)
  if (!entry) throw new Error('not a plugin panel')
  return entry
}

/**
 * The window's app menu. It is a native menu so that only the user can pick "Install as app": the panel's own
 * code can open the menu (it shares the page with the title bar) but can't click it.
 */
function appMenu(entry: PanelEntry, actions: PanelAppActions, x: number, y: number): void {
  const pluginId = entry.plugin.id
  const record = pluginApps.get(pluginId)
  const fail = (err: unknown): void => console.warn(`[apps] ${(err as Error).message}`)
  const items: Electron.MenuItemConstructorOptions[] = record
    ? [
        ...(entry.app && record.granted.includes('always_on_top')
          ? [{ label: 'Keep on top', type: 'checkbox' as const, checked: !!record.pinned, click: () => pinWindow(entry, !record.pinned) }, { type: 'separator' as const }]
          : []),
        { label: `App settings…`, click: () => actions.openPluginPage(pluginId) },
        { label: 'Remove app', click: () => void actions.remove(pluginId).catch(fail) }
      ]
    : [
        {
          label: 'Install as app',
          sublabel: 'Start menu and desktop',
          click: () =>
            void actions
              .install(pluginId, { tsx: entry.tsx, title: entry.tsx ? undefined : entry.title, ...(entry.openedBy ? { action: entry.openedBy } : {}) })
              .then(() => refreshAppWindows(pluginId, { viewId: entry.viewId }))
              .catch(fail)
        },
        { label: 'Plugin settings…', click: () => actions.openPluginPage(pluginId) }
      ]
  if (entry.win.isDestroyed()) return
  Menu.buildFromTemplate(items).popup({ window: entry.win, x: Math.round(x), y: Math.round(y) })
}

/** IPC for panel pages (see src/preload/pluginView.ts). Every message is tied to the panel that sent it. */
export function registerPanelIpc(onEvent: EventSender, actions: PanelAppActions): void {
  sendEvent = onEvent
  ipcMain.handle('pluginView:appMenu', (e, x: unknown, y: unknown) => appMenu(entryFor(e.sender), actions, Number(x) || 0, Number(y) || 0))
  ipcMain.handle('pluginView:setAlwaysOnTop', (e, on: unknown) => pinWindow(entryFor(e.sender), on === true))
  ipcMain.handle('pluginView:notify', (e, title: unknown, body: unknown) => {
    const entry = entryFor(e.sender)
    if (!entry.app || !pluginApps.allows(entry.plugin.id, 'notifications')) {
      throw new Error(`${entry.plugin.name} needs the "notifications" app permission, and to be open as its installed app`)
    }
    actions.notify(entry.plugin.id, String(title ?? '').slice(0, 200), String(body ?? '').slice(0, 1000))
  })
  ipcMain.handle('pluginView:init', async (e) => {
    const entry = entryFor(e.sender)
    // The theme goes ahead, for the spinner shown while the panel compiles.
    send(entry, 'pluginView:appearance', appearance())
    await entry.compiling
    return initFor(entry)
  })
  ipcMain.handle('pluginView:event', (e, event: unknown, payload: unknown, handler: unknown) => {
    const entry = entryFor(e.sender)
    if (typeof event !== 'string' || !event || (event.startsWith('$') && event !== '$callback')) {
      throw new Error('invalid event name')
    }
    return sendEvent(entry.plugin.id, entry.viewId, event, payload ?? null, typeof handler === 'string' ? handler : undefined)
  })
  ipcMain.handle('pluginView:close', (e) => {
    const entry = entryFor(e.sender)
    if (!entry.win.isDestroyed()) entry.win.close()
  })
  ipcMain.handle('pluginView:setTitle', (e, title: unknown) => {
    const entry = entryFor(e.sender)
    setPanelTitle(entry.plugin.id, entry.viewId, String(title ?? '').slice(0, 200))
  })

  const pushAppearance = (): void => {
    const info = appearance()
    for (const entry of panels.values()) send(entry, 'pluginView:appearance', info)
  }
  nativeTheme.on('updated', pushAppearance)
  if (process.platform === 'win32') systemPreferences.on('accent-color-changed', pushAppearance)
}
