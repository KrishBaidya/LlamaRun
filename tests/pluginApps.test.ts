// Plugin windows installed as apps (SDK 1.9): shortcuts, launch arguments, app permissions and removal.
// The shell and the filesystem are fakes: nothing here touches the real Start menu or desktop.
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { ShortcutDetails } from 'electron'

const dialogs = vi.hoisted(() => ({ answers: [] as (Record<string, unknown> | null)[], shown: [] as Record<string, unknown>[] }))
vi.mock('../src/main/plugins/ui/dialogs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/plugins/ui/dialogs')>()),
  showPluginDialog: async (_plugin: unknown, params: Record<string, unknown>) => (dialogs.shown.push(params), dialogs.answers.shift() ?? null)
}))

const windows = vi.hoisted(() => ({ appOpen: false, focused: [] as string[], focusedBy: [] as (string | null | undefined)[], badges: [] as [string, number][] }))
vi.mock('../src/main/plugins/ui/panels', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/plugins/ui/panels')>()),
  focusAppWindow: (id: string, openedBy?: string | null) => (windows.focusedBy.push(openedBy), windows.appOpen ? (windows.focused.push(id), true) : false),
  setAppBadge: (id: string, count: number) => void windows.badges.push([id, count])
}))

const apps = await import('../src/main/plugins/apps')
// chats/service and plugins/host import each other; loading the service first settles the order.
await import('../src/main/chats/service')
const { shell } = await import('electron')
const { pluginDataDir, pluginsDir, userDataPath } = await import('../src/main/paths')
const { settings } = await import('../src/main/settings')
const { pluginHost } = await import('../src/main/plugins/host')
const { pluginApps } = apps
const { hudHost } = await import('../src/main/plugins/ui/hud')
const toasts: string[] = []
vi.spyOn(hudHost, 'toast').mockImplementation((_name, params) => void toasts.push(String(params.message)))
const { validateManifest } = await import('../src/main/plugins/manifest')
const { badgeBitmap, badgeText, monogramBitmap, monogramColour, monogramLetter } = await import('../src/main/plugins/monogram')
const { AppExtras, NO_WINDOWS, PluginApps, aumidFor, appSpec, commandLine, findAppShortcuts, parseCommandLine, opensPanel, windowsOf, driftOf, encodeIco, fileNameFor, fitBounds, jumpTasksFor, pluginActionArg, pluginAppArg, profileArg, sourceAppArg, withoutDrift } = apps
type JumpTask = import('../src/main/plugins/apps').JumpTask

const START = join('F:', 'Users', 'u', 'Start Menu', 'Programs')
const DESKTOP = join('F:', 'Users', 'u', 'Desktop')
const DATA = join('F:', 'profile', 'PluginApps')

/** An in-memory filesystem and a shell that writes shortcuts into it. */
function fakes(launcher = { target: 'C:\\Program Files\\Llama Run\\Llama Run.exe', args: [] as string[] }) {
  const disk = new Map<string, Buffer>()
  const links = new Map<string, ShortcutDetails>()
  const shell = {
    writeShortcutLink: vi.fn((path: string, _op: 'create' | 'replace', options: ShortcutDetails) => {
      links.set(path, options)
      disk.set(path, Buffer.from('lnk'))
      return true
    }),
    readShortcutLink: vi.fn((path: string): ShortcutDetails => {
      const link = links.get(path)
      if (!link) throw new Error('not a shortcut')
      return link
    })
  }
  const files = {
    exists: (p: string) => disk.has(p),
    read: (p: string) => disk.get(p) ?? null,
    write: (p: string, data: Buffer | string) => void disk.set(p, Buffer.from(data)),
    remove: vi.fn((p: string) => void disk.delete(p))
  }
  const toIco = vi.fn((file: string) => (file.endsWith('broken.png') ? null : Buffer.from(`ico:${file}`)))
  const deps = {
    files,
    shell,
    places: () => [START, DESKTOP],
    dataDir: () => DATA,
    launcher: () => launcher,
    toIco,
    defaultIcon: () => 'C:\\Program Files\\Llama Run\\resources\\icon.ico',
    now: () => 1000
  }
  return { disk, links, shell, files, toIco, deps, make: () => new PluginApps(deps) }
}

const spec = (over: Partial<import('../src/main/plugins/apps').AppSpec> = {}) => ({
  id: 'notes',
  name: 'Notes',
  iconFile: 'F:\\plugins\\notes\\icon.png',
  permissions: [] as import('@shared/types').PluginAppPermission[],
  declared: true,
  windows: { panel: true },
  ...over
})

describe('launch arguments', () => {
  it('finds --plugin-app at startup and in a second instance’s argv', () => {
    expect(pluginAppArg(['Llama Run.exe', '--plugin-app=notes'])).toBe('notes')
    // What Electron hands second-instance: Chromium adds its own switches around ours.
    expect(pluginAppArg(['Llama Run.exe', '--allow-file-access-from-files', '--plugin-app=ui_showcase', '--original-process-start-time=1'])).toBe('ui_showcase')
    expect(pluginAppArg(['electron.exe', 'E:\\src\\LlamaRun', '"--plugin-app=a.b-c"'.slice(1, -1)])).toBe('a.b-c')
    expect(pluginAppArg(['Llama Run.exe', '--hidden'])).toBeNull()
  })

  it('ignores ids that are not plugin folder names', () => {
    for (const bad of ['--plugin-app=', '--plugin-app=..', '--plugin-app=a/b', '--plugin-app=..\\x', '--plugin-app=a b', '--plugin-app', '--plugin-apps=x']) {
      expect(pluginAppArg(['x.exe', bad])).toBeNull()
    }
    expect(pluginAppArg(['x.exe', `--plugin-app=${'a'.repeat(101)}`])).toBeNull()
  })

  it('reads a separate profile from shortcuts made in one', () => {
    expect(profileArg(['x.exe', '--llamarun-user-data=F:\\test profile'])).toBe('F:\\test profile')
    expect(profileArg(['x.exe'])).toBeNull()
  })

  it('finds the app folder when running from source, after any switches', () => {
    expect(sourceAppArg(['electron.exe', '.', '--plugin-app=notes'])).toBe('.')
    expect(sourceAppArg(['electron.exe', '--inspect=9334', '--remote-debugging-port=9333', 'E:\\src\\LlamaRun', '--plugin-app=notes'])).toBe('E:\\src\\LlamaRun')
    expect(sourceAppArg(['electron.exe', '--inspect'])).toBeNull()
  })

  it('gives each app its own AppUserModelID', () => {
    expect(aumidFor('notes')).toBe('com.krishbaidya.llamarun.app.notes')
    expect(aumidFor('ui_showcase')).toMatch(/^com\.krishbaidya\.llamarun\.app\.ui-showcase-[0-9a-f]{6}$/)
    expect(aumidFor('ui_showcase')).not.toBe(aumidFor('ui-showcase'))
    expect(aumidFor('x'.repeat(200)).length).toBeLessThanOrEqual(128)
  })

  it('gives a separate profile ids of its own, the same each time', () => {
    const own = aumidFor('notes', undefined)
    const dev = aumidFor('notes', 'E:\\dev\\.devdata')
    expect(dev).toMatch(/^com\.krishbaidya\.llamarun\.app\.notes\.p[0-9a-f]{8}$/)
    expect(dev).not.toBe(own)
    expect(aumidFor('notes', 'e:\\DEV\\.devdata')).toBe(dev)
    expect(aumidFor('x'.repeat(200), 'E:\\dev').length).toBeLessThanOrEqual(128)
  })

  it('quotes what has spaces', () => {
    expect(commandLine('C:\\Program Files\\Llama Run\\Llama Run.exe', ['--plugin-app=notes'])).toBe('"C:\\Program Files\\Llama Run\\Llama Run.exe" --plugin-app=notes')
  })

  it('quotes the way Windows reads it back: backslashes before a quote or at the end are doubled', () => {
    expect(commandLine('x.exe', ['say "hi"'])).toBe('x.exe "say \\"hi\\""')
    expect(commandLine('x.exe', ['C:\\my dir\\'])).toBe('x.exe "C:\\my dir\\\\"')
    expect(commandLine('x.exe', ['a\\"b c'])).toBe('x.exe "a\\\\\\"b c"')
    expect(commandLine('x.exe', ['C:\\plain\\path', ''])).toBe('x.exe C:\\plain\\path ""')
  })
})

describe('installing an app', () => {
  it('writes a Start menu and a desktop shortcut that open the app with its own icon and taskbar identity', () => {
    const f = fakes()
    const record = f.make().install(spec(), [])
    expect(record.shortcuts).toEqual([join(START, 'Notes.lnk'), join(DESKTOP, 'Notes.lnk')])
    for (const path of record.shortcuts) {
      const link = f.links.get(path)!
      expect(link.target).toBe('C:\\Program Files\\Llama Run\\Llama Run.exe')
      expect(link.args).toBe('--plugin-app=notes')
      expect(link.appUserModelId).toBe('com.krishbaidya.llamarun.app.notes')
      expect(link.icon).toBe(record.icon)
      expect(link.iconIndex).toBe(0)
      expect(link.description).toBe('Notes, a Llama Run app')
    }
    // The plugin's PNG became an .ico in Llama Run's own folder.
    expect(dirname(record.icon)).toBe(DATA)
    expect(record.icon).toMatch(/notes-[0-9a-f]{16}\.ico$/)
    expect(f.disk.get(record.icon)!.toString()).toBe('ico:F:\\plugins\\notes\\icon.png')
  })

  it('runs from source with the app folder, and keeps a test profile in the shortcut', () => {
    const f = fakes({ target: 'E:\\src\\node_modules\\electron\\dist\\electron.exe', args: ['E:\\src\\Llama Run', '--llamarun-user-data=F:\\test profile'] })
    const record = f.make().install(spec(), [])
    expect(f.links.get(record.shortcuts[0])!.args).toBe('"E:\\src\\Llama Run" "--llamarun-user-data=F:\\test profile" --plugin-app=notes')
  })

  it('uses Llama Run’s icon when the plugin has none (or it can’t be read)', () => {
    const f = fakes()
    const a = f.make().install(spec({ iconFile: undefined }), [])
    expect(a.icon).toBe('C:\\Program Files\\Llama Run\\resources\\icon.ico')
    const b = f.make().install(spec({ id: 'b', name: 'B', iconFile: 'F:\\b\\broken.png' }), [])
    expect(b.icon).toBe('C:\\Program Files\\Llama Run\\resources\\icon.ico')
    expect([...f.disk.keys()].filter((k) => k.endsWith('.ico'))).toEqual([])
  })

  it('never overwrites a shortcut of the same name that belongs to something else', () => {
    const f = fakes()
    f.disk.set(join(START, 'Notes.lnk'), Buffer.from('someone else'))
    f.links.set(join(START, 'Notes.lnk'), { target: 'C:\\Windows\\notepad.exe' })
    const record = f.make().install(spec(), [])
    expect(record.shortcuts).toEqual([join(START, 'Notes (Llama Run).lnk'), join(DESKTOP, 'Notes.lnk')])
    expect(f.links.get(join(START, 'Notes.lnk'))!.target).toBe('C:\\Windows\\notepad.exe')
  })

  it('makes a file name Windows accepts', () => {
    expect(fileNameFor('Notes: <daily>/weekly?', 'x')).toBe('Notes dailyweekly')
    expect(fileNameFor('CON', 'notes')).toBe('notes')
    expect(fileNameFor('...', 'notes')).toBe('notes')
    expect(fileNameFor('Trailing dots...', 'x')).toBe('Trailing dots')
  })

  it('fails loudly when no shortcut could be written, and remembers nothing', () => {
    const f = fakes()
    f.shell.writeShortcutLink.mockReturnValue(false)
    const store = f.make()
    expect(() => store.install(spec(), [])).toThrow(/Couldn't create shortcuts for Notes/)
    expect(store.get('notes')).toBeNull()
  })

  it('is remembered across restarts', () => {
    const f = fakes()
    f.make().install(spec(), [])
    expect(f.make().get('notes')?.shortcuts).toHaveLength(2)
  })

  it('follows an update that renames it or changes its icon, and does nothing otherwise', () => {
    const f = fakes()
    const store = f.make()
    const first = store.install(spec(), [])
    f.shell.writeShortcutLink.mockClear()
    expect(store.refresh(spec())).toBe(false)
    expect(f.shell.writeShortcutLink).not.toHaveBeenCalled()

    expect(store.refresh(spec({ name: 'Daily Notes', iconFile: 'F:\\plugins\\notes\\new.png' }))).toBe(true)
    const next = store.get('notes')!
    expect(next.shortcuts).toEqual([join(START, 'Daily Notes.lnk'), join(DESKTOP, 'Daily Notes.lnk')])
    expect(f.disk.has(join(START, 'Notes.lnk'))).toBe(false)
    expect(f.disk.has(join(DESKTOP, 'Notes.lnk'))).toBe(false)
    expect(next.icon).not.toBe(first.icon)
    expect(f.disk.has(first.icon)).toBe(false)
    expect(f.disk.has(next.icon)).toBe(true)
  })

  it('rewrites its shortcuts when Llama Run itself moved', () => {
    const launcher = { target: 'C:\\Old\\Llama Run.exe', args: [] as string[] }
    const f = fakes(launcher)
    const store = f.make()
    const record = store.install(spec(), [])
    launcher.target = 'D:\\Apps\\Llama Run\\Llama Run.exe'
    expect(store.refresh(spec())).toBe(true)
    expect(store.get('notes')!.shortcuts).toEqual(record.shortcuts)
    for (const path of record.shortcuts) expect(f.links.get(path)!.target).toBe('D:\\Apps\\Llama Run\\Llama Run.exe')
    expect(store.refresh(spec())).toBe(false)
  })

  it('creates nothing and calls nothing but the shell (no model, no network)', () => {
    const source = readFileSync(join(__dirname, '..', 'src', 'main', 'plugins', 'apps.ts'), 'utf8')
    expect(source).not.toMatch(/from '\.\.\/llm|from '\.\.\/auth|from '\.\.\/server|fetch\(|net\./)
  })
})

describe('app permissions', () => {
  it('keeps only what the app declares, at install and later', () => {
    const f = fakes()
    const store = f.make()
    const declared = ['always_on_top', 'tray'] as const
    expect(store.install(spec({ permissions: [...declared] }), ['tray', 'notifications', 'shortcut']).granted).toEqual(['tray'])
    expect(store.setGranted('notes', ['always_on_top', 'shortcut', 'tray'], [...declared]).granted).toEqual(['always_on_top', 'tray'])
    expect(store.allows('notes', 'always_on_top')).toBe(true)
    expect(store.allows('notes', 'notifications')).toBe(false)
  })

  it('drops permissions an update no longer declares', () => {
    const f = fakes()
    const store = f.make()
    store.install(spec({ permissions: ['tray', 'notifications'] }), ['tray', 'notifications'])
    expect(store.refresh(spec({ permissions: ['notifications'] }))).toBe(true)
    expect(store.get('notes')!.granted).toEqual(['notifications'])
  })

  it('remembers "keep on top" only while it is allowed', () => {
    const f = fakes()
    const store = f.make()
    store.install(spec({ permissions: ['always_on_top'] }), [])
    store.setPinned('notes', true)
    expect(store.get('notes')!.pinned).toBeUndefined()
    store.setGranted('notes', ['always_on_top'], ['always_on_top'])
    store.setPinned('notes', true)
    expect(store.get('notes')!.pinned).toBe(true)
    store.setGranted('notes', [], ['always_on_top'])
    expect(store.get('notes')!.pinned).toBeUndefined()
  })

  it('sets up a keyboard shortcut and a tray icon only when they are allowed, and takes them away', () => {
    const f = fakes()
    const store = f.make()
    const registered = new Map<string, () => void>()
    const trays: { name: string; open: () => void; hide: () => void; destroyed: boolean }[] = []
    const opened: string[] = []
    const extras = new AppExtras(
      store,
      {
        registerShortcut: (accelerator, onPress) => (registered.set(accelerator, onPress), true),
        unregisterShortcut: (accelerator) => void registered.delete(accelerator),
        addTray: (_icon, name, open, hide) => {
          const t = { name, open, hide, destroyed: false }
          trays.push(t)
          return { destroy: () => void (t.destroyed = true) }
        },
        log: () => undefined
      },
      (id) => opened.push(id)
    )
    store.install(spec({ permissions: ['shortcut', 'tray'], shortcut: 'Ctrl+Alt+N' }), [])
    extras.sync()
    expect(registered.size).toBe(0)
    expect(trays).toHaveLength(0)

    store.setGranted('notes', ['shortcut', 'tray'], ['shortcut', 'tray'])
    extras.sync()
    registered.get('Ctrl+Alt+N')!()
    trays[0].open()
    expect(opened).toEqual(['notes', 'notes'])
    expect(trays[0].name).toBe('Notes')

    // "Hide this icon" in the tray's menu turns the tray permission off.
    trays[0].hide()
    expect(trays[0].destroyed).toBe(true)
    expect(store.get('notes')!.granted).toEqual(['shortcut'])

    store.remove('notes')
    extras.sync()
    expect(registered.size).toBe(0)
  })

  it('puts its actions on its taskbar button’s jump list, rewriting it only when they change', () => {
    const f = fakes()
    const store = f.make()
    const lists: [string, JumpTask[] | null][] = []
    let actions = ['New note', 'Search']
    const extras = new AppExtras(
      store,
      {
        registerShortcut: () => true,
        unregisterShortcut: () => undefined,
        addTray: () => ({ destroy: () => undefined }),
        setJumpList: (aumid, tasks) => (lists.push([aumid, tasks]), true),
        launcher: () => ({ target: 'C:\\Program Files\\Llama Run\\Llama Run.exe', args: [] }),
        log: () => undefined
      },
      () => undefined,
      (id) => (id === 'notes' ? actions : [])
    )
    store.install(spec(), [])
    extras.sync()
    expect(lists).toHaveLength(1)
    const [aumid, tasks] = lists[0]
    expect(aumid).toBe('com.krishbaidya.llamarun.app.notes')
    expect(tasks!.map((t) => [t.title, t.args])).toEqual([
      ['New note', '--plugin-app=notes "--plugin-action=New note"'],
      ['Search', '--plugin-app=notes --plugin-action=Search']
    ])
    expect(tasks![0]).toMatchObject({ type: 'task', program: 'C:\\Program Files\\Llama Run\\Llama Run.exe', iconPath: store.get('notes')!.icon, iconIndex: 0 })

    extras.sync()
    expect(lists).toHaveLength(1) // nothing changed
    actions = ['Search']
    extras.sync()
    expect(lists[1][1]!.map((t) => t.title)).toEqual(['Search'])
    actions = []
    extras.sync()
    expect(lists[2]).toEqual([aumid, null])
    actions = ['Search']
    extras.sync()
    store.remove('notes')
    extras.sync()
    expect(lists.at(-1)).toEqual([aumid, null])
  })

  it('reads the action of a jump-list task, and lists at most ten', () => {
    expect(pluginActionArg(['x.exe', '--plugin-app=notes', '--plugin-action=New note'])).toBe('New note')
    expect(pluginActionArg(['x.exe', '"--plugin-action=New note"'])).toBe('New note')
    expect(pluginActionArg(['x.exe', '--plugin-app=notes'])).toBeNull()
    expect(pluginActionArg(['x.exe', '--plugin-action='])).toBeNull()
    expect(pluginActionArg(['x.exe', `--plugin-action=${'a'.repeat(101)}`])).toBeNull()
    expect(pluginActionArg(['x.exe', '--plugin-action=a\nb'])).toBeNull()
    expect(pluginActionArg(['x.exe', '--plugin-action=ends\\'])).toBe('ends\\')
    // Ones that can't survive a command line are dropped before the cap, so they never take a place.
    const bad = ['has "quotes"', 'two\nlines', ' padded', '']
    const many = Array.from({ length: 14 }, (_, i) => `A${i}`)
    const tasks = jumpTasksFor({ id: 'n', name: 'N', icon: 'i.ico' }, [...bad, ...many], { target: 't', args: [] })
    expect(tasks.map((t) => t.title)).toEqual(many.slice(0, 10))
  })

  it('runs exactly the action a task names, backslashes and spaces included', () => {
    for (const action of ['ends\\', 'C:\\my dir\\', 'a \\\\ b', 'New note']) {
      const [task] = jumpTasksFor({ id: 'n', name: 'N', icon: 'i.ico' }, [action], { target: 't', args: [] })
      expect(pluginActionArg(['t', ...parseCommandLine(task.args)])).toBe(action)
    }
  })

  it('writes a jump list Windows refused again on the next sync', () => {
    const f = fakes()
    const store = f.make()
    let accept = false
    const calls: string[] = []
    const extras = new AppExtras(
      store,
      {
        registerShortcut: () => true,
        unregisterShortcut: () => undefined,
        addTray: () => ({ destroy: () => undefined }),
        setJumpList: (aumid) => (calls.push(aumid), accept),
        launcher: () => ({ target: 't', args: [] }),
        log: () => undefined
      },
      () => undefined,
      () => ['New note']
    )
    store.install(spec(), [])
    extras.sync()
    accept = true
    extras.sync()
    extras.sync()
    expect(calls).toHaveLength(2)
  })

  it('keeps a jump list that worked when a later update fails, and tries the update again', () => {
    const f = fakes()
    const store = f.make()
    let accept = true
    let actions = ['New note']
    const calls: unknown[] = []
    const extras = new AppExtras(
      store,
      {
        registerShortcut: () => true,
        unregisterShortcut: () => undefined,
        addTray: () => ({ destroy: () => undefined }),
        setJumpList: (_aumid, tasks) => (calls.push(tasks), accept),
        launcher: () => ({ target: 't', args: [] }),
        log: () => undefined
      },
      () => undefined,
      () => actions
    )
    store.install(spec(), [])
    extras.sync()
    actions = ['New note', 'Search']
    accept = false
    extras.sync()
    extras.sync()
    accept = true
    extras.sync()
    extras.sync()
    expect(calls).toHaveLength(4)
    // Going back to what last worked needs no write.
    actions = ['New note', 'Search']
    extras.sync()
    expect(calls).toHaveLength(4)
  })

  it('keeps the action the user chose to open it with, whatever window opens later', () => {
    const f = fakes()
    const store = f.make()
    store.install(spec(), [])
    store.setPanel('notes', { action: 'Remembered' })
    expect(store.openerOf('notes', 'Declared')).toBe('Remembered')
    store.setOpener('notes', 'Chosen')
    store.setPanel('notes', { tsx: 'Notes', action: 'Another' })
    expect(store.openerOf('notes', 'Declared')).toBe('Chosen')
    expect(store.info(spec({ declared: false, windows: { panel: true } }))?.opensWith).toBe('Chosen')
    // "Its own window" is a choice too.
    store.setOpener('notes', null)
    expect(store.openerOf('notes', 'Declared')).toBeNull()
    expect(store.info(spec({ declared: false, windows: { panel: true } }))?.opensWith).toBeUndefined()
  })

  it('skips an opener the plugin renamed or removed, but keeps "its own window"', () => {
    const f = fakes()
    const store = f.make()
    store.install(spec(), [])
    store.setPanel('notes', { action: 'Old remembered' })
    store.setOpener('notes', 'Old chosen')
    expect(store.openerOf('notes', 'Declared', ['Declared', 'Other'])).toBe('Declared')
    expect(store.openerOf('notes', 'Gone too', ['Other'])).toBeNull()
    store.setPanel('notes', { action: 'Other' })
    expect(store.openerOf('notes', 'Declared', ['Declared', 'Other'])).toBe('Other')
    expect(store.info(spec({ action: 'Declared', actions: ['Declared', 'Other'] }))?.opensWith).toBe('Other')
    store.setOpener('notes', null)
    expect(store.openerOf('notes', 'Declared', ['Declared'])).toBeNull()
    expect(store.hasChosenOpener('notes')).toBe(true)
  })

  it('gives the plugin page and tray the icon its shortcut uses', () => {
    const f = fakes()
    const store = f.make()
    store.install(spec(), [])
    const info = store.info(spec())!
    expect(info.icon).toBe(`data:image/x-icon;base64,${f.disk.get(store.get('notes')!.icon)!.toString('base64')}`)
    expect(store.info(spec({ id: 'other' }))?.icon).toBeUndefined()
  })

  it('sends a small thumbnail of that icon, made once until the icon changes', () => {
    const f = fakes()
    const thumbnail = vi.fn((file: string) => `data:image/png;base64,${Buffer.from(file).toString('base64')}`)
    const store = new PluginApps({ ...f.deps, thumbnail })
    store.install(spec(), [])
    const icon = store.get('notes')!.icon
    expect(store.info(spec())!.icon).toBe(thumbnail.mock.results[0].value)
    store.info(spec())
    expect(thumbnail).toHaveBeenCalledTimes(1)
    expect(thumbnail).toHaveBeenCalledWith(icon)
  })

  it('logs a shortcut another app already took instead of failing', () => {
    const f = fakes()
    const store = f.make()
    const log = vi.fn()
    store.install(spec({ permissions: ['shortcut'], shortcut: 'Ctrl+Alt+N' }), ['shortcut'])
    new AppExtras(store, { registerShortcut: () => false, unregisterShortcut: () => undefined, addTray: () => ({ destroy: () => undefined }), log }, () => undefined).sync()
    expect(log).toHaveBeenCalledWith('Notes: Ctrl+Alt+N is taken by another app')
  })

  it('describes them for the plugin page', () => {
    const f = fakes()
    const store = f.make()
    const s = spec({ permissions: ['notifications', 'shortcut'], shortcut: 'Ctrl+Alt+N' })
    expect(store.info(s)).toMatchObject({ name: 'Notes', declared: true, installed: false, granted: [], shortcut: 'Ctrl+Alt+N' })
    expect(store.info(s)!.permissions.map((p) => p.id)).toEqual(['notifications', 'shortcut'])
    // A plugin that declares no app, isn't installed as one and can't open a window shows nothing.
    expect(store.info(spec({ declared: false, permissions: [], windows: NO_WINDOWS }))).toBeUndefined()
  })

  it('offers an app for every plugin that can open a Llama Run window, declared or not', () => {
    const store = fakes().make()
    expect(store.info(spec({ declared: false, windows: { panel: true } }))).toMatchObject({ declared: false, installed: false })
    expect(store.info(spec({ action: 'Open' }))!.opensWith).toBe('Open')
  })
})

describe('which plugins can open a window', () => {
  const folderWith = (files: Record<string, string>): string => {
    const dir = mkdtempSync(join(tmpdir(), 'lr-windows-'))
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true })
      writeFileSync(join(dir, rel), text)
    }
    return dir
  }

  it("finds Llama Run windows in its code; overlays and windows of its own (tkinter, Qt) don't count", () => {
    expect(windowsOf(folderWith({ 'p/__init__.py': 'from llamarun import ui\npanel = ui.panel("Notes", tsx="notes.tsx")\n' }))).toEqual({ panel: true })
    expect(windowsOf(folderWith({ 'p/__init__.py': 'from llamarun import ui\nui.hud("hi")\nui.toast("x")\n' }))).toEqual(NO_WINDOWS)
    expect(windowsOf(folderWith({ 'p/__init__.py': 'import tkinter as tk\n' }))).toEqual(NO_WINDOWS)
    // Panels it declares count; its installed packages and tests don't.
    expect(windowsOf(folderWith({ 'p/__init__.py': '' }), { main: 'main.tsx' })).toEqual({ panel: true })
    expect(windowsOf(folderWith({ '.deps/x/x.py': 'ui.panel("x")\n', 'tests/t.py': 'ui.panel("t")\n', 'p/__init__.py': 'x = 1\n' }))).toEqual(NO_WINDOWS)
  })

  it('reads panel imported by name, and not one in a comment', () => {
    expect(opensPanel('from llamarun.ui import panel\nw = panel("Notes")\n')).toBe(true)
    expect(opensPanel('from llamarun.ui import (\n    Panel,\n    panel as open_window,\n)\nopen_window("Notes")\n')).toBe(true)
    expect(opensPanel('from llamarun.ui import panel\n')).toBe(false)
    expect(opensPanel('from llamarun.ui import toast\nx.panel("a")\n')).toBe(false)
    expect(opensPanel('# ui.panel("Notes") would open a window\n    # ui.panel("x")\n')).toBe(false)
  })

  it('skips huge files and never follows a link out of the folder', () => {
    const outside = folderWith({ 'w.py': 'from llamarun import ui\nui.panel("x")\n' })
    const linked = folderWith({ 'p/__init__.py': 'x = 1\n' })
    symlinkSync(outside, join(linked, 'p', 'elsewhere'), 'junction')
    expect(windowsOf(linked)).toEqual(NO_WINDOWS)
    const huge = folderWith({ 'p/big.py': `${'#'.repeat(600_000)}\nui.panel("x")\n` })
    expect(windowsOf(huge)).toEqual(NO_WINDOWS)
  })
})

describe('which window is the app', () => {
  it('is the one the plugin marks, or the one that opened as the app before', () => {
    const f = fakes()
    const store = f.make()
    store.install(spec(), [])
    expect(store.isAppPanel('notes', { app: true, title: 'Anything' })).toBe(true)
    expect(store.isAppPanel('notes', { tsx: 'Notes', title: 'Notes' })).toBe(false)
    store.setPanel('notes', { tsx: 'Notes' })
    expect(store.isAppPanel('notes', { tsx: 'Notes', title: 'Renamed' })).toBe(true)
    expect(store.isAppPanel('notes', { tsx: 'Other', title: 'Notes' })).toBe(false)
    store.setPanel('notes', { tsx: undefined, title: 'Counter' })
    expect(store.isAppPanel('notes', { title: 'Counter' })).toBe(true)
    expect(store.isAppPanel('notes', { title: 'Counter', tsx: 'X' })).toBe(false)
  })
})

describe('window size and place', () => {
  const screens = [{ x: 0, y: 0, width: 1920, height: 1040 }]

  it('opens where it was', () => {
    expect(fitBounds({ x: 100, y: 80, width: 500, height: 600, maximized: false }, screens, { width: 480, height: 560 })).toEqual({ x: 100, y: 80, width: 500, height: 600, maximized: false })
    expect(fitBounds({ x: 100, y: 80, width: 500, height: 600, maximized: true }, screens, { width: 480, height: 560 }).maximized).toBe(true)
  })

  it('lets Windows place it when its title bar is off every screen (a monitor was unplugged)', () => {
    const fit = fitBounds({ x: 2500, y: 100, width: 500, height: 600 }, screens, { width: 480, height: 560 })
    expect(fit).toEqual({ width: 500, height: 600, maximized: false })
    // Only its bottom edge showing at the top: the title bar can't be grabbed.
    expect(fitBounds({ x: 100, y: -590, width: 500, height: 600 }, screens, { width: 480, height: 560 }).x).toBeUndefined()
  })

  it('first opens at the size the app asks for, never bigger than the screen', () => {
    expect(fitBounds(undefined, screens, { width: 720, height: 900 })).toEqual({ width: 720, height: 900, maximized: false })
    expect(fitBounds(undefined, [{ x: 0, y: 0, width: 1280, height: 680 }], { width: 1600, height: 1200 })).toEqual({ width: 1280, height: 680, maximized: false })
  })
})

describe('window size that does not creep', () => {
  it('takes off what Windows added to a new window, so it reopens at the size it was left', () => {
    // A frameless window at 125% scaling comes out 6 x 9 bigger than asked.
    const open = (asked: { x: number; y: number; width: number; height: number }) => ({ ...asked, width: asked.width + 6, height: asked.height + 9 })
    let saved = { x: 140, y: 120, width: 600, height: 480 }
    for (let i = 0; i < 3; i++) {
      const got = open(saved)
      const drift = driftOf(saved, got)
      expect(drift).toEqual({ x: 0, y: 0, width: 6, height: 9 })
      saved = withoutDrift(got, drift)
    }
    expect(saved).toEqual({ x: 140, y: 120, width: 600, height: 480 })
  })

  it('ignores a difference that is Windows fitting the window to a screen, and a position it chose', () => {
    expect(driftOf({ width: 1600, height: 1200 }, { x: 0, y: 0, width: 1280, height: 680 })).toEqual({ x: 0, y: 0, width: 0, height: 0 })
    expect(driftOf({ x: 5000, y: 10, width: 500, height: 400 }, { x: 900, y: 10, width: 502, height: 401 })).toEqual({ x: 0, y: 0, width: 2, height: 1 })
    expect(withoutDrift({ x: 1, y: 2, width: 3, height: 4, maximized: true }, undefined)).toEqual({ x: 1, y: 2, width: 3, height: 4 })
  })
})

describe('removing an app', () => {
  it('deletes its shortcuts and icon and forgets it', () => {
    const f = fakes()
    const store = f.make()
    const record = store.install(spec(), [])
    expect(store.remove('notes')).toBe(true)
    for (const path of [...record.shortcuts, record.icon]) expect(f.disk.has(path)).toBe(false)
    expect(store.get('notes')).toBeNull()
    expect(f.make().get('notes')).toBeNull()
    expect(store.remove('notes')).toBe(false)
  })

  it('leaves a file alone that no longer opens this app', () => {
    const f = fakes()
    const store = f.make()
    const record = store.install(spec(), [])
    // The user replaced the desktop shortcut with something else of the same name.
    f.links.set(record.shortcuts[1], { target: 'C:\\Windows\\notepad.exe', args: '' })
    store.remove('notes')
    expect(f.disk.has(record.shortcuts[0])).toBe(false)
    expect(f.disk.has(record.shortcuts[1])).toBe(true)
  })

  it('never deletes Llama Run’s own icon', () => {
    const f = fakes()
    const store = f.make()
    store.install(spec({ iconFile: undefined }), [])
    store.remove('notes')
    expect(f.files.remove).not.toHaveBeenCalledWith('C:\\Program Files\\Llama Run\\resources\\icon.ico')
  })
})

describe('the uninstaller', () => {
  const EXE = 'C:\\Program Files\\Llama Run\\Llama Run.exe'
  const START = 'C:\\Users\\u\\Start Menu\\Programs'
  const DESK = 'C:\\Users\\u\\Desktop'

  it('reads arguments the way Windows does', () => {
    expect(parseCommandLine('"--plugin-app=notes" --x')).toEqual(['--plugin-app=notes', '--x'])
    expect(parseCommandLine('"say \\"--plugin-app=notes\\""')).toEqual(['say "--plugin-app=notes"'])
    expect(parseCommandLine('"C:\\my dir\\\\" b')).toEqual(['C:\\my dir\\', 'b'])
    expect(parseCommandLine('a\\\\\\"b')).toEqual(['a\\"b'])
    expect(parseCommandLine('  ')).toEqual([])
  })

  it('finds only links that run this Llama Run.exe with a real --plugin-app argument', () => {
    const links: Record<string, { target?: string; args?: string } | null> = {
      [`${START}\\Notes.lnk`]: { target: EXE, args: '"--plugin-app=notes"' },
      [`${DESK}\\Notes [x].LNK`]: { target: 'c:\\program files\\llama run\\LLAMA RUN.exe', args: '--plugin-app=notes --llamarun-user-data="E:\\dev"' },
      [`${START}\\Llama Run.lnk`]: { target: EXE, args: '' }, // Llama Run's own shortcut
      [`${START}\\Lookalike.lnk`]: { target: 'C:\\Other.exe', args: '--plugin-app=notes' },
      [`${START}\\Quoted.lnk`]: { target: EXE, args: '"note: --plugin-app=notes"' }, // only text inside one argument
      [`${START}\\Prefix.lnk`]: { target: EXE, args: '--plugin-application' },
      [`${START}\\Junction.lnk`]: { target: EXE, args: '--plugin-app=notes' }, // not a plain file
      [`${START}\\Broken.lnk`]: null,
      [`${START}\\notes.txt`]: { target: EXE, args: '--plugin-app=notes' }
    }
    const scan = {
      list: (dir: string) => Object.keys(links).filter((p) => p.startsWith(`${dir}\\`)).map((p) => p.slice(dir.length + 1)),
      isPlainFile: (p: string) => !p.endsWith('Junction.lnk'),
      read: (p: string) => links[p] ?? null
    }
    expect(findAppShortcuts([START, DESK], EXE, scan)).toEqual([`${START}\\Notes.lnk`, `${DESK}\\Notes [x].LNK`])
  })

  it('runs Llama Run itself to do it, except on updates, and says so when that fails', () => {
    const nsh = readFileSync(join(__dirname, '..', 'resources', 'installer.nsh'), 'utf8')
    expect(nsh).toMatch(/\$\{ifNot\} \$\{isUpdated\}[\s\S]*ExecWait '"\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}" --uninstall-app-shortcuts' \$0[\s\S]*\$0 != 0[\s\S]*DetailPrint/)
    expect(nsh).not.toContain('powershell')
    expect(apps.UNINSTALL_SHORTCUTS_ARG).toBe('--uninstall-app-shortcuts')
  })
})

describe('icons', () => {
  it('packs PNGs into an .ico', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47])
    const ico = encodeIco([
      { size: 16, png },
      { size: 256, png }
    ])
    expect(ico.readUInt16LE(2)).toBe(1) // icon
    expect(ico.readUInt16LE(4)).toBe(2) // two images
    expect(ico.readUInt8(6)).toBe(16)
    expect(ico.readUInt8(6 + 16)).toBe(0) // 256 is written as 0
    expect(ico.readUInt32LE(6 + 12)).toBe(6 + 32) // first image right after the directory
    expect(ico.subarray(6 + 32, 6 + 36)).toEqual(png)
    expect(ico.length).toBe(6 + 32 + 8)
  })

  it('draws the initial of a plugin with no icon instead of using Llama Run’s', () => {
    const f = fakes()
    const monogram = vi.fn((name: string) => Buffer.from(`mono:${name[0]}`))
    const made = new PluginApps({ ...f.deps, monogram })
    const record = made.install(spec({ iconFile: undefined }), [])
    expect(monogram).toHaveBeenCalledWith('Notes', 'notes')
    expect(record.icon).toMatch(/^F:\\profile\\PluginApps\\notes-[0-9a-f]{16}\.ico$/)
    expect(f.disk.get(record.icon)?.toString()).toBe('mono:N')
    // An unreadable icon.png gets the initial too.
    expect(made.install(spec({ iconFile: 'F:\\plugins\\notes\\broken.png' }), []).icon).toBe(record.icon)
    // Shipping an icon later rewrites the shortcuts with it.
    expect(made.refresh(spec())).toBe(true)
    expect(made.get('notes')!.icon).not.toBe(record.icon)
  })

  it('picks the letter and colour', () => {
    expect(monogramLetter('Édith', 'edith')).toBe('E')
    expect(monogramLetter('日本メモ', 'jp_notes')).toBe('J')
    expect(monogramLetter('3D viewer', 'x')).toBe('3')
    expect(monogramLetter('—', '_')).toBeNull()
    expect(monogramColour('notes')).toEqual(monogramColour('notes'))
    const colours = new Set(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].map((id) => monogramColour(id).join()))
    expect(colours.size).toBeGreaterThan(3)
  })

  it('renders a letter as white on the colour, inside a rounded square', () => {
    const size = 64
    const px = monogramBitmap('H', [0x2f, 0x5d, 0xa8], size)!
    const at = (x: number, y: number) => [...px.subarray((y * size + x) * 4, (y * size + x) * 4 + 4)]
    expect(px.length).toBe(size * size * 4)
    expect(at(0, 0)[3]).toBe(0) // the corner is rounded off
    expect(at(4, 32)).toEqual([0xa8, 0x5d, 0x2f, 255]) // background, BGRA
    expect(at(32, 32)).toEqual([255, 255, 255, 255]) // the bar of the H
    expect(monogramBitmap('é', [0, 0, 0], size)).toBeNull()
  })

  it('draws a taskbar badge: 1 to 9, then 9+, white on red', () => {
    expect([0, -1, NaN, 1, 9, 10, 250].map(badgeText)).toEqual([null, null, null, '1', '9', '9+', '9+'])
    expect(badgeBitmap(0)).toBeNull()
    const size = 32
    const px = badgeBitmap(1, size)!
    const at = (x: number, y: number) => [...px.subarray((y * size + x) * 4, (y * size + x) * 4 + 4)]
    expect(at(0, 0)[3]).toBe(0) // outside the circle
    expect(at(4, 16)).toEqual([0x2f, 0x2f, 0xd3, 255]) // red, BGRA
    expect(at(16, 16).slice(0, 3)).toEqual([255, 255, 255]) // the stem of the 1
  })
})

describe('the manifest', () => {
  const base = {
    name: 'Notes',
    description: 'd',
    version: '1.0.0',
    author: 'Plugin Creator',
    sdk_version: '1.9',
    entry: { module: 'notes', class: 'Notes' },
    permissions: [],
    actions: { 'Open notes': 'on_open' }
  }

  it('reads "app": name, icon, size, the action that opens it, permissions and shortcut', () => {
    const m = validateManifest({
      ...base,
      app: { name: 'Daily Notes', icon: 'assets/app.png', width: 720, height: 900, action: 'Open notes', permissions: ['tray', 'shortcut', 'tray'], shortcut: 'Ctrl+Alt+N' }
    })
    expect(m.app).toEqual({ name: 'Daily Notes', icon: 'assets/app.png', width: 720, height: 900, action: 'Open notes', permissions: ['tray', 'shortcut'], shortcut: 'Ctrl+Alt+N' })
    expect(validateManifest({ ...base, app: {} }).app).toEqual({ permissions: [] })
    expect(validateManifest(base).app).toBeUndefined()
  })

  it('says what is wrong', () => {
    expect(() => validateManifest({ ...base, app: { permissions: ['camera'] } })).toThrow(/app permissions are/)
    expect(() => validateManifest({ ...base, app: { permissions: ['shortcut'] } })).toThrow(/needs "app.shortcut"/)
    expect(() => validateManifest({ ...base, app: { shortcut: 'N' } })).toThrow(/at least one modifier/)
    expect(() => validateManifest({ ...base, app: { icon: '../../evil.png' } })).toThrow(/inside the plugin folder/)
    expect(() => validateManifest({ ...base, app: { icon: 'C:\\evil.png' } })).toThrow(/inside the plugin folder/)
    expect(() => validateManifest({ ...base, app: { icon: 'icon.svg' } })).toThrow(/\.png or \.ico/)
    expect(() => validateManifest({ ...base, app: { action: 'Missing' } })).toThrow(/"app.action" must be one of "actions"/)
    expect(() => validateManifest({ ...base, app: { width: 10 } })).toThrow()
  })

  it('takes the icon from "app.icon" inside the folder, else icon.png', () => {
    const files = new Set([join('F:', 'p', 'icon.png'), join('F:', 'p', 'assets', 'app.png')])
    const has = (p: string) => files.has(p)
    expect(appSpec({ id: 'p', name: 'P', folder: join('F:', 'p'), app: { permissions: [], icon: 'assets/app.png' } }, has).iconFile).toBe(join('F:', 'p', 'assets', 'app.png'))
    expect(appSpec({ id: 'p', name: 'P', folder: join('F:', 'p'), app: { permissions: [], icon: 'missing.png' } }, has).iconFile).toBe(join('F:', 'p', 'icon.png'))
    expect(appSpec({ id: 'p', name: 'P', folder: join('F:', 'p') }, has)).toMatchObject({ name: 'P', declared: false, permissions: [] })
  })
})

describe('through the plugin host', () => {
  const links = new Map<string, ShortcutDetails>()
  Object.assign(shell, {
    writeShortcutLink: vi.fn((path: string, _op: string, options: ShortcutDetails) => {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, 'lnk')
      links.set(path, options)
      return true
    }),
    readShortcutLink: vi.fn((path: string) => links.get(path) ?? {})
  })
  process.env.LLAMARUN_SHORTCUTS_DIR = userDataPath('shortcuts')

  const plugin = (id: string, app?: Record<string, unknown>, extra: { actions?: Record<string, string>; code?: string } = {}) => {
    const folder = join(pluginsDir(), id)
    mkdirSync(folder, { recursive: true })
    writeFileSync(
      join(folder, 'plugin.json'),
      JSON.stringify({ name: id, description: 'd', version: '1.0.0', author: 'a', sdk_version: '1.9', entry: { module: id, class: 'P' }, permissions: [], ...(app ? { app } : {}), ...(extra.actions ? { actions: extra.actions } : {}) })
    )
    if (extra.code !== undefined) {
      mkdirSync(join(folder, id), { recursive: true })
      writeFileSync(join(folder, id, '__init__.py'), extra.code)
    }
    settings.set({ pluginGrants: { ...settings.get('pluginGrants'), [id]: [] } })
  }

  it('installs from the plugin page without asking when the app asks for nothing extra, and uninstalling the plugin deletes its shortcuts', async () => {
    plugin('notes_app', { name: 'Notes' })
    await pluginHost.reload()
    expect(pluginHost.list.find((p) => p.id === 'notes_app')?.app).toMatchObject({ declared: true, installed: false })

    const list = await pluginHost.installApp('notes_app')
    expect(list.find((p) => p.id === 'notes_app')?.app?.installed).toBe(true)
    const shortcuts = pluginApps.get('notes_app')!.shortcuts
    expect(shortcuts.map((p) => p.replace(userDataPath('shortcuts'), ''))).toEqual([join('\\Start Menu', 'Notes.lnk'), join('\\Desktop', 'Notes.lnk')])
    expect(shortcuts.every((p) => readFileSync(p, 'utf8') === 'lnk')).toBe(true)
    expect(links.get(shortcuts[0])!.args).toContain('--plugin-app=notes_app')

    await pluginHost.remove('notes_app')
    expect(pluginApps.get('notes_app')).toBeNull()
    for (const p of shortcuts) expect(() => readFileSync(p)).toThrow()
  })

  it('"Remove app" deletes the shortcuts and keeps the plugin', async () => {
    plugin('timer_app', { name: 'Timer', permissions: ['always_on_top'] })
    await pluginHost.reload()
    await pluginHost.installApp('timer_app', { granted: ['always_on_top'] })
    expect(pluginHost.list.find((p) => p.id === 'timer_app')?.app?.granted).toEqual(['always_on_top'])
    const shortcuts = pluginApps.get('timer_app')!.shortcuts
    await pluginHost.removeApp('timer_app')
    for (const p of shortcuts) expect(() => readFileSync(p)).toThrow()
    expect(pluginHost.list.find((p) => p.id === 'timer_app')).toMatchObject({ app: { installed: false } })
  })

  it('takes the app away when its plugin vanished outside Llama Run, the next time it is opened', async () => {
    plugin('gone_app', { name: 'Gone' })
    await pluginHost.reload()
    await pluginHost.installApp('gone_app')
    const { rmSync } = await import('node:fs')
    rmSync(join(pluginsDir(), 'gone_app'), { recursive: true, force: true })
    await pluginHost.reload()
    await pluginHost.openApp('gone_app')
    expect(pluginApps.get('gone_app')).toBeNull()
    expect(toasts).toContain("Gone isn't installed any more")
  })

  it('offers an app for a plugin with a Llama Run window that declares none, and opens it with the action the user picks', async () => {
    plugin('tk_clock', undefined, { actions: { 'Show clock': 'show', Reset: 'reset' }, code: 'from llamarun import ui\nclock = ui.panel("Clock", tsx="clock.tsx")\n' })
    plugin('quiet_tool', undefined, { code: 'import tkinter\n' })
    await pluginHost.reload()
    expect(pluginHost.list.find((p) => p.id === 'tk_clock')?.app).toMatchObject({ declared: false, installed: false })
    expect(pluginHost.list.find((p) => p.id === 'quiet_tool')?.app).toBeUndefined()

    // An action it doesn't have is dropped.
    await pluginHost.installApp('tk_clock', { hint: { action: 'Nope' } })
    expect(pluginApps.get('tk_clock')!.panel?.action).toBeUndefined()
    await pluginHost.setAppAction('tk_clock', 'Show clock')
    expect(pluginHost.list.find((p) => p.id === 'tk_clock')?.app?.opensWith).toBe('Show clock')
    await expect(pluginHost.setAppAction('tk_clock', 'Nope')).rejects.toThrow(/no action "Nope"/)
    await pluginHost.setAppAction('tk_clock', null)
    expect(pluginHost.list.find((p) => p.id === 'tk_clock')?.app?.opensWith).toBeUndefined()
    await expect(pluginHost.setAppAction('quiet_tool', null)).rejects.toThrow(/isn't installed as an app/)
    await pluginHost.remove('tk_clock')
    await pluginHost.remove('quiet_tool')
  })

  it('brings an open app window forward instead of asking the plugin again', async () => {
    const code = [
      'import llamarun',
      'from llamarun import app',
      'class P(llamarun.Plugin):',
      '    def on_app_open(self):',
      '        with open(app.get_data_dir() / "opened", "a") as f:',
      '            f.write("x")',
      ''
    ].join('\n')
    plugin('focus_app', { name: 'Focus' }, { code })
    await pluginHost.reload()
    await pluginHost.installApp('focus_app')
    const opened = () => {
      try {
        return readFileSync(join(pluginDataDir(), 'focus_app', 'opened'), 'utf8').length
      } catch {
        return 0
      }
    }
    // No window yet: the plugin is asked (as it starts, then while it runs).
    await pluginHost.openApp('focus_app')
    await pluginHost.openApp('focus_app')
    expect(opened()).toBe(2)
    // Its window is open: that window comes forward and the plugin isn't asked.
    windows.appOpen = true
    await pluginHost.openApp('focus_app')
    expect(windows.focused).toEqual(['focus_app'])
    expect(opened()).toBe(2)
    windows.appOpen = false
    await pluginHost.remove('focus_app')
  }, 60_000)

  it('runs the action of a jump-list task, starting the plugin if needed, and not one it no longer has', async () => {
    const code = [
      'import llamarun',
      'from llamarun import app',
      'class P(llamarun.Plugin):',
      '    def new_note(self):',
      '        with open(app.get_data_dir() / "ran", "a") as f:',
      '            f.write("n")',
      '    def on_app_open(self):',
      '        with open(app.get_data_dir() / "ran", "a") as f:',
      '            f.write("o")',
      ''
    ].join('\n')
    plugin('task_app', { name: 'Tasks' }, { code, actions: { 'New note': 'new_note' } })
    await pluginHost.reload()
    await pluginHost.installApp('task_app')
    const ran = () => {
      try {
        return readFileSync(join(pluginDataDir(), 'task_app', 'ran'), 'utf8')
      } catch {
        return ''
      }
    }
    await pluginHost.openApp('task_app', { action: 'New note' })
    await pluginHost.openApp('task_app', { action: 'New note' })
    expect(ran()).toBe('nn')
    toasts.length = 0
    await pluginHost.openApp('task_app', { action: 'Gone' })
    expect(ran()).toBe('nn')
    expect(toasts).toContain('Tasks has no “Gone” any more')
    await pluginHost.remove('task_app')
  }, 60_000)

  it('opens with the action the user chose, even when a window remembered from another action exists', async () => {
    const code = [
      'import llamarun',
      'from llamarun import app, ui',
      'class P(llamarun.Plugin):',
      '    def on_load(self):',
      '        self.gone = ui.panel("Gone", view=ui.View())',
      '    def _mark(self, c):',
      '        with open(app.get_data_dir() / "ran", "a") as f:',
      '            f.write(c)',
      '    def show(self):',
      '        self._mark("s")',
      '    def other(self):',
      '        self._mark("o")',
      ''
    ].join('\n')
    plugin('chosen_app', undefined, { code: `${code}# ui.panel("x") in a comment doesn't count\nfrom llamarun import ui\nif False:\n    ui.panel("Chosen")\n`, actions: { Show: 'show', Other: 'other' } })
    await pluginHost.reload()
    await pluginHost.installApp('chosen_app', { opener: 'Show' })
    // The window last opened from "Other": the plugin still has it, but the user's choice wins.
    pluginApps.setPanel('chosen_app', { title: 'Gone', action: 'Other' })
    windows.focusedBy.length = 0
    await pluginHost.openApp('chosen_app')
    expect(readFileSync(join(pluginDataDir(), 'chosen_app', 'ran'), 'utf8')).toBe('s')
    // And only a window "Show" opened is brought forward as the app.
    expect(windows.focusedBy).toEqual(['Show'])
    expect(pluginHost.list.find((p) => p.id === 'chosen_app')?.app?.opensWith).toBe('Show')
    await pluginHost.remove('chosen_app')
  }, 60_000)

  it('opens one window for overlapping launches, and asks a plugin started for a shortcut once', async () => {
    const code = [
      'import llamarun',
      'from llamarun import app',
      'class P(llamarun.Plugin):',
      '    def on_app_open(self):',
      '        with open(app.get_data_dir() / "opened", "a") as f:',
      '            f.write("x")',
      ''
    ].join('\n')
    plugin('twice_app', { name: 'Twice' }, { code })
    await pluginHost.reload()
    await pluginHost.installApp('twice_app')
    const opened = () => {
      try {
        return readFileSync(join(pluginDataDir(), 'twice_app', 'opened'), 'utf8').length
      } catch {
        return 0
      }
    }
    await Promise.all([pluginHost.openApp('twice_app'), pluginHost.openApp('twice_app'), pluginHost.openApp('twice_app')])
    expect(opened()).toBe(1)
    // As Llama Run starts from its shortcut: expected before plugins load; it opened no window as it loaded, so it is asked.
    const inside = pluginHost as unknown as { records: Map<string, unknown>; stopPlugin(record: unknown): Promise<void> }
    await inside.stopPlugin(inside.records.get('twice_app'))
    pluginHost.expectApp('twice_app')
    await pluginHost.openApp('twice_app')
    expect(opened()).toBeGreaterThanOrEqual(2)
    await pluginHost.remove('twice_app')
  }, 60_000)

  it('shows a taskbar badge only for an app the user let notify', async () => {
    const code = ['import llamarun', 'from llamarun import ui', 'class P(llamarun.Plugin):', '    def bump(self):', '        ui.badge(4)', ''].join('\n')
    plugin('badge_app', { name: 'Inbox', permissions: ['notifications'] }, { code, actions: { Bump: 'bump' } })
    await pluginHost.reload()
    await pluginHost.installApp('badge_app', { granted: [] })
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 50 && !done(); i++) await new Promise((r) => setTimeout(r, 50))
    }
    windows.badges.length = 0
    await pluginHost.openApp('badge_app', { action: 'Bump' })
    await new Promise((r) => setTimeout(r, 300))
    expect(windows.badges).toEqual([])
    await pluginHost.setAppPermissions('badge_app', ['notifications'])
    await pluginHost.openApp('badge_app', { action: 'Bump' })
    await until(() => windows.badges.length > 0)
    expect(windows.badges).toEqual([['badge_app', 4]])
    await pluginHost.remove('badge_app')
  }, 60_000)

  it('asks about extra app permissions once, at install, and installs nothing when cancelled', async () => {
    plugin('clock_app', { name: 'Clock', permissions: ['always_on_top', 'notifications'] })
    await pluginHost.reload()
    dialogs.shown.length = 0
    dialogs.answers.push(null)
    await pluginHost.installApp('clock_app')
    expect(dialogs.shown).toHaveLength(1)
    expect(pluginApps.get('clock_app')).toBeNull()

    dialogs.answers.push({ always_on_top: true, notifications: false })
    await pluginHost.installApp('clock_app')
    expect(dialogs.shown).toHaveLength(2)
    expect((dialogs.shown[1].fields as { props: { name: string } }[]).map((f) => f.props.name)).toEqual(['always_on_top', 'notifications'])
    expect(pluginApps.get('clock_app')!.granted).toEqual(['always_on_top'])

    // Installing again (or from the install card, which already asked) doesn't ask.
    await pluginHost.installApp('clock_app')
    await pluginHost.installApp('clock_app', { granted: [] })
    expect(dialogs.shown).toHaveLength(2)
    // The plugin page's switches change them without a prompt, within what it declares.
    await pluginHost.setAppPermissions('clock_app', ['notifications', 'tray'])
    expect(pluginApps.get('clock_app')!.granted).toEqual(['notifications'])
    expect(dialogs.shown).toHaveLength(2)
    await pluginHost.remove('clock_app')
  })
})
