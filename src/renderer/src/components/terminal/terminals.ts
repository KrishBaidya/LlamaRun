import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Terminal, type ITheme } from '@xterm/xterm'
import type { TerminalData, TerminalExit, TerminalInfo } from '@shared/terminal'
import { api } from '@/hooks/use-llamarun'

/**
 * The chat window's terminals: one per chat, each the user's own shell (src/main/terminal). They
 * live here, outside React, so a shell keeps running and keeps its screen while its chat isn't shown,
 * the panel is closed or another tab is open. They end when the window closes, the chat is deleted or
 * the user restarts them.
 */

export type TerminalStatus =
  | { kind: 'idle' }
  | { kind: 'starting' }
  | { kind: 'running'; info: TerminalInfo }
  | { kind: 'exited'; info: TerminalInfo; code: number }
  | { kind: 'failed'; error: string }

/** The terminal of the chat not sent yet: it becomes that chat's (adoptDraftTerminal). */
export const DRAFT = 'draft'

const FONT = '"Cascadia Mono", "Cascadia Code", Consolas, Menlo, "SF Mono", "Geist Mono Variable", ui-monospace, monospace'

// ------------------------------------------------------------------ colors

/** The palettes for light and dark glass; Windows' and the app's tones, readable on either. */
const ANSI_LIGHT: ITheme = {
  black: '#1b2930',
  red: '#c4314b',
  green: '#2f7d4a',
  yellow: '#9a5b13',
  blue: '#3555c2',
  magenta: '#8b3fb0',
  cyan: '#1d7a83',
  white: '#6b7a82',
  brightBlack: '#56656d',
  brightRed: '#d0566a',
  brightGreen: '#3a9460',
  brightYellow: '#b06d1c',
  brightBlue: '#4f6fd8',
  brightMagenta: '#a15cc4',
  brightCyan: '#2a8f99',
  brightWhite: '#8d9aa0'
}

const ANSI_DARK: ITheme = {
  black: '#3a464c',
  red: '#ff7a8a',
  green: '#6fcf97',
  yellow: '#f2bd6b',
  blue: '#8fb0ff',
  magenta: '#d09cf0',
  cyan: '#7fd4d9',
  white: '#c9d4d8',
  brightBlack: '#6b7b83',
  brightRed: '#ff9aa6',
  brightGreen: '#8fe0b0',
  brightYellow: '#f7d08f',
  brightBlue: '#adc6ff',
  brightMagenta: '#e0b8f5',
  brightCyan: '#a3e4e8',
  brightWhite: '#f3f7f8'
}

let paint: CanvasRenderingContext2D | null | undefined

/** A theme color as r, g, b (any CSS color the variable holds), or null. */
function rgbOf(variable: string): [number, number, number] | null {
  const value = getComputedStyle(document.documentElement).getPropertyValue(variable).trim()
  paint ??= document.createElement('canvas').getContext('2d')
  if (!value || !paint) return null
  paint.fillStyle = '#000001'
  paint.fillStyle = value
  const color = String(paint.fillStyle)
  if (color === '#000001') return null
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color)
  if (hex) return [parseInt(hex[1], 16), parseInt(hex[2], 16), parseInt(hex[3], 16)]
  const rgb = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(color)
  return rgb ? [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])] : null
}

const css = (rgb: [number, number, number] | null, alpha = 1, fallback = 'transparent'): string =>
  rgb ? `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})` : fallback

/**
 * The app's colors: its text and accent, on the panel's glass. The background is see-through, with the
 * glass's own color underneath so xterm keeps every color readable against it (minimumContrastRatio).
 */
function theme(): ITheme {
  const dark = document.documentElement.classList.contains('dark')
  const glass = rgbOf('--glass-solid') ?? (dark ? [21, 28, 32] : [251, 252, 253])
  const text = rgbOf('--foreground')
  const accent = rgbOf('--primary')
  return {
    ...(dark ? ANSI_DARK : ANSI_LIGHT),
    background: css(glass, 0),
    foreground: css(text, 1, dark ? '#e3ecef' : '#1b2930'),
    cursor: css(accent, 1, dark ? '#f1b6c5' : '#6f3271'),
    cursorAccent: css(glass),
    selectionBackground: css(accent, dark ? 0.32 : 0.22),
    scrollbarSliderBackground: css(text, 0.16),
    scrollbarSliderHoverBackground: css(text, 0.28),
    scrollbarSliderActiveBackground: css(text, 0.36)
  }
}

// ------------------------------------------------------------------ sessions

const sessions = new Map<string, Session>()
/** By main's terminal id, for its output and exit. */
const running = new Map<string, Session>()
/** Output for a terminal whose start hasn't answered yet (it can come first). */
const early = new Map<string, string[]>()
/** Terminals this window ended: output still on its way from them is dropped. */
const ended = new Set<string>()

class Session {
  readonly element = document.createElement('div')
  readonly term: Terminal
  private readonly fit = new FitAddon()
  private status: TerminalStatus = { kind: 'idle' }
  private id: string | null = null
  private opened = false
  private disposed = false
  private host: HTMLElement | null = null
  private observer: ResizeObserver | null = null
  private fitting = 0
  private readonly listeners = new Set<() => void>()
  /** The folder a (re)start begins in: the chat's project folder, as the panel last said. */
  folder: string | undefined

  constructor(public key: string) {
    this.element.className = 'llamarun-terminal h-full w-full'
    this.term = new Terminal({
      allowTransparency: true,
      cursorBlink: true,
      fontFamily: FONT,
      fontSize: 12.5,
      lineHeight: 1.15,
      minimumContrastRatio: 4.5,
      scrollback: 10_000,
      theme: theme()
    })
    this.term.loadAddon(this.fit)
    this.term.loadAddon(new WebLinksAddon((event, uri) => {
      event.preventDefault()
      void api.app.openExternal(uri)
    }))
    this.term.onData((data) => {
      if (this.status.kind === 'running' && this.id) void api.terminal.write(this.id, data)
      // Ended: Enter starts a new shell.
      else if (this.status.kind === 'exited' && data === '\r') this.restart()
    })
    this.term.onResize(({ cols, rows }) => {
      if (this.status.kind === 'running' && this.id) void api.terminal.resize(this.id, cols, rows)
    })
    this.term.attachCustomKeyEventHandler((e) => this.onKey(e))
  }

  // -- the panel shows it

  /** Into the panel: the first time, it opens and its shell starts. */
  attach(host: HTMLElement): void {
    if (this.disposed) return
    this.host = host
    host.appendChild(this.element)
    if (!this.opened) {
      this.opened = true
      this.term.open(this.element)
      const input = this.term.textarea
      input?.addEventListener('focus', () => this.focused(true))
      input?.addEventListener('blur', () => this.focused(false))
      this.element.addEventListener('contextmenu', (e) => this.rightClick(e))
    }
    this.observer = new ResizeObserver(() => this.fitSoon())
    this.observer.observe(host)
    this.fitNow()
    if (this.status.kind === 'idle') void this.start()
  }

  detach(): void {
    this.observer?.disconnect()
    this.observer = null
    cancelAnimationFrame(this.fitting)
    if (this.host && this.element.parentElement === this.host) this.element.remove()
    this.host = null
    // It took the keyboard with it.
    this.focused(false)
  }

  focus(): void {
    this.term.focus()
  }

  clear(): void {
    this.term.clear()
  }

  /** A new shell, in the chat's project folder as it is now. */
  restart(): void {
    if (this.status.kind === 'starting') return
    this.end()
    this.term.reset()
    void this.start()
  }

  /** The chat was deleted, or Llama Run ended it. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.end()
    this.detach()
    this.term.dispose()
    if (sessions.get(this.key) === this) sessions.delete(this.key)
  }

  // -- what React reads

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  readonly snapshot = (): TerminalStatus => this.status

  // -- its shell

  get chatId(): string | null {
    return this.key === DRAFT ? null : this.key
  }

  /** The draft's first message made this chat: deleting the chat now ends this terminal. */
  becomeChat(chatId: string): void {
    this.key = chatId
    if (this.id) void api.terminal.setChat(this.id, chatId)
  }

  private set(status: TerminalStatus): void {
    this.status = status
    for (const listener of [...this.listeners]) listener()
  }

  private async start(): Promise<void> {
    this.set({ kind: 'starting' })
    const chatId = this.chatId
    try {
      const info = await api.terminal.start({ chatId, folder: this.folder, cols: this.term.cols, rows: this.term.rows })
      if (this.disposed) {
        ended.add(info.id)
        early.delete(info.id)
        return void api.terminal.kill(info.id)
      }
      this.id = info.id
      running.set(info.id, this)
      this.term.options.windowsPty = info.windowsBuild ? { backend: 'conpty', buildNumber: info.windowsBuild } : undefined
      this.set({ kind: 'running', info })
      for (const data of early.get(info.id) ?? []) this.output(data)
      early.delete(info.id)
      // It became a chat meanwhile, or it already has the keyboard.
      if (this.chatId !== chatId && this.chatId) void api.terminal.setChat(info.id, this.chatId)
      if (document.activeElement === this.term.textarea) this.focused(true)
      // Sized while it started.
      if (this.term.cols && this.term.rows) void api.terminal.resize(info.id, this.term.cols, this.term.rows)
    } catch (e) {
      if (!this.disposed) this.set({ kind: 'failed', error: e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e) })
    }
  }

  /** What the shell wrote; drawing it tells main to go on (flow control). */
  output(data: string): void {
    const id = this.id
    this.term.write(data, () => {
      if (id && this.id === id) void api.terminal.ack(id, data.length)
    })
  }

  exited(code: number): void {
    if (this.status.kind !== 'running') return
    const info = this.status.info
    if (this.id) running.delete(this.id)
    this.id = null
    this.term.write(`\r\n\x1b[90m[Exited with code ${code}. Press Enter for a new shell.]\x1b[0m\r\n`)
    this.set({ kind: 'exited', info, code })
  }

  private end(): void {
    if (this.id) {
      void api.terminal.kill(this.id)
      running.delete(this.id)
      ended.add(this.id)
    }
    this.id = null
  }

  private focused(has: boolean): void {
    if (this.id) void api.terminal.focus(this.id, has && document.activeElement === this.term.textarea)
  }

  // -- size

  private fitSoon(): void {
    cancelAnimationFrame(this.fitting)
    this.fitting = requestAnimationFrame(() => this.fitNow())
  }

  private fitNow(): void {
    // Hidden or not laid out yet: keep the size it has.
    if (!this.host || this.host.clientWidth < 8 || this.host.clientHeight < 8) return
    try {
      this.fit.fit()
    } catch {
      // Not measurable yet.
    }
  }

  // -- copy and paste

  private copy(): void {
    const text = this.term.getSelection()
    if (text) void navigator.clipboard.writeText(text).catch(() => undefined)
    this.term.clearSelection()
  }

  private paste(): void {
    void navigator.clipboard
      .readText()
      .then((text) => text && this.term.paste(text))
      .catch(() => undefined)
  }

  /**
   * Copy: Ctrl+C with text selected (without, it's the shell's Ctrl+C), Ctrl+Shift+C, Ctrl+Insert.
   * Paste: Ctrl+V, Ctrl+Shift+V, Shift+Insert, delivered as one paste by the browser's paste event.
   */
  private onKey(e: KeyboardEvent): boolean {
    if (e.type !== 'keydown') return true
    const key = e.key.toLowerCase()
    const ctrl = (e.ctrlKey || e.metaKey) && !e.altKey
    if ((ctrl && key === 'c' && (e.shiftKey || e.metaKey || this.term.hasSelection())) || (ctrl && !e.shiftKey && key === 'insert')) {
      e.preventDefault()
      this.copy()
      return false
    }
    if ((ctrl && key === 'v') || (e.shiftKey && !e.ctrlKey && !e.altKey && key === 'insert')) return false
    return true
  }

  /** Right-click: copies what's selected, or pastes (as Windows' own terminals do). */
  private rightClick(e: MouseEvent): void {
    e.preventDefault()
    if (this.term.hasSelection()) this.copy()
    else this.paste()
  }

  retheme(): void {
    this.term.options.theme = theme()
  }
}

/** The chat's terminal (`key`: its id, or DRAFT), made the first time it's asked for. */
export function terminalFor(key: string): Session {
  let session = sessions.get(key)
  if (!session) {
    session = new Session(key)
    sessions.set(key, session)
  }
  return session
}

export type { Session as TerminalSession }

/** The draft's first message made chat `chatId`: the draft's terminal is that chat's now. */
export function adoptDraftTerminal(chatId: string): void {
  const draft = sessions.get(DRAFT)
  if (!draft || sessions.has(chatId)) return
  sessions.delete(DRAFT)
  draft.becomeChat(chatId)
  sessions.set(chatId, draft)
}

// One listener each for every terminal's output and exits, and one for the theme.
api.on('terminal:data', ({ id, data }: TerminalData) => {
  const session = running.get(id)
  if (session) session.output(data)
  else if (!ended.has(id)) early.set(id, [...(early.get(id) ?? []), data])
})

api.on('terminal:exit', ({ id, code, closed }: TerminalExit) => {
  early.delete(id)
  const session = running.get(id)
  if (!session) return
  if (closed) session.dispose()
  else session.exited(code)
})

new MutationObserver(() => {
  for (const session of sessions.values()) session.retheme()
}).observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] })
