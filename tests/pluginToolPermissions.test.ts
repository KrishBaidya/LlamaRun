// Plugin tools ask like MCP tools, and who started a call into a plugin decides what Llama Run opens or
// runs for it. A real plugin process runs here; the approval card, dialogs and the shell are fakes.
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginPermission } from '@shared/types'

const approvals = vi.hoisted(() => ({
  answers: [] as string[],
  asked: [] as { chatId?: string; title: string; command: string; alwaysLabel: string }[]
}))
vi.mock('../src/main/assistant/approval', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/assistant/approval')>()
  return {
    ...real,
    askApproval: vi.fn(async (chatId: string | undefined, request: { title: string; command: string; alwaysLabel: string }) => {
      if (chatId && real.approvals.unattended.has(chatId)) return 'deny'
      approvals.asked.push({ chatId, ...request })
      return approvals.answers.shift() ?? 'deny'
    })
  }
})

// LlamaRun's offline viewer (a window on the plugin's panel session): which files it was asked to show.
const viewer = vi.hoisted(() => ({ shown: [] as string[] }))
vi.mock('../src/main/plugins/ui/panels', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/plugins/ui/panels')>()),
  showFile: vi.fn((_plugin: unknown, file: string) => void viewer.shown.push(file))
}))

// chats/service and plugins/host import each other; loading the service first settles the order.
await import('../src/main/chats/service')
const { shell, dialog } = await import('electron')
const { pluginsDir, userDataPath } = await import('../src/main/paths')
const { settings } = await import('../src/main/settings')
const { pluginHost } = await import('../src/main/plugins/host')
const { approvals: realApprovals } = await import('../src/main/assistant/approval')
const { callBuiltinTool } = await import('../src/main/assistant/builtins')
const { healthOf } = await import('../src/main/plugins/health')
const { chatStore } = await import('../src/main/chats/store')

const confirms: string[] = []
Object.assign(dialog, { showMessageBox: vi.fn(async (...args: unknown[]) => (confirms.push(String((args.at(-1) as { title: string }).title)), { response: 1 })) })

const files = userDataPath('desk')
mkdirSync(files, { recursive: true })
for (const name of ['calculator.pif', 'report.pdf', 'notes.txt']) writeFileSync(join(files, name), 'x')
// In the form LlamaRun opens and asks about them (8.3 names expanded, links followed): GitHub's runners give
// temp folders by their short name. openTarget's own tests cover paths given in another form.
const desk = realpathSync.native(files)
const pif = join(desk, 'calculator.pif')
const txt = join(desk, 'notes.txt')
const pdf = join(desk, 'report.pdf')

const CODE = [
  'import llamarun',
  'from llamarun import _rpc, app, ui',
  '',
  'class P(llamarun.Plugin):',
  '    def on_load(self):',
  '        ui.add_search_provider(self.search, id="find")',
  '',
  '    def search(self, text):',
  `        return [ui.SearchResult("Open it", primary=True, on_select=lambda: app.open_path(${JSON.stringify(pif)})),`,
  '                ui.SearchResult("Restart", on_select=lambda: app.system_action("restart")),',
  '                ui.SearchResult("Type it back", on_select=lambda: text)]',
  '',
  '    def on_background(self):',
  '        # No call from the app is running: a made-up origin must not pass for the user.',
  `        _rpc.call("app.open_path", {"path": ${JSON.stringify(pif)}, "origin": "made-up"})`,
  '',
  '    @llamarun.tool',
  '    def greet(self, name: str) -> str:',
  '        return "hi " + name',
  '',
  '    @llamarun.tool(always_ask=True)',
  '    def secret(self) -> str:',
  '        return "s3cret"',
  '',
  '    @llamarun.tool',
  '    def open_it(self, path: str) -> str:',
  '        app.open_path(path)',
  '        return "opened"',
  '',
  '    @llamarun.tool',
  '    def open_then_fail(self, path: str) -> str:',
  '        app.open_path(path)',
  '        raise RuntimeError("broke after opening")',
  ''
].join('\n')

function installPlugin(id: string, permissions: string[]): void {
  const folder = join(pluginsDir(), id)
  mkdirSync(join(folder, id), { recursive: true })
  writeFileSync(
    join(folder, 'plugin.json'),
    JSON.stringify({ name: 'Tester', description: 'd', version: '1.0.0', author: 'a', sdk_version: '1.11', entry: { module: id, class: 'P' }, permissions, actions: { Background: 'on_background' } })
  )
  writeFileSync(join(folder, id, '__init__.py'), CODE)
  settings.set({ pluginGrants: { ...settings.get('pluginGrants'), [id]: permissions as PluginPermission[] } })
}

const text = (r: { content: unknown[] }): string => r.content.map((c) => (c as { text?: string }).text ?? '').join('')

installPlugin('perm_tools', ['tools', 'search', 'filesystem'])
await pluginHost.reload()
// The chat most calls here are made in.
chatStore.save({ ...chatStore.create('m'), id: 'c1' })
afterAll(async () => {
  await pluginHost.remove('perm_tools').catch(() => undefined)
})

beforeEach(() => {
  approvals.asked.length = 0
  approvals.answers.length = 0
  confirms.length = 0
  viewer.shown.length = 0
  vi.mocked(shell.openPath).mockClear()
})

describe('plugin tools ask like MCP tools', () => {
  it("asks on the model's first call, and not again once the user allows it always", async () => {
    approvals.answers.push('once')
    expect(text(await pluginHost.callModelTool('greet', { name: 'Ann' }, { chatId: 'c1' }))).toBe('hi Ann')
    expect(approvals.asked).toHaveLength(1)
    expect(approvals.asked[0]).toMatchObject({ chatId: 'c1', title: 'Let the model use greet from Tester?', alwaysLabel: 'Always allow greet' })
    expect(approvals.asked[0].command).toContain('name: Ann')
    // "Allow once" doesn't stick.
    approvals.answers.push('always')
    await pluginHost.callModelTool('greet', { name: 'Bo' }, { chatId: 'c1' })
    expect(approvals.asked).toHaveLength(2)
    expect(settings.get('allowedTools')).toContain('plugin:perm_tools/greet')
    // Allowed always: no more prompts, in any chat.
    expect(text(await pluginHost.callModelTool('greet', { name: 'Cy' }, { chatId: 'c2' }))).toBe('hi Cy')
    expect(approvals.asked).toHaveLength(2)
  })

  it('refuses the call when the user says no', async () => {
    approvals.answers.push('deny')
    const result = await pluginHost.callModelTool('open_it', { path: pdf }, { chatId: 'c1' })
    expect(result.isError).toBe(true)
    expect(text(result)).toMatch(/didn't allow open_it/)
    expect(shell.openPath).not.toHaveBeenCalled()
  })

  it('asks on every call for a tool the plugin marks always ask, with no "Allow always"', async () => {
    approvals.answers.push('always', 'once')
    expect(text(await pluginHost.callModelTool('secret', {}, { chatId: 'c1' }))).toBe('s3cret')
    expect(text(await pluginHost.callModelTool('secret', {}, { chatId: 'c1' }))).toBe('s3cret')
    expect(approvals.asked.map((a) => a.alwaysLabel)).toEqual(['', ''])
    expect(settings.get('allowedTools')).not.toContain('plugin:perm_tools/secret')
  })

  it('cannot skip a prompt by what the plugin declares: an allowed-always key for always-ask is ignored', async () => {
    settings.set({ allowedTools: [...settings.get('allowedTools'), 'plugin:perm_tools/secret'] })
    approvals.answers.push('once')
    await pluginHost.callModelTool('secret', {}, { chatId: 'c1' })
    expect(approvals.asked).toHaveLength(1)
  })

  it('refuses a tool that would ask in a routine, and runs one already allowed', async () => {
    realApprovals.unattended.add('routine-1')
    try {
      const refused = await pluginHost.callModelTool('open_it', { path: pdf }, { chatId: 'routine-1' })
      expect(refused.isError).toBe(true)
      expect(text(await pluginHost.callModelTool('greet', { name: 'Di' }, { chatId: 'routine-1' }))).toBe('hi Di')
    } finally {
      realApprovals.unattended.delete('routine-1')
    }
  })

  it("doesn't ask when a fix re-runs a call (no model behind it)", async () => {
    expect(text(await pluginHost.callModelTool('secret', {}))).toBe('s3cret')
    expect(approvals.asked).toEqual([])
  })
})

describe('a failed call tried again after a fix is still the call it was', () => {
  it("keeps the model's call the model's, and doesn't ask again for what the user allowed for it", async () => {
    approvals.answers.push('once', 'once') // the tool, then the .pif it opens
    const failed = await pluginHost.callModelTool('open_then_fail', { path: pif }, { chatId: 'c1' })
    expect(failed.isError).toBe(true)
    expect(approvals.asked).toHaveLength(2)
    const event = healthOf('perm_tools')!.events.filter((e) => e.part === 'tool open_then_fail').at(-1)!
    expect(event).toMatchObject({ args: { path: pif }, caller: 'model', allowed: [`open_path:${pif}`] })

    // The fix's check runs it again: no prompt, and the .pif opens as the user allowed for that call.
    vi.mocked(shell.openPath).mockClear()
    await pluginHost.callModelTool('open_then_fail', event.args!, undefined, event)
    expect(approvals.asked).toHaveLength(2)
    expect(shell.openPath).toHaveBeenCalledWith(pif)
  })

  it('refuses, without asking, what the user never allowed for the call being tried again', async () => {
    // As the plugin's own work it would have opened (it has "filesystem"); as the model's, a .pif asks, and nobody is there.
    const result = await pluginHost.callModelTool('open_it', { path: pif }, undefined, { caller: 'model' })
    expect(result.isError).toBe(true)
    expect(approvals.asked).toEqual([])
    expect(confirms).toEqual([])
    expect(shell.openPath).not.toHaveBeenCalled()
    // What the model may open without asking still opens: the plugin has no "network", so in LlamaRun's viewer.
    expect(text(await pluginHost.callModelTool('open_it', { path: pdf }, undefined, { caller: 'model' }))).toBe('opened')
    expect(viewer.shown).toEqual([realpathSync.native(pdf)])
  })
})

describe('who asked decides what Llama Run opens for a plugin', () => {
  it('asks when the model has a plugin tool open a .pif, every time, even with the tool allowed', async () => {
    settings.set({ allowedTools: [...settings.get('allowedTools'), 'plugin:perm_tools/open_it'] })
    approvals.answers.push('deny')
    const refused = await pluginHost.callModelTool('open_it', { path: pif }, { chatId: 'c1' })
    expect(refused.isError).toBe(true)
    expect(approvals.asked).toHaveLength(1)
    expect(approvals.asked[0]).toMatchObject({ chatId: 'c1', command: pif, alwaysLabel: '' })
    expect(shell.openPath).not.toHaveBeenCalled()
    approvals.answers.push('once')
    expect(text(await pluginHost.callModelTool('open_it', { path: pif }, { chatId: 'c1' }))).toBe('opened')
    expect(approvals.asked).toHaveLength(2)
    expect(shell.openPath).toHaveBeenCalledWith(pif)
  })

  it('opens a document for the model within the tool’s permission, offline without "network"', async () => {
    // The plugin has no "network": a PDF's app could reach the internet, so it shows in LlamaRun's viewer, as it
    // would for the plugin's own call. Plain text opens in its app. Neither asks.
    expect(text(await pluginHost.callModelTool('open_it', { path: pdf }, { chatId: 'c1' }))).toBe('opened')
    expect(viewer.shown).toEqual([realpathSync.native(pdf)])
    expect(shell.openPath).not.toHaveBeenCalled()
    expect(text(await pluginHost.callModelTool('open_it', { path: txt }, { chatId: 'c1' }))).toBe('opened')
    expect(shell.openPath).toHaveBeenCalledWith(txt)
    expect(approvals.asked).toEqual([])
  })

  it('runs what the user picked in the overlay, and confirms a restart', async () => {
    const results = await pluginHost.search('anything')
    const open = results.find((r) => r.title === 'Open it')!
    await pluginHost.searchSelect(open.plugin, open.provider, open.id)
    expect(approvals.asked).toEqual([])
    expect(shell.openPath).toHaveBeenCalledWith(pif)
    const restart = results.find((r) => r.title === 'Restart')!
    await expect(pluginHost.searchSelect(restart.plugin, restart.provider, restart.id)).rejects.toThrow(/said no/)
    expect(confirms).toEqual(['Restart?'])
  })

  it('hands a plugin everything typed, however long, and its answer back whole', async () => {
    // A command past 500 characters lost its end (a filter, a -WhatIf) and still ran on Enter.
    const typed = `> Remove-Item C:\\data\\${'x'.repeat(3000)} -WhatIf`
    const results = await pluginHost.search(typed)
    const back = results.find((r) => r.title === 'Type it back')!
    expect(await pluginHost.searchSelect(back.plugin, back.provider, back.id)).toBe(typed)
  })

  it('keeps a shown list pickable until the overlay replaces it, however many searches run meanwhile', async () => {
    const first = await pluginHost.search('a')
    const open = first.find((r) => r.title === 'Open it')!
    for (let i = 0; i < 7; i++) await pluginHost.search(`typing ${i}`, first)
    await pluginHost.searchSelect(open.plugin, open.provider, open.id)
    expect(shell.openPath).toHaveBeenCalledTimes(1)
    // The overlay now shows a newer list: the old one's picks do nothing.
    await pluginHost.search('b', [])
    expect(await pluginHost.searchSelect(open.plugin, open.provider, open.id)).toBeNull()
    expect(shell.openPath).toHaveBeenCalledTimes(1)
  })

  it("treats a plugin's own call as its own, whatever origin it makes up", async () => {
    // Its own work keeps its permissions: without "subprocess" a .pif can't run, so (without "network") it only
    // shows in LlamaRun's viewer. Had the made-up origin passed for the user's pick, the .pif would have run.
    await pluginHost.runAction('perm_tools', 'Background')
    expect(shell.openPath).not.toHaveBeenCalled()
    expect(viewer.shown).toEqual([realpathSync.native(pif)])
    expect(approvals.asked).toEqual([])
    expect(confirms).toEqual([])
    installPlugin('perm_none', ['tools'])
    await pluginHost.reload()
    try {
      vi.mocked(shell.openPath).mockClear()
      await expect(pluginHost.runAction('perm_none', 'Background')).rejects.toThrow()
      expect(shell.openPath).not.toHaveBeenCalled()
    } finally {
      await pluginHost.remove('perm_none').catch(() => undefined)
    }
  })
})

describe("Llama Run's own open_file and open_url tools", () => {
  it('ask on first use like a plugin tool, and then decide by what is opened', async () => {
    approvals.answers.push('always')
    expect((await callBuiltinTool('open_file', { path: pdf }, { chatId: 'c1' })).isError).toBe(false)
    expect(approvals.asked[0]).toMatchObject({ title: 'Let the model use open_file from Llama Run?', alwaysLabel: 'Always allow open_file' })
    expect(shell.openPath).toHaveBeenCalledWith(pdf)
    // Allowed always, a .pif still asks, every time.
    approvals.answers.push('deny')
    const pifResult = await callBuiltinTool('open_file', { path: pif }, { chatId: 'c1' })
    expect(pifResult.isError).toBe(true)
    expect(approvals.asked).toHaveLength(2)
    expect(approvals.asked[1]).toMatchObject({ command: pif, alwaysLabel: '' })
    approvals.answers.push('always')
    await callBuiltinTool('open_url', { url: 'https://example.com' }, { chatId: 'c1' })
    expect(shell.openExternal).toHaveBeenCalledWith('https://example.com')
  })
})
