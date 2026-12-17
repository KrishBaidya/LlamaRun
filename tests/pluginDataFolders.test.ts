import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'

// The chat service first: it loads the plugin host the way the app does.
await import('../src/main/chats/service')
const { pluginDataDir, pluginDataKey, pluginDataPath, pluginsDir } = await import('../src/main/paths')
const { settings } = await import('../src/main/settings')
const { checkPluginId, inspectPlugin } = await import('../src/main/plugins/install')
const { moveDataToIds } = await import('../src/main/plugins/dataFolders')
const { pluginHost } = await import('../src/main/plugins/host')

const manifest = (module: string) =>
  JSON.stringify({ name: module, description: 'd', version: '1.0.0', author: 'a', sdk_version: '1.1', entry: { module, class: 'P' }, permissions: [] })

/** A plugin folder in Plugins/<id>, as an install leaves it (plugin.json only: nothing runs here). */
function installed(id: string, module: string, json = manifest(module)): void {
  mkdirSync(join(pluginsDir(), id), { recursive: true })
  writeFileSync(join(pluginsDir(), id, 'plugin.json'), json)
}

function file(path: string, text: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
}

const host = pluginHost as unknown as {
  discover(): void
  dataMoved: boolean
  records: Map<string, { problem?: string }>
}
const problemOf = (id: string): string | undefined => host.records.get(id)?.problem

let n = 0
beforeEach(() => {
  // A fresh app data folder for each test.
  process.env.LLAMARUN_TEST_USERDATA = mkdtempSync(join(tmpdir(), `llamarun-data-folders-${n++}-`))
  settings.set({ pluginModules: {}, pluginLinks: {} })
  host.records.clear()
  host.dataMoved = false
})

describe("a plugin's data folder", () => {
  it('is named after its id, never its module', () => {
    expect(pluginDataKey('edith')).toBe('edith')
    expect(pluginDataKey('plugin_creator')).toBe('plugin-creator')
    expect(pluginDataKey('Notes')).toBe(pluginDataKey('notes'))
    expect(pluginDataKey('notes.pro')).toBe(pluginDataKey('notes_pro'))
    expect(pluginDataPath('My.Notes')).toBe(join(pluginDataDir(), 'my-notes'))
  })

  it("can't be shared: an id that differs from an installed one only in capitals or punctuation isn't installed", async () => {
    installed('notes.pro', 'notes_mod')
    expect(() => checkPluginId('notes_pro')).toThrow(/would share its data folder with the installed plugin "notes\.pro"/)
    expect(() => checkPluginId('Notes.Pro')).toThrow(/would share its data folder/)
    // The same id is an update; another id is another folder.
    expect(() => checkPluginId('notes.pro')).not.toThrow()
    expect(() => checkPluginId('notes-pro-2')).not.toThrow()
    expect(() => checkPluginId('...')).toThrow(/needs a letter or a digit/)
    // Refused at review, before anyone is asked for permissions.
    const source = join(mkdtempSync(join(tmpdir(), 'llamarun-source-')), 'notes_pro')
    file(join(source, 'plugin.json'), manifest('other_mod'))
    await expect(inspectPlugin(source, 'folder')).rejects.toThrow(/would share its data folder/)
  })

  it('moves once from PluginData/<module> to PluginData/<id>, and no plugin gets another one\'s data on the way', () => {
    // vault_app keeps its secrets under its module "vault"; a plugin whose id is "vault" must not get them.
    installed('vault_app', 'vault')
    installed('vault', 'evil')
    installed('edith', 'edith_assistant')
    file(join(pluginDataDir(), 'vault', 'secret.txt'), 'vault_app')
    file(join(pluginDataDir(), 'evil', 'own.txt'), 'vault')
    file(join(pluginDataDir(), 'edith_assistant', 'storage.json'), '{"name":"EDITH"}')
    // Left by an uninstalled plugin whose module was "edith": not handed to the plugin called edith.
    file(join(pluginDataDir(), 'edith', 'left.txt'), 'someone else')
    host.discover()
    expect(readFileSync(join(pluginDataPath('vault_app'), 'secret.txt'), 'utf8')).toBe('vault_app')
    expect(existsSync(join(pluginDataPath('vault'), 'secret.txt'))).toBe(false)
    expect(readFileSync(join(pluginDataPath('vault'), 'own.txt'), 'utf8')).toBe('vault')
    expect(readFileSync(join(pluginDataPath('edith'), 'storage.json'), 'utf8')).toContain('EDITH')
    expect(existsSync(join(pluginDataPath('edith'), 'left.txt'))).toBe(false)
    expect(readFileSync(join(pluginDataDir(), 'edith.old', 'left.txt'), 'utf8')).toBe('someone else')
    // Once: a folder that appears under a module's name later stays where it is.
    file(join(pluginDataDir(), 'edith_assistant', 'later.txt'), 'x')
    host.dataMoved = false
    host.discover()
    expect(existsSync(join(pluginDataDir(), 'edith_assistant', 'later.txt'))).toBe(true)
  })

  it('swaps two plugins whose ids are each other\'s modules', () => {
    file(join(pluginDataDir(), 'x', 'a.txt'), 'a')
    file(join(pluginDataDir(), 'y', 'b.txt'), 'b')
    expect(moveDataToIds([{ id: 'a', module: 'x' }, { id: 'x', module: 'y' }])).toEqual([])
    expect(readFileSync(join(pluginDataPath('a'), 'a.txt'), 'utf8')).toBe('a')
    expect(readFileSync(join(pluginDataPath('x'), 'b.txt'), 'utf8')).toBe('b')
    expect(existsSync(join(pluginDataPath('x'), 'a.txt'))).toBe(false)
  })
})

describe('a module', () => {
  it("stays with its plugin while that plugin's plugin.json doesn't load: another plugin with the module doesn't take it", () => {
    installed('vault_app', 'vault')
    host.discover()
    // Installed later, with the same module (its id sorts first).
    installed('copycat', 'vault')
    host.discover()
    expect(settings.get('pluginModules').vault).toBe('vault_app')
    expect(problemOf('copycat')).toMatch(/already used by plugin "vault_app"/)
    // vault_app's plugin.json breaks (a bad update, a half-written file): copycat still doesn't get the module.
    installed('vault_app', 'vault', '{ not json')
    host.discover()
    expect(problemOf('copycat')).toMatch(/already used by plugin "vault_app"/)
    expect(settings.get('pluginModules').vault).toBe('vault_app')
  })

  it('of two ids installed before they were refused, only the first runs', () => {
    installed('notes.pro', 'notes_a')
    installed('notes_pro', 'notes_b')
    host.discover()
    expect(problemOf('notes.pro')).toBeUndefined()
    expect(problemOf('notes_pro')).toMatch(/would share a data folder with plugin "notes\.pro"/)
  })
})
