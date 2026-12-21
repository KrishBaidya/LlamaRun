// The chat window's terminal, main-process side: which shell it starts, in which folder and with which
// environment, who hears it and who may type into it, and when it ends. A fake pseudo-terminal stands
// in for node-pty, except in the one test that starts a real PowerShell (Windows only).
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { EventChannels } from '../src/shared/ipc'
import { defaultShell, shellEnv, type Shell } from '../src/main/terminal/shell'
import { HIGH_WATER, LOW_WATER, Terminals, type Pty, type PtyOptions, type TerminalDeps } from '../src/main/terminal/terminals'
import { unpacked } from '../src/main/terminal'

class FakePty implements Pty {
  data: (d: string) => void = () => undefined
  exit: (e: { exitCode: number }) => void = () => undefined
  written: string[] = []
  sizes: [number, number][] = []
  killed = false
  paused = false
  onData(listener: (d: string) => void): void {
    this.data = listener
  }
  onExit(listener: (e: { exitCode: number }) => void): void {
    this.exit = listener
  }
  write(d: string): void {
    this.written.push(d)
  }
  resize(cols: number, rows: number): void {
    this.sizes.push([cols, rows])
  }
  kill(): void {
    this.killed = true
  }
  pause(): void {
    this.paused = true
  }
  resume(): void {
    this.paused = false
  }
}

type Heard = { channel: string; payload: EventChannels['terminal:data'] | EventChannels['terminal:exit'] }

function owner(id: number) {
  const heard: Heard[] = []
  return { id, heard, send: (channel: string, payload: Heard['payload']) => void heard.push({ channel, payload }) }
}

const SHELL: Shell = { file: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', args: ['-NoLogo'], name: 'PowerShell' }

function setup(over: Partial<TerminalDeps> = {}) {
  const started: (PtyOptions & { pty: FakePty; shell: Shell })[] = []
  const pending: (() => void)[] = []
  const terminals = new Terminals({
    spawn: (shell, options) => {
      const pty = new FakePty()
      started.push({ ...options, pty, shell })
      return pty
    },
    shell: () => SHELL,
    env: () => ({ Path: 'C:\\Windows' }),
    home: () => 'C:\\Users\\u',
    isDir: (path) => path === 'E:\\project',
    later: (fn) => void pending.push(fn),
    ...over
  })
  /** The batch timer fires. */
  const tick = (): void => pending.splice(0).forEach((fn) => fn())
  return { terminals, started, tick }
}

describe("the chat window's terminal", () => {
  it("starts PowerShell in the chat's project folder, or the user's home folder without one", () => {
    const { terminals, started } = setup()
    const win = owner(1)
    const info = terminals.start(win, { chatId: 'c1', folder: 'E:\\project', cols: 120, rows: 30 })
    expect(info).toEqual({ id: expect.any(String), shell: 'PowerShell', cwd: 'E:\\project' })
    expect(started[0]).toMatchObject({ shell: SHELL, cwd: 'E:\\project', cols: 120, rows: 30, env: { Path: 'C:\\Windows' } })
    // No folder, or one that's gone: home.
    const draft = terminals.start(win, { chatId: null, cols: 80, rows: 24 })
    const gone = terminals.start(win, { chatId: 'c2', folder: 'E:\\gone', cols: 80, rows: 24 })
    expect([draft.cwd, gone.cwd]).toEqual(['C:\\Users\\u', 'C:\\Users\\u'])
    // A size the console can take, whatever the window measured.
    const odd = terminals.start(win, { chatId: null, cols: 0, rows: Number.NaN })
    expect(started[3]).toMatchObject({ cols: 1, rows: 24 })
    // Each its own shell, under an id nobody can guess.
    expect(new Set([info.id, draft.id, gone.id, odd.id]).size).toBe(4)
    expect(info.id).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('sends what the shell writes in batches, and only to the window that started it', () => {
    const { terminals, started, tick } = setup()
    const win = owner(1)
    const other = owner(2)
    const { id } = terminals.start(win, { chatId: 'c1', cols: 80, rows: 24 })
    terminals.start(other, { chatId: 'c2', cols: 80, rows: 24 })
    started[0].pty.data('PS E:\\> ')
    started[0].pty.data('dir\r\n')
    expect(win.heard).toEqual([])
    tick()
    expect(win.heard).toEqual([{ channel: 'terminal:data', payload: { id, data: 'PS E:\\> dir\r\n' } }])
    expect(other.heard).toEqual([])
    // A flood goes at once, not a batch later.
    started[0].pty.data('x'.repeat(70_000))
    expect(win.heard).toHaveLength(2)
  })

  it('takes keys, sizes and an end only from the window that started it', () => {
    const { terminals, started } = setup()
    const { id } = terminals.start(owner(1), { chatId: 'c1', cols: 80, rows: 24 })
    terminals.write(1, id, 'Get-ChildItem\r')
    terminals.resize(1, id, 100, 40)
    expect(started[0].pty.written).toEqual(['Get-ChildItem\r'])
    expect(started[0].pty.sizes).toEqual([[100, 40]])
    expect(() => terminals.write(2, id, 'exit\r')).toThrow(/another window/)
    expect(() => terminals.resize(2, id, 1, 1)).toThrow(/another window/)
    expect(() => terminals.focus(2, id, true)).toThrow(/another window/)
    terminals.kill(2, id)
    expect(started[0].pty.written).toEqual(['Get-ChildItem\r'])
    expect(started[0].pty.killed).toBe(false)
    expect(() => terminals.write(1, 'made-up', 'x')).toThrow(/ended/)
  })

  it("pauses the shell while the window is behind on drawing its output, and goes on once it's caught up", () => {
    const { terminals, started, tick } = setup()
    const { id } = terminals.start(owner(1), { chatId: 'c1', cols: 80, rows: 24 })
    const pty = started[0].pty
    pty.data('y'.repeat(HIGH_WATER + 1))
    expect(pty.paused).toBe(true)
    // Nothing is dropped: what came meanwhile still goes.
    terminals.ack(1, id, HIGH_WATER - LOW_WATER)
    expect(pty.paused).toBe(true)
    terminals.ack(1, id, 1)
    expect(pty.paused).toBe(false)
    pty.data('z')
    tick()
    expect(pty.paused).toBe(false)
  })

  it('tells its window when the shell exits, with any last output first', () => {
    const { terminals, started } = setup()
    const win = owner(1)
    const { id } = terminals.start(win, { chatId: 'c1', cols: 80, rows: 24 })
    started[0].pty.data('bye')
    started[0].pty.exit({ exitCode: 3 })
    expect(win.heard.map((h) => h.payload)).toEqual([
      { id, data: 'bye' },
      { id, code: 3 }
    ])
    expect(() => terminals.write(1, id, 'x')).toThrow(/ended/)
    // Output from a shell the user ended goes nowhere.
    const second = terminals.start(win, { chatId: 'c1', cols: 80, rows: 24 })
    terminals.kill(1, second.id)
    expect(started[1].pty.killed).toBe(true)
    started[1].pty.data('late')
    started[1].pty.exit({ exitCode: 1 })
    expect(win.heard).toHaveLength(2)
  })

  it("ends a window's shells when it closes, a chat's when the chat is deleted, and all of them when Llama Run quits", () => {
    const { terminals, started } = setup()
    const win = owner(1)
    const other = owner(2)
    const draft = terminals.start(win, { chatId: null, cols: 80, rows: 24 })
    terminals.start(win, { chatId: 'c2', cols: 80, rows: 24 })
    terminals.start(other, { chatId: 'c3', cols: 80, rows: 24 })
    // The draft's first message made chat c1: deleting c1 ends the terminal it started with.
    terminals.setChat(1, draft.id, 'c1')
    terminals.closeChat('c1')
    expect(started.map((s) => s.pty.killed)).toEqual([true, false, false])
    expect(win.heard).toEqual([{ channel: 'terminal:exit', payload: { id: draft.id, code: 0, closed: true } }])
    terminals.closeOwner(1)
    expect(started.map((s) => s.pty.killed)).toEqual([true, true, false])
    terminals.closeAll()
    expect(started.every((s) => s.pty.killed)).toBe(true)
    expect(terminals.size).toBe(0)
  })

  it('knows which windows have a terminal with the keyboard', () => {
    const { terminals } = setup()
    const a = terminals.start(owner(1), { chatId: 'c1', cols: 80, rows: 24 })
    terminals.start(owner(2), { chatId: 'c2', cols: 80, rows: 24 })
    expect(terminals.keyboardOwners()).toEqual(new Set())
    terminals.focus(1, a.id, true)
    expect(terminals.keyboardOwners()).toEqual(new Set([1]))
    terminals.focus(1, a.id, false)
    expect(terminals.keyboardOwners()).toEqual(new Set())
    terminals.focus(1, a.id, true)
    terminals.kill(1, a.id)
    expect(terminals.keyboardOwners()).toEqual(new Set())
  })

  it('runs PowerShell 7 when it is installed, else Windows PowerShell; elsewhere the login shell', () => {
    const env = { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', PATH: 'C:\\Windows\\system32;C:\\tools\\pwsh' }
    const has = (...files: string[]) => (file: string) => files.includes(file)
    expect(defaultShell(env, has('C:\\tools\\pwsh\\pwsh.exe', 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'), 'win32')).toEqual({
      file: 'C:\\tools\\pwsh\\pwsh.exe',
      args: ['-NoLogo'],
      name: 'PowerShell'
    })
    expect(defaultShell(env, has('C:\\Program Files\\PowerShell\\7\\pwsh.exe'), 'win32').file).toBe('C:\\Program Files\\PowerShell\\7\\pwsh.exe')
    expect(defaultShell(env, has(), 'win32')).toEqual({
      file: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      args: ['-NoLogo'],
      name: 'Windows PowerShell'
    })
    expect(defaultShell({ SHELL: '/opt/homebrew/bin/fish' }, has('/opt/homebrew/bin/fish'), 'darwin')).toEqual({ file: '/opt/homebrew/bin/fish', args: ['-l'], name: 'fish' })
    expect(defaultShell({}, has(), 'darwin').file).toBe('/bin/zsh')
    expect(defaultShell({ SHELL: 'fish' }, has('fish'), 'linux').file).toBe('/bin/bash')
  })

  it("gives the shell the user's environment, without what Electron, npm and Llama Run set for themselves", () => {
    const env = shellEnv({
      Path: 'C:\\Windows',
      USERPROFILE: 'C:\\Users\\u',
      NPM_TOKEN: 'theirs',
      ELECTRON_RUN_AS_NODE: '1',
      ELECTRON_RENDERER_URL: 'http://localhost:5173',
      LLAMARUN_USER_DATA: 'E:\\profile',
      npm_lifecycle_event: 'dev',
      INIT_CWD: 'E:\\source',
      ESBUILD_BINARY_PATH: 'C:\\esbuild.exe'
    })
    expect(env).toEqual({ Path: 'C:\\Windows', USERPROFILE: 'C:\\Users\\u', NPM_TOKEN: 'theirs', COLORTERM: 'truecolor', TERM_PROGRAM: 'LlamaRun' })
  })

  it('runs node-pty from outside app.asar in the installed app', () => {
    const inside = 'C:\\Users\\u\\AppData\\Local\\Programs\\Llama Run\\resources\\app.asar\\node_modules\\node-pty\\lib\\index.js'
    expect(unpacked(inside)).toBe('C:\\Users\\u\\AppData\\Local\\Programs\\Llama Run\\resources\\app.asar.unpacked\\node_modules\\node-pty\\lib\\index.js')
    expect(unpacked(unpacked(inside))).toBe(unpacked(inside))
    expect(unpacked('E:\\source\\LlamaRun\\node_modules\\node-pty\\lib\\index.js')).toBe('E:\\source\\LlamaRun\\node_modules\\node-pty\\lib\\index.js')
  })

  it('is packaged unpacked, from its prebuilt binaries, without a rebuild or its debug symbols', () => {
    const config = readFileSync(join(__dirname, '..', 'electron-builder.yml'), 'utf8')
    expect(config).toMatch(/^asarUnpack:(\r?\n\s+(#.*|- .*))*\r?\n\s+- node_modules\/node-pty\/\*\*/m)
    expect(config).toMatch(/^npmRebuild: false$/m)
    expect(config).toContain("- '!node_modules/node-pty/**/*.pdb'")
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as { dependencies: Record<string, string>; devDependencies: Record<string, string> }
    // node-pty runs in the main process (a dependency, so it's packaged); xterm.js is bundled into the window.
    expect(pkg.dependencies['node-pty']).toBeDefined()
    expect(pkg.devDependencies['@xterm/xterm']).toBeDefined()
  })

  it.runIf(process.platform === 'win32')(
    'runs a real PowerShell in a pseudo-console, in the folder asked for and without Llama Run’s variables',
    async () => {
      const nodePty = await import('node-pty')
      const folder = realpathSync(mkdtempSync(join(tmpdir(), 'llamarun-terminal-')))
      const file = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      // What it prints: the folder it's in, the console's width, and a variable Llama Run set (it must be empty).
      const script = '"cwd=$((Get-Location).Path)|cols=$($Host.UI.RawUI.WindowSize.Width)|own=$env:LLAMARUN_USER_DATA|"; exit 7'
      const terminals = new Terminals({
        spawn: (shell, options) => nodePty.spawn(shell.file, shell.args, { name: 'xterm-256color', ...options }),
        shell: () => ({ file, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], name: 'Windows PowerShell' }),
        env: () => shellEnv({ ...process.env, LLAMARUN_USER_DATA: 'E:\\profile' }),
        home: () => tmpdir(),
        isDir: () => true,
        later: (fn) => void setTimeout(fn, 5)
      })
      let output = ''
      const exited = new Promise<number>((done) => {
        terminals.start(
          {
            id: 1,
            send: (channel, payload) => {
              if (channel === 'terminal:data') {
                const { id, data } = payload as EventChannels['terminal:data']
                output += data
                terminals.ack(1, id, data.length)
              } else done((payload as EventChannels['terminal:exit']).code)
            }
          },
          { chatId: 'c1', folder, cols: 97, rows: 20 }
        )
      })
      try {
        expect(await exited).toBe(7)
        // The console draws with escape sequences and may break lines; the text is all there.
        const text = output.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\r|\n/g, '')
        // The folder by its real name (8.3 names expanded), as Windows reports it: GitHub's runners give temp folders by their short one.
        expect(text).toContain(`cwd=${realpathSync.native(folder)}|cols=97|own=|`)
      } finally {
        terminals.closeAll()
        rmSync(folder, { recursive: true, force: true })
      }
    },
    30_000
  )
})
