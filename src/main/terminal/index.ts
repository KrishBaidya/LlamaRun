import { statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, release } from 'node:os'
import { BrowserWindow, type WebContents } from 'electron'
import type { TerminalInfo, TerminalStart } from '@shared/terminal'
import { defaultShell, shellEnv, type Shell } from './shell'
import { Terminals, type Pty, type PtyOptions, type TerminalOwner } from './terminals'

/**
 * The chat window's terminal: node-pty in this process (a ConPTY pseudo-console on Windows),
 * xterm.js in the window. node-pty is Microsoft's, MIT-licensed, and what VS Code's terminal runs
 * on; it ships N-API builds for Windows x64 and arm64 and macOS, so Electron runs them as they are
 * (electron-builder.yml: npmRebuild is off and node-pty is unpacked from app.asar).
 */

const require_ = createRequire(__filename)

/**
 * The same path outside app.asar. The installed app runs node-pty from app.asar.unpacked: Windows
 * loads native modules only from real files, and its ConPTY worker script must be a real file too.
 */
export function unpacked(path: string): string {
  return path.replace(/([\\/])app\.asar(?=[\\/])/, '$1app.asar.unpacked')
}

type NodePty = typeof import('node-pty')
let nodePty: NodePty | null = null

function spawnPty(shell: Shell, options: PtyOptions): Pty {
  nodePty ??= require_(unpacked(require_.resolve('node-pty'))) as NodePty
  return nodePty.spawn(shell.file, shell.args, {
    name: 'xterm-256color',
    cols: options.cols,
    rows: options.rows,
    cwd: options.cwd,
    env: options.env
  })
}

let service: Terminals | null = null

const windowsBuild = (): { windowsBuild?: number } => {
  const build = process.platform === 'win32' ? Number(release().split('.')[2]) : NaN
  return Number.isFinite(build) ? { windowsBuild: build } : {}
}

function terminals(): Terminals {
  service ??= new Terminals({
    spawn: spawnPty,
    shell: () => defaultShell(),
    env: () => shellEnv(),
    home: () => homedir(),
    isDir: (path) => {
      try {
        return statSync(path).isDirectory()
      } catch {
        return false
      }
    },
    later: (fn) => void setTimeout(fn, 5)
  })
  return service
}

const watched = new WeakSet<WebContents>()

/** The page as a terminal's owner: its shells end when it closes, reloads or crashes. */
function ownerOf(page: WebContents): TerminalOwner {
  const id = page.id
  if (!watched.has(page)) {
    watched.add(page)
    const close = (): void => service?.closeOwner(id)
    page.once('destroyed', close)
    page.on('render-process-gone', close)
    page.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument) close()
    })
  }
  return {
    id,
    send: (channel, payload) => {
      if (!page.isDestroyed()) page.send(channel, payload)
    }
  }
}

/** The IPC calls, from the chat window's own page (ipc.ts checks that before calling these). */
export const terminal = {
  start: (page: WebContents, request: TerminalStart): TerminalInfo => ({ ...terminals().start(ownerOf(page), request), ...windowsBuild() }),
  write: (page: WebContents, id: string, data: string): void => terminals().write(page.id, id, data),
  resize: (page: WebContents, id: string, cols: number, rows: number): void => terminals().resize(page.id, id, cols, rows),
  ack: (page: WebContents, id: string, chars: number): void => terminals().ack(page.id, id, chars),
  focus: (page: WebContents, id: string, focused: boolean): void => terminals().focus(page.id, id, focused),
  setChat: (page: WebContents, id: string, chatId: string): void => terminals().setChat(page.id, id, chatId),
  kill: (page: WebContents, id: string): void => terminals().kill(page.id, id)
}

/**
 * A terminal has the keyboard: its window is the one in front and the terminal has focus in it.
 * Keys sent to the window in front would go to the user's shell, so the model's pastes don't.
 */
export function terminalHasKeyboard(): boolean {
  const owners = service?.keyboardOwners()
  if (!owners?.size) return false
  const front = BrowserWindow.getFocusedWindow()
  return !!front && !front.isDestroyed() && owners.has(front.webContents.id)
}

/** The chat was deleted: its terminals end. */
export function closeChatTerminals(chatId: string): void {
  service?.closeChat(chatId)
}

/** Llama Run is quitting: every shell ends. */
export function closeTerminals(): void {
  service?.closeAll()
}
