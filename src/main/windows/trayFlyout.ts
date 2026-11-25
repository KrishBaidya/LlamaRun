import { BrowserWindow, screen, type Rectangle } from 'electron'
import { baseWebPreferences, hardenNavigation, loadPage, materialOptions } from './load'

const WIDTH = 368
const MIN_HEIGHT = 240
const MAX_HEIGHT = 560
/** Space between the flyout and the taskbar / screen edge. */
const MARGIN = 12

let win: BrowserWindow | null = null
let height = 380
/** The tray icon's bounds when it was last clicked, to place the flyout above it. */
let anchor: Rectangle | null = null
/** Hidden just now by losing focus (the click on the tray icon itself): don't reopen on that click. */
let hiddenAt = 0

function place(): void {
  if (!win || win.isDestroyed()) return
  const point = anchor ? { x: anchor.x + anchor.width / 2, y: anchor.y } : screen.getCursorScreenPoint()
  const area = screen.getDisplayNearestPoint(point).workArea
  const x = Math.round(Math.min(Math.max(point.x - WIDTH / 2, area.x + MARGIN), area.x + area.width - WIDTH - MARGIN))
  // The taskbar is usually at the bottom; a top taskbar puts the flyout under it.
  const below = anchor ? anchor.y < area.y + area.height / 2 : false
  const y = below ? area.y + MARGIN : area.y + area.height - height - MARGIN
  win.setBounds({ x, y, width: WIDTH, height })
}

function create(): BrowserWindow {
  win = new BrowserWindow({
    width: WIDTH,
    height,
    show: false,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    title: 'Llama Run',
    ...materialOptions('acrylic'),
    webPreferences: baseWebPreferences()
  })
  hardenNavigation(win)
  loadPage(win, 'tray')
  win.on('blur', () => {
    if (win?.isVisible()) {
      hiddenAt = Date.now()
      win.hide()
    }
  })
  win.on('closed', () => (win = null))
  return win
}

/**
 * The tray flyout (a click on the tray icon): Ollama and model status, a quick
 * ask box, recent chats, Open and Quit, in the app's glass.
 */
export function toggleTrayFlyout(bounds?: Rectangle): void {
  if (win && !win.isDestroyed() && win.isVisible()) return void win.hide()
  // The click that took focus away from the flyout also lands here: leave it closed.
  if (Date.now() - hiddenAt < 300) return
  anchor = bounds && bounds.width > 0 ? bounds : null
  const w = win && !win.isDestroyed() ? win : create()
  place()
  const show = (): void => {
    place()
    w.show()
    w.focus()
    w.webContents.send('tray:shown')
  }
  if (w.webContents.isLoading()) w.webContents.once('did-finish-load', show)
  else show()
}

export function hideTrayFlyout(): void {
  if (win && !win.isDestroyed()) win.hide()
}

/** The flyout's content changed height; the window follows it. */
export function resizeTrayFlyout(next: number): void {
  if (!Number.isFinite(next)) return
  height = Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, next)))
  place()
}
