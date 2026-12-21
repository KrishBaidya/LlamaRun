import { randomUUID } from 'node:crypto'
import type { EventChannels } from '@shared/ipc'
import type { TerminalInfo, TerminalStart } from '@shared/terminal'
import type { Shell } from './shell'

/** What the terminals need of a pseudo-terminal (node-pty's IPty, or a fake in tests). */
export interface Pty {
  onData(listener: (data: string) => void): unknown
  onExit(listener: (e: { exitCode: number }) => void): unknown
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
  pause(): void
  resume(): void
}

export interface PtyOptions {
  cwd: string
  env: Record<string, string>
  cols: number
  rows: number
}

/** The window a terminal belongs to: only it hears the shell, and only it may type into it. */
export interface TerminalOwner {
  /** Its webContents id. */
  readonly id: number
  send<E extends 'terminal:data' | 'terminal:exit'>(channel: E, payload: EventChannels[E]): void
}

export interface TerminalDeps {
  spawn(shell: Shell, options: PtyOptions): Pty
  shell(): Shell
  env(): Record<string, string>
  home(): string
  isDir(path: string): boolean
  /** Runs `fn` a moment later (output is sent in batches). */
  later(fn: () => void): void
}

/**
 * Flow control: the shell is paused while the window has this much of its output still to draw,
 * and goes on once it's down to LOW_WATER. It only keeps a flood of output from swamping the window;
 * nothing is dropped.
 */
export const HIGH_WATER = 100_000
export const LOW_WATER = 5_000
/** Output this long goes at once, without waiting for the batch. */
const BATCH_CHARS = 64 * 1024

interface Terminal {
  id: string
  owner: TerminalOwner
  chatId: string | null
  pty: Pty
  /** Output waiting for the batch to go. */
  out: string
  scheduled: boolean
  /** Sent, and not yet drawn by the window. */
  unacked: number
  paused: boolean
  focused: boolean
}

/** A size the console accepts: whole columns and rows, at least one each. */
const dimension = (n: unknown, fallback: number): number => {
  const v = Math.floor(Number(n))
  return Number.isFinite(v) ? Math.min(Math.max(v, 1), 32_767) : fallback
}

/**
 * The chat windows' terminals, each the user's own shell in a pseudo-terminal. A terminal is its
 * window's alone: what the shell writes goes only to it, and calls from any other window are refused.
 * Nothing here lets the model, a plugin or another window type into a terminal or read it.
 */
export class Terminals {
  private readonly all = new Map<string, Terminal>()

  constructor(private readonly deps: TerminalDeps) {}

  start(owner: TerminalOwner, request: TerminalStart): TerminalInfo {
    const folder = typeof request.folder === 'string' && request.folder.trim() ? request.folder : undefined
    const cwd = folder && this.deps.isDir(folder) ? folder : this.deps.home()
    const shell = this.deps.shell()
    const pty = this.deps.spawn(shell, { cwd, env: this.deps.env(), cols: dimension(request.cols, 80), rows: dimension(request.rows, 24) })
    const t: Terminal = {
      id: randomUUID(),
      owner,
      chatId: typeof request.chatId === 'string' ? request.chatId : null,
      pty,
      out: '',
      scheduled: false,
      unacked: 0,
      paused: false,
      focused: false
    }
    this.all.set(t.id, t)
    pty.onData((data) => {
      if (this.all.get(t.id) !== t) return
      t.out += data
      if (t.out.length >= BATCH_CHARS) this.flush(t)
      else if (!t.scheduled) {
        t.scheduled = true
        this.deps.later(() => this.flush(t))
      }
    })
    pty.onExit(({ exitCode }) => {
      if (this.all.get(t.id) !== t) return
      this.flush(t)
      this.all.delete(t.id)
      t.owner.send('terminal:exit', { id: t.id, code: exitCode })
    })
    return { id: t.id, shell: shell.name, cwd }
  }

  write(ownerId: number, id: string, data: string): void {
    if (typeof data !== 'string') throw new Error('Terminal input is text')
    this.own(ownerId, id).pty.write(data)
  }

  resize(ownerId: number, id: string, cols: number, rows: number): void {
    const t = this.own(ownerId, id)
    try {
      t.pty.resize(dimension(cols, 80), dimension(rows, 24))
    } catch {
      // It exited a moment ago: its exit is on the way.
    }
  }

  /** The window drew `chars` characters of output. */
  ack(ownerId: number, id: string, chars: number): void {
    const t = this.own(ownerId, id)
    t.unacked = Math.max(0, t.unacked - (Number.isFinite(chars) ? chars : 0))
    if (t.paused && t.unacked <= LOW_WATER) {
      t.paused = false
      t.pty.resume()
    }
  }

  focus(ownerId: number, id: string, focused: boolean): void {
    this.own(ownerId, id).focused = focused === true
  }

  /** The draft it was started for became a chat. */
  setChat(ownerId: number, id: string, chatId: string): void {
    this.own(ownerId, id).chatId = typeof chatId === 'string' ? chatId : null
  }

  kill(ownerId: number, id: string): void {
    const t = this.all.get(id)
    if (t && t.owner.id === ownerId) this.end(t)
  }

  /** Windows with a terminal that has the keyboard (within the window). */
  keyboardOwners(): Set<number> {
    return new Set([...this.all.values()].filter((t) => t.focused).map((t) => t.owner.id))
  }

  /** Its window closed, reloaded or crashed: its shells end with it. */
  closeOwner(ownerId: number): void {
    for (const t of [...this.all.values()]) if (t.owner.id === ownerId) this.end(t)
  }

  /** The chat was deleted: its terminals end, and its window hears so. */
  closeChat(chatId: string): void {
    for (const t of [...this.all.values()]) {
      if (t.chatId !== chatId) continue
      this.end(t)
      t.owner.send('terminal:exit', { id: t.id, code: 0, closed: true })
    }
  }

  /** Llama Run is quitting. */
  closeAll(): void {
    for (const t of [...this.all.values()]) this.end(t)
  }

  get size(): number {
    return this.all.size
  }

  private own(ownerId: number, id: string): Terminal {
    const t = this.all.get(String(id))
    if (!t) throw new Error('That terminal has ended')
    if (t.owner.id !== ownerId) throw new Error('That terminal belongs to another window')
    return t
  }

  private flush(t: Terminal): void {
    t.scheduled = false
    if (!t.out || this.all.get(t.id) !== t) return
    const data = t.out
    t.out = ''
    t.unacked += data.length
    t.owner.send('terminal:data', { id: t.id, data })
    if (!t.paused && t.unacked > HIGH_WATER) {
      t.paused = true
      t.pty.pause()
    }
  }

  private end(t: Terminal): void {
    this.all.delete(t.id)
    try {
      t.pty.kill()
    } catch {
      // Already gone.
    }
  }
}
