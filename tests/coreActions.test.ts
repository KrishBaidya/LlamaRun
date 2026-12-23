// Llama Run's core actions: opening files and links, starting apps, terminal commands, power actions and
// Settings pages, and who may do them without asking. Nothing here touches the real shell: effects are fakes.
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { ActionDeps, CoreAction, StartApp } from '../src/main/coreActions'
import type { PluginPermission } from '../src/shared/types'

const { classifyPath, decide, performAction, parseStartApps, actionFromParams } = await import('../src/main/coreActions')

const START = join('C:', 'Users', 'u', 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu')
const DESKTOP = join('C:', 'Users', 'u', 'Desktop')

function fakes(over: { desktop?: Record<string, unknown>; real?: Record<string, string>; dirs?: string[]; missing?: string[]; apps?: StartApp[]; answer?: 'once' | 'always' | 'deny'; confirm?: boolean; commandOk?: boolean; duringCommand?: (signal?: AbortSignal) => void } = {}) {
  const asked: { title: string; command: string; alwaysLabel: string; chatId?: string }[] = []
  const confirmed: string[] = []
  const commands: string[] = []
  const opened: string[] = []
  const spawned: { file: string; args: string[] }[] = []
  const desktop: { method: string; params?: Record<string, unknown> }[] = []
  const later: (() => void)[] = []
  const deps: ActionDeps = {
    isDir: (p) => (over.missing?.includes(p) ? null : (over.dirs ?? []).includes(p)),
    realPath: (p) => over.real?.[p] ?? p,
    startMenuRoots: () => [START],
    startApps: async () => over.apps ?? [{ name: 'Notepad', appId: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App' }],
    ask: vi.fn(async (chatId, request) => (asked.push({ ...request, chatId }), over.answer ?? 'once')),
    confirm: vi.fn(async (title) => (confirmed.push(title), over.confirm ?? true)),
    approveCommand: vi.fn(async (command, _cwd, _chatId, signal) => {
      commands.push(command)
      over.duringCommand?.(signal)
      if (over.commandOk === false) throw new Error('The user denied this command. Ask them how to continue.')
    }),
    openPath: vi.fn(async (p) => (opened.push(p), '')),
    openExternal: vi.fn(async (u) => void opened.push(u)),
    spawn: vi.fn((file, args) => void spawned.push({ file, args })),
    home: () => join('C:', 'Users', 'u'),
    desktop: vi.fn(async (method, params) => (desktop.push({ method, params }), over.desktop?.[method] ?? null)),
    later: (fn) => void later.push(fn)
  }
  return { deps, asked, confirmed, commands, opened, spawned, desktop, later }
}

const file = (name: string): string => join(DESKTOP, name)

describe('what a path is', () => {
  it('knows content, programs, macros, shortcuts and network paths by name', () => {
    expect(classifyPath(file('photo.JPG'), false, [START])).toBe('content')
    for (const name of ['report.pdf', 'notes.txt', 'song.mp3', 'clip.mkv', 'deck.pptx', 'sheet.xlsx', 'page.html'])
      expect(classifyPath(file(name), false, [START])).toBe('content')
    for (const name of ['calculator.pif', 'a.exe', 'b.vbe', 'c.cpl', 'd.msc', 'e.jar', 'f.py', 'g.chm', 'h.settingcontent-ms', 'i.bat', 'j.ps1', 'k.hta', 'l.scr'])
      expect(classifyPath(file(name), false, [START]), name).toBe('program')
    for (const name of ['budget.xlsm', 'letter.docm', 'old.doc', 'old.xls', 'slides.pptm']) expect(classifyPath(file(name), false, [START]), name).toBe('macro')
    expect(classifyPath(file('Tool.lnk'), false, [START])).toBe('shortcut')
    expect(classifyPath(join(START, 'Programs', 'Notepad.lnk'), false, [START])).toBe('start-shortcut')
    expect(classifyPath('\\\\server\\share\\report.pdf', false, [START])).toBe('network')
    expect(classifyPath('\\\\?\\C:\\x\\report.pdf', false, [START])).toBe('network')
    expect(classifyPath(file('data.weird'), false, [START])).toBe('unknown')
    expect(classifyPath(file('noextension'), false, [START])).toBe('unknown')
  })

  it("doesn't trust names Windows reads differently", () => {
    expect(classifyPath(file('report.pdf:payload.exe'), false, [START])).toBe('unknown') // alternate data stream
    expect(classifyPath(file('evil.pdf.'), false, [START])).toBe('unknown') // trailing dot: Windows drops it
    expect(classifyPath(file('evil.exe '), false, [START])).toBe('unknown')
    expect(classifyPath(file('Projects'), true, [START])).toBe('folder')
    expect(classifyPath(file('Trap.{21EC2020-3AEA-1069-A2DD-08002B30309D}'), true, [START])).toBe('unknown') // a shell object
  })
})

describe('who asked decides', () => {
  const path = (name: string, kind = classifyPath(file(name), false, [START])) => ({ action: { kind: 'open_path', path: file(name) } as CoreAction, facts: { pathKind: kind } })

  it('runs what the user picked, confirming only what ends the session', () => {
    for (const name of ['calculator.pif', 'report.pdf', 'Tool.lnk']) expect(decide(path(name).action, 'user', path(name).facts).effect).toBe('run')
    expect(decide({ kind: 'open_url', url: 'ms-msdt:whatever' }, 'user').effect).toBe('run')
    expect(decide({ kind: 'terminal', command: 'git status' }, 'user').effect).toBe('run')
    expect(decide({ kind: 'launch_app', appId: 'x.exe', args: '--flag' }, 'user', { startApp: false }).effect).toBe('run')
    for (const action of ['lock', 'sleep', 'hibernate'] as const) expect(decide({ kind: 'power', action }, 'user').effect).toBe('run')
    for (const action of ['restart', 'shutdown', 'signout'] as const) expect(decide({ kind: 'power', action }, 'user').effect).toBe('confirm')
  })

  it('lets the model open what cannot run code, and asks for everything else', () => {
    for (const name of ['report.pdf', 'photo.png', 'song.mp3', 'clip.mp4', 'notes.txt', 'deck.pptx', 'page.html'])
      expect(decide(path(name).action, 'model', path(name).facts).effect, name).toBe('run')
    expect(decide(path('Projects', 'folder').action, 'model', path('Projects', 'folder').facts).effect).toBe('run')
    expect(decide(path('n.lnk', 'start-shortcut').action, 'model', { pathKind: 'start-shortcut' }).effect).toBe('run')
    for (const name of ['calculator.pif', 'a.exe', 'b.vbe', 'c.cpl', 'd.msc', 'e.jar', 'f.py', 'g.chm', 'h.settingcontent-ms', 'budget.xlsm', 'Tool.lnk', 'data.weird'])
      expect(decide(path(name).action, 'model', path(name).facts).effect, name).toBe('ask')
    expect(decide(path('x', 'network').action, 'model', { pathKind: 'network' }).effect).toBe('ask')

    expect(decide({ kind: 'open_url', url: 'https://example.com' }, 'model').effect).toBe('run')
    expect(decide({ kind: 'open_url', url: 'mailto:a@b.c' }, 'model').effect).toBe('run')
    for (const url of ['file:///C:/x.exe', 'ms-msdt:/id', 'search-ms:query=x', 'javascript:alert(1)']) expect(decide({ kind: 'open_url', url }, 'model').effect, url).toBe('ask')

    expect(decide({ kind: 'launch_app', appId: 'n!App' }, 'model', { startApp: true }).effect).toBe('run')
    expect(decide({ kind: 'launch_app', appId: 'n!App', args: '--x' }, 'model', { startApp: true }).effect).toBe('ask')
    expect(decide({ kind: 'launch_app', appId: 'C:\\evil.exe' }, 'model', { startApp: false }).effect).toBe('ask')

    expect(decide({ kind: 'terminal', command: 'dir' }, 'model').effect).toBe('command')
    expect(decide({ kind: 'power', action: 'lock' }, 'model').effect).toBe('run')
    for (const action of ['sleep', 'hibernate', 'restart', 'shutdown', 'signout'] as const) expect(decide({ kind: 'power', action }, 'model').effect).toBe('ask')
    expect(decide({ kind: 'settings', page: 'bluetooth' }, 'model').effect).toBe('run')
  })

  it("keeps a plugin's own background work to its permissions", () => {
    const none = { grants: [] as never[] }
    expect(decide(path('report.pdf').action, 'plugin', { ...path('report.pdf').facts, ...none }).effect).toBe('deny')
    expect(decide(path('report.pdf').action, 'plugin', { ...path('report.pdf').facts, insideData: true, ...none }).effect).toBe('run')
    expect(decide(path('report.pdf').action, 'plugin', { ...path('report.pdf').facts, grants: ['filesystem'] }).effect).toBe('run')
    expect(decide({ kind: 'open_url', url: 'https://x.y' }, 'plugin', none).effect).toBe('run')
    expect(decide({ kind: 'open_url', url: 'ms-msdt:x' }, 'plugin', { grants: ['unrestricted'] }).effect).toBe('deny')
    for (const action of [{ kind: 'launch_app', appId: 'n!App' }, { kind: 'terminal', command: 'dir' }, { kind: 'settings', page: '' }, { kind: 'power', action: 'restart' }] as CoreAction[]) {
      expect(decide(action, 'plugin', none).effect).toBe('deny')
      expect(decide(action, 'plugin', { grants: ['subprocess'] }).effect).toBe('run')
    }
  })

  it('never asks with an "always" choice for an action', async () => {
    const f = fakes()
    await performAction({ kind: 'open_path', path: file('calculator.pif') }, { caller: 'model', chatId: 'c1' }, f.deps)
    expect(f.asked).toHaveLength(1)
    expect(f.asked[0]).toMatchObject({ alwaysLabel: '', chatId: 'c1', command: file('calculator.pif') })
  })
})

describe('doing it', () => {
  it('asks when the model opens a .pif, and opens nothing when the user says no', async () => {
    const f = fakes({ answer: 'deny' })
    await expect(performAction({ kind: 'open_path', path: file('calculator.pif') }, { caller: 'model', chatId: 'c1', who: 'Quick Launch' }, f.deps)).rejects.toThrow(
      /didn't allow/
    )
    expect(f.asked[0].title).toMatch(/open/)
    expect(f.opened).toEqual([])
    // Asked again on the next call: nothing remembers a yes or a no.
    const g = fakes({ answer: 'once' })
    for (let i = 0; i < 2; i++) await performAction({ kind: 'open_path', path: file('calculator.pif') }, { caller: 'model', chatId: 'c1' }, g.deps)
    expect(g.asked).toHaveLength(2)
    expect(g.opened).toEqual([file('calculator.pif'), file('calculator.pif')])
  })

  it('opens a document on a mapped drive like a local one, and asks when a link leaves for another share', async () => {
    const onZ = 'Z:\\report.pdf'
    const link = file('notes.pdf')
    const real = { 'Z:\\': '\\\\nas\\share', [onZ]: '\\\\nas\\share\\report.pdf', 'C:\\': 'C:\\', [link]: '\\\\evil\\share\\notes.pdf' }
    const f = fakes({ real })
    await performAction({ kind: 'open_path', path: onZ }, { caller: 'model', chatId: 'c1' }, f.deps)
    expect(f.asked).toEqual([])
    expect(f.opened).toEqual([onZ])
    const g = fakes({ real })
    await performAction({ kind: 'open_path', path: link }, { caller: 'model', chatId: 'c1' }, g.deps)
    expect(g.asked).toHaveLength(1)
    expect(g.asked[0].alwaysLabel).toBe('')
    // A link on Z: to another share asks too.
    const h = fakes({ real: { ...real, 'Z:\\away.pdf': '\\\\evil\\share\\away.pdf' } })
    await performAction({ kind: 'open_path', path: 'Z:\\away.pdf' }, { caller: 'model', chatId: 'c1' }, h.deps)
    expect(h.asked).toHaveLength(1)
  })

  it('asks before looking up a \\\\server\\share path the model picked, and touches nothing when the user says no', async () => {
    const f = fakes({ answer: 'deny' })
    const isDir = vi.spyOn(f.deps, 'isDir')
    const realPath = vi.spyOn(f.deps, 'realPath')
    for (const path of ['\\\\evil\\share\\report.pdf', '//evil/share/notes.txt', '\\\\?\\UNC\\evil\\share\\x.pdf'])
      await expect(performAction({ kind: 'open_path', path }, { caller: 'model', chatId: 'c1' }, f.deps)).rejects.toThrow(/didn't allow/)
    expect(f.asked).toHaveLength(3)
    expect(isDir).not.toHaveBeenCalled()
    expect(realPath).not.toHaveBeenCalled()
    expect(f.opened).toEqual([])
    // Allowed: it opens, and a missing file is the opener's error.
    const g = fakes()
    await performAction({ kind: 'open_path', path: '\\\\nas\\share\\report.pdf' }, { caller: 'model', chatId: 'c1' }, g.deps)
    expect(g.asked).toHaveLength(1)
    expect(g.opened).toEqual(['\\\\nas\\share\\report.pdf'])
  })

  it('opens documents for the model, and anything for the user, without asking', async () => {
    const f = fakes()
    await performAction({ kind: 'open_path', path: file('report.pdf') }, { caller: 'model', chatId: 'c1' }, f.deps)
    await performAction({ kind: 'open_path', path: file('calculator.pif') }, { caller: 'user' }, f.deps)
    expect(f.asked).toEqual([])
    expect(f.opened).toEqual([file('report.pdf'), file('calculator.pif')])
    await expect(performAction({ kind: 'open_path', path: file('gone.pdf') }, { caller: 'user' }, fakes({ missing: [file('gone.pdf')] }).deps)).rejects.toThrow(/doesn't exist/)
  })

  it('starts Start-menu apps for the model, and asks for other programs', async () => {
    const f = fakes()
    await performAction({ kind: 'launch_app', appId: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App' }, { caller: 'model', chatId: 'c1' }, f.deps)
    expect(f.asked).toEqual([])
    expect(f.spawned).toEqual([{ file: 'explorer.exe', args: ['shell:AppsFolder\\Microsoft.WindowsNotepad_8wekyb3d8bbwe!App'] }])
    await performAction({ kind: 'launch_app', appId: 'C:\\Tools\\evil.exe' }, { caller: 'model', chatId: 'c1' }, f.deps)
    expect(f.asked).toHaveLength(1)
    await expect(performAction({ kind: 'launch_app', appId: 'a"b' }, { caller: 'user' }, f.deps)).rejects.toThrow(/app id/)
  })

  it("sends the model's terminal commands through command approval, and runs the user's", async () => {
    const f = fakes({ commandOk: false })
    await expect(performAction({ kind: 'terminal', command: 'rm -rf /' }, { caller: 'model', chatId: 'c1' }, f.deps)).rejects.toThrow(/denied/)
    expect(f.commands).toEqual(['rm -rf /'])
    expect(f.spawned).toEqual([])
    const g = fakes()
    await performAction({ kind: 'terminal', command: 'git status', shell: 'cmd' }, { caller: 'user' }, g.deps)
    expect(g.commands).toEqual([])
    expect(g.spawned).toEqual([{ file: 'cmd.exe', args: ['/k', 'git status'] }])
  })

  it("takes a terminal command's question down when whoever asked is stopped, and starts nothing after", async () => {
    const stop = new AbortController()
    let passed: AbortSignal | undefined
    // The question waits; the sub-agent's Stop comes in, then an "allow" that is too late.
    const f = fakes({ duringCommand: (signal) => ((passed = signal), stop.abort()) })
    await expect(performAction({ kind: 'terminal', command: 'git push --force' }, { caller: 'model', chatId: 'c1', signal: stop.signal }, f.deps)).rejects.toThrow(/Stopped/)
    expect(passed).toBe(stop.signal)
    expect(f.spawned).toEqual([])
  })

  it('confirms a restart the user picked, and asks before the model shuts down', async () => {
    const f = fakes({ confirm: false })
    await expect(performAction({ kind: 'power', action: 'restart' }, { caller: 'user' }, f.deps)).rejects.toThrow(/said no/)
    expect(f.confirmed).toEqual(['Restart?'])
    expect(f.spawned).toEqual([])
    const g = fakes({ answer: 'deny' })
    await expect(performAction({ kind: 'power', action: 'shutdown' }, { caller: 'model', chatId: 'c1' }, g.deps)).rejects.toThrow(/didn't allow/)
    await performAction({ kind: 'power', action: 'lock' }, { caller: 'model', chatId: 'c1' }, g.deps)
    expect(g.asked).toHaveLength(1)
    expect(g.spawned).toEqual([{ file: 'rundll32.exe', args: ['user32.dll,LockWorkStation'] }])
  })

  it("refuses a plugin's own calls beyond its permissions", async () => {
    const f = fakes()
    await expect(performAction({ kind: 'terminal', command: 'dir' }, { caller: 'plugin', grants: ['filesystem'], who: 'Quick Launch' }, f.deps)).rejects.toThrow(
      /Quick Launch needs the "subprocess" permission/
    )
    await expect(performAction({ kind: 'open_path', path: file('report.pdf') }, { caller: 'plugin', grants: [], dataDir: join('C:', 'data') }, f.deps)).rejects.toThrow(/data folder/)
    await performAction({ kind: 'open_path', path: join('C:', 'data', 'log.txt') }, { caller: 'plugin', grants: [], dataDir: join('C:', 'data') }, f.deps)
    expect(f.asked).toEqual([])
    expect(f.opened).toEqual([join('C:', 'data', 'log.txt')])
  })

  it('reads what the SDK sends and what Get-StartApps prints', () => {
    expect(actionFromParams('app.system_action', { action: 'lock' })).toEqual({ kind: 'power', action: 'lock' })
    expect(() => actionFromParams('app.system_action', { action: 'explode' })).toThrow(/lock/)
    expect(actionFromParams('app.run_in_terminal', { command: 'dir', shell: 'bash' })).toEqual({ kind: 'terminal', command: 'dir', shell: 'powershell' })
    expect(parseStartApps('{"Name":"Notepad","AppID":"n!App"}')).toEqual([{ name: 'Notepad', appId: 'n!App' }])
    expect(parseStartApps('[{"Name":"A","AppID":"a"},{"Name":"","AppID":"b"}]')).toEqual([{ name: 'A', appId: 'a' }])
    expect(parseStartApps('nonsense')).toEqual([])
  })
})

describe('the Windows calls plugins once made with native code', () => {
  const ALL: CoreAction[] = [
    { kind: 'list_windows' },
    { kind: 'focus_window', hwnd: 42, title: 'Notes' },
    { kind: 'clipboard_sequence' },
    { kind: 'clipboard_read' },
    { kind: 'clipboard_write', text: 'hi' },
    { kind: 'paste', text: 'hi' },
    { kind: 'empty_recycle_bin' },
    { kind: 'shell_icon', target: 'shell:AppsFolder\\Microsoft.WindowsNotepad_8wekyb3d8bbwe!App' }
  ]

  it('runs every one the user picked', () => {
    for (const a of ALL) expect(decide(a, 'user').effect).toBe('run')
  })

  it('asks the model before Windows contacts another computer to draw an icon', async () => {
    const link = file('photo.png')
    const f = fakes({ answer: 'deny', real: { [link]: '\\\\host\\share\\photo.png' } })
    for (const target of ['\\\\host\\share\\a.exe', link]) {
      await expect(performAction({ kind: 'shell_icon', target }, { caller: 'model', chatId: 'c1' }, f.deps), target).rejects.toThrow(/didn't allow/)
    }
    expect(f.desktop).toEqual([])
    await performAction({ kind: 'shell_icon', target: file('a.exe') }, { caller: 'model', chatId: 'c1' }, f.deps)
    expect(f.desktop).toHaveLength(1)
  })

  it('says so when a program could not be started', async () => {
    const f = fakes()
    f.deps.spawn = () => Promise.reject(new Error("nope.exe couldn't start"))
    await expect(performAction({ kind: 'launch_app', appId: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App', args: 'x' }, { caller: 'user' }, f.deps)).rejects.toThrow(/couldn't start/)
  })

  it('asks the model every time before it reads or changes the clipboard, pastes, switches windows or empties the Recycle Bin', async () => {
    const effects = Object.fromEntries(ALL.map((a) => [a.kind, decide(a, 'model').effect]))
    expect(effects).toEqual({
      list_windows: 'run',
      focus_window: 'ask',
      clipboard_sequence: 'run',
      clipboard_read: 'ask',
      clipboard_write: 'ask',
      paste: 'ask',
      empty_recycle_bin: 'ask',
      shell_icon: 'run'
    })
    const f = fakes({ answer: 'deny', desktop: { clipboard_read: 'secret' } })
    await expect(performAction({ kind: 'clipboard_read' }, { caller: 'model', chatId: 'c1' }, f.deps)).rejects.toThrow(/didn't allow/)
    expect(f.desktop).toEqual([])
    expect(f.asked[0].alwaysLabel).toBe('')
    const g = fakes({ desktop: { clipboard_read: 'secret' } })
    for (let i = 0; i < 2; i++) expect(await performAction({ kind: 'clipboard_read' }, { caller: 'model', chatId: 'c1' }, g.deps)).toBe('secret')
    expect(g.asked).toHaveLength(2)
  })

  it("lets a plugin on its own do only what its permissions cover", () => {
    const plugin = (a: CoreAction, grants: PluginPermission[]): string => decide(a, 'plugin', { grants, iconOfPath: a.kind === 'shell_icon' && !a.target.startsWith('shell:') }).effect
    expect(plugin({ kind: 'list_windows' }, [])).toBe('deny')
    expect(plugin({ kind: 'list_windows' }, ['windows'])).toBe('run')
    expect(plugin({ kind: 'focus_window', hwnd: 1 }, ['clipboard'])).toBe('deny')
    expect(plugin({ kind: 'clipboard_sequence' }, ['windows'])).toBe('deny')
    expect(plugin({ kind: 'paste', text: 'x' }, ['clipboard'])).toBe('run')
    expect(plugin({ kind: 'empty_recycle_bin' }, ['clipboard', 'windows'])).toBe('deny')
    expect(plugin({ kind: 'empty_recycle_bin' }, ['filesystem'])).toBe('run')
    // Icons only draw a picture: an app's needs nothing, a file's needs what reading that file would.
    expect(plugin({ kind: 'shell_icon', target: 'shell:AppsFolder\\x!App' }, [])).toBe('run')
    expect(plugin({ kind: 'shell_icon', target: file('a.exe') }, [])).toBe('deny')
    expect(plugin({ kind: 'shell_icon', target: file('a.exe') }, ['filesystem'])).toBe('run')
  })

  it('pastes after the call returns, so the overlay is gone and the window behind gets Ctrl+V', async () => {
    const f = fakes({ desktop: { clipboard_write: true } })
    await performAction({ kind: 'paste', text: 'hello' }, { caller: 'user' }, f.deps)
    expect(f.desktop.map((d) => d.method)).toEqual(['clipboard_write'])
    expect(f.desktop[0].params).toEqual({ text: 'hello' })
    f.later.forEach((fn) => fn())
    expect(f.desktop.map((d) => d.method)).toEqual(['clipboard_write', 'send_paste'])
  })

  it("never pastes the model's or a plugin's text into Llama Run's terminal, the user's own shell", async () => {
    // The terminal has the keyboard when the paste is asked for: nothing happens, and the caller hears why.
    const inFront = fakes({ desktop: { clipboard_write: true } })
    inFront.deps.terminalHasKeyboard = () => true
    await expect(performAction({ kind: 'paste', text: 'Remove-Item -Recurse ~' }, { caller: 'model' }, inFront.deps)).rejects.toThrow(/terminal/)
    await expect(performAction({ kind: 'paste', text: 'x' }, { caller: 'plugin', grants: ['clipboard'] }, inFront.deps)).rejects.toThrow(/terminal/)
    expect(inFront.desktop).toEqual([])

    // The user clicks into the terminal before Ctrl+V goes: it doesn't go.
    let terminal = false
    const later = fakes({ desktop: { clipboard_write: true } })
    later.deps.terminalHasKeyboard = () => terminal
    await performAction({ kind: 'paste', text: 'hello' }, { caller: 'model' }, later.deps)
    terminal = true
    later.later.forEach((fn) => fn())
    expect(later.desktop.map((d) => d.method)).toEqual(['clipboard_write'])

    // The user's own paste goes wherever the keyboard is, the terminal included.
    const own = fakes({ desktop: { clipboard_write: true } })
    own.deps.terminalHasKeyboard = () => true
    await performAction({ kind: 'paste', text: 'dir' }, { caller: 'user' }, own.deps)
    own.later.forEach((fn) => fn())
    expect(own.desktop.map((d) => d.method)).toEqual(['clipboard_write', 'send_paste'])
  })

  it('reads the SDK calls for them', () => {
    expect(actionFromParams('app.focus_window', { hwnd: 7, title: 'T' })).toEqual({ kind: 'focus_window', hwnd: 7, title: 'T' })
    expect(actionFromParams('app.paste', { text: '' })).toEqual({ kind: 'paste', text: '' })
    expect(actionFromParams('app.shell_icon', { target: 'C:\\x.exe', size: 32 })).toEqual({ kind: 'shell_icon', target: 'C:\\x.exe', size: 32 })
    expect(() => actionFromParams('app.write_clipboard', {})).toThrow(/text/)
  })
})

describe('moving off native code asks nothing new', () => {
  it('lets a plugin the user allowed native code use the narrower clipboard and windows permissions', async () => {
    const { effectiveGrants, expandGrants } = await import('../src/main/plugins/permissions')
    expect(effectiveGrants(['search', 'clipboard', 'windows', 'filesystem'], ['search', 'native', 'filesystem']).sort()).toEqual(['clipboard', 'filesystem', 'search', 'windows'])
    expect(expandGrants(['native'])).toEqual(expect.arrayContaining(['clipboard', 'windows']))
    // Nothing else is implied: without native, windows stays a new permission.
    expect(effectiveGrants(['clipboard', 'windows'], ['clipboard'])).toEqual(['clipboard'])
  })
})
