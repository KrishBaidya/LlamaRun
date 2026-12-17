import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage, PluginHealthEvent, PluginInfo } from '../src/shared/types'

/**
 * What unasked plugin work costs, kept down without skipping a check: no model call for failures of the
 * network or a service, long code shown as the failing functions, the code first under one cache key per
 * version, a failure tried again only once something changed, and a small model that says whether remarks
 * ask for a change, on a model the words may go to.
 */

const host = vi.hoisted(() => ({ plugins: [] as Partial<PluginInfo>[] }))
vi.mock('../src/main/plugins/host', () => ({
  pluginHost: {
    get list() {
      return host.plugins
    },
    manifestOf: () => null,
    offersService: () => false,
    log: vi.fn()
  }
}))
vi.mock('../src/main/plugins/install', () => ({ installRequirements: vi.fn(async () => undefined) }))
const llm = vi.hoisted(() => ({ calls: [] as { prompt: unknown; opts: Record<string, unknown> }[] }))
vi.mock('../src/main/llm', async (original) => ({
  ...((await original()) as object),
  generate: vi.fn(async (prompt: unknown, opts: Record<string, unknown>) => {
    llm.calls.push({ prompt, opts })
    return JSON.stringify({ what: '', edits: [] })
  }),
  isCloudModel: () => false
}))

const repair = await import('../src/main/plugins/selfRepair')
const cost = await import('../src/main/plugins/repairCost')
const ledger = await import('../src/main/plugins/ledger')
const { applyTextEdits } = await import('../src/main/plugins/textEdits')
const { chatStore } = await import('../src/main/chats/store')
const { settings } = await import('../src/main/settings')
const { pluginsDir, userDataPath } = await import('../src/main/paths')

const CODE = `import llamarun


class P(llamarun.Plugin):
    @llamarun.tool
    def lookup(self, name: str) -> dict:
        """Look a name up."""
        return {"name": name, "length": len(name)}
`

function install(id: string, code = CODE): string {
  const folder = join(pluginsDir(), id)
  mkdirSync(join(folder, id), { recursive: true })
  writeFileSync(join(folder, 'plugin.json'), JSON.stringify({ name: 'Names', description: 'd', version: '1.0.0', author: 'Plugin Creator', sdk_version: '1.8', entry: { module: id, class: 'P' }, permissions: ['tools'] }))
  writeFileSync(join(folder, id, '__init__.py'), code)
  host.plugins.push({ id, name: 'Names', author: 'Plugin Creator', folder, module: id, version: '1.0.0', linked: false, permissions: ['tools'], granted: ['tools'], state: 'running', sdkVersion: '1.8' })
  return folder
}

const failure = (id: string, type: string, message = '', line = 8): PluginHealthEvent => ({
  at: Date.now(),
  kind: 'tool',
  part: 'tool lookup',
  message: `${type}: ${message}`,
  signature: { type, message, frames: [{ file: `${id}/__init__.py`, line, function: 'lookup' }] }
})

const calls: { prompt: string; model: string; system: string }[] = []
let answer: (system: string, prompt: string) => string | Promise<string> = () => JSON.stringify({ what: '', edits: [] })

beforeEach(() => {
  calls.length = 0
  llm.calls.length = 0
  answer = () => JSON.stringify({ what: '', edits: [] })
  // A new day's background budget for every test: each counts its own model calls.
  rmSync(userDataPath('PluginRepairs', '_state.json'), { force: true })
  settings.set({ selectedModel: 'test-model' })
  repair.setRepairModel(async (prompt, model, system) => {
    calls.push({ prompt, model, system })
    return answer(system, prompt)
  })
})

afterEach(() => {
  repair.setCloudModels(null)
  repair.setRepairModel(null)
})

describe('failures no code change fixes', () => {
  it('are timeouts, dropped connections and a service’s 429 and 5xx answers', () => {
    const sig = (type: string, message = '') => ({ type, message, frames: [] })
    for (const s of [sig('TimeoutError'), sig('socket.timeout'), sig('ConnectionResetError'), sig('requests.exceptions.ReadTimeout'), sig('urllib.error.HTTPError', 'HTTP_Error_503_Service_Unavailable'), sig('HTTPError', 'HTTP_Error_429'), sig('HTTPError', 'HTTP_Error_500_Internal_Server_Error'), sig('HTTPError', '502')])
      expect(cost.passingFailure(s), s.type + s.message).toBe(true)
    for (const s of [sig('KeyError', 'temp'), sig('HTTPError', 'HTTP_Error_404_Not_Found'), sig('HTTPError', 'HTTP_Error_401'), sig('ValueError', '500')]) expect(cost.passingFailure(s), s.type + s.message).toBe(false)
  })

  it('get no model call, however often they happen', async () => {
    install('cost_timeout')
    for (let i = 0; i < 5; i++) expect(await repair.repairPlugin('cost_timeout', failure('cost_timeout', 'TimeoutError'))).toMatchObject({ status: 'skipped', detail: 'the network or a service failed, not the code' })
    expect(await repair.repairPlugin('cost_timeout', failure('cost_timeout', 'HTTPError', 'HTTP_Error_500_Internal_Server_Error'))).toMatchObject({ status: 'skipped' })
    expect(calls).toEqual([])
  })
})

describe('a failure already tried', () => {
  it('is tried again only once the user asked for something since, however many asks there were', async () => {
    install('cost_retry')
    // More asks than the ledger keeps: the count stops moving, the newest ask's time doesn't.
    const start = Date.now() - 60_000
    for (let i = 0; i < 205; i++) ledger.recordAsk('cost_retry', `ask number ${i}`, undefined, start + i)
    const fail = failure('cost_retry', 'KeyError', 'temp')
    expect(await repair.repairPlugin('cost_retry', fail)).toMatchObject({ status: 'failed' })
    expect(calls).toHaveLength(1)
    expect(await repair.repairPlugin('cost_retry', fail)).toMatchObject({ status: 'skipped', detail: 'already tried' })
    expect(calls).toHaveLength(1)
    ledger.recordAsk('cost_retry', 'and show the length in words', undefined, Date.now() + 1000)
    expect(ledger.ledgerOf('cost_retry').asks).toHaveLength(200)
    expect(await repair.repairPlugin('cost_retry', fail)).toMatchObject({ status: 'failed' })
    expect(calls).toHaveLength(2)
    // One stamp per failure and version, whatever the asks: nothing is kept per ask.
    const stored = JSON.parse(readFileSync(userDataPath('PluginRepairs', 'cost_retry.json'), 'utf8')) as { tried: Record<string, number> }
    expect(Object.keys(stored.tried)).toHaveLength(1)
  })

  it('retryDue: never tried, or an ask newer than the attempt', () => {
    expect(cost.retryDue(undefined, [])).toBe(true)
    expect(cost.retryDue(100, [])).toBe(false)
    expect(cost.retryDue(100, [{ at: 50 }, { at: 99 }])).toBe(false)
    expect(cost.retryDue(100, [{ at: 50 }, { at: 101 }])).toBe(true)
  })
})

describe('a long plugin', () => {
  const many = Array.from(
    { length: 60 },
    (_, i) => `    @llamarun.tool\n    def extra_tool_${i}(self, n: int) -> dict:\n        """Extra tool ${i}."""\n        total = n + ${i}\n        doubled = total * 2\n        return {"n": total, "doubled": doubled, "tool": ${i}}\n`
  ).join('\n')
  const LONG = `${CODE}\n${many}`
  const far = LONG.split('\n').findIndex((l) => l.includes('def extra_tool_59(')) + 2

  it('is shown as the failing function, the top of the file and an outline, and tried in full only when the fix is outside it', async () => {
    install('cost_long', LONG)
    const line = LONG.split('\n').findIndex((l) => l.includes('"length": len(name)')) + 1
    answer = (_s, prompt) =>
      prompt.includes('outline') ? JSON.stringify({ what: 'changes a far tool', edits: [{ file: 'cost_long/__init__.py', from: far, to: far, code: '        total = n' }] }) : JSON.stringify({ what: '', edits: [] })
    expect(await repair.repairPlugin('cost_long', failure('cost_long', 'KeyError', 'temp', line))).toMatchObject({ status: 'failed', detail: 'no fix written' })
    expect(calls).toHaveLength(2)
    const [windowed, full] = calls.map((c) => c.prompt)
    expect(windowed).toContain('"length": len(name)')
    expect(windowed).toContain('def extra_tool_59(')
    expect(windowed).not.toContain('"tool": 59')
    expect(windowed).toContain('⋮')
    expect(windowed.length).toBeLessThan(full.length / 3)
    expect(full).toContain('"tool": 59')
    // The code comes first and the failure last, so repairs of one version share a cacheable prefix.
    expect(windowed.indexOf('### cost_long/__init__.py')).toBeLessThan(windowed.indexOf('The failure:'))
  })

  it('windowOf: the lines a reply may change are the ones shown in full', () => {
    const lines = LONG.split('\n')
    const line = lines.findIndex((l) => l.includes('"length": len(name)')) + 1
    const w = cost.windowOf(lines, [line])
    const shown = (n: number) => w.ranges.some(([a, b]) => n >= a && n <= b)
    expect(shown(line)).toBe(true)
    expect(shown(1)).toBe(true)
    expect(shown(far)).toBe(false)
    expect(cost.withinShown({ f: w.ranges }, () => 'f', [{ file: 'x', from: line, to: line }])).toBe(true)
    expect(cost.withinShown({ f: w.ranges }, () => 'f', [{ file: 'x', from: far, to: far }])).toBe(false)
    expect(cost.withinShown(undefined, () => 'f', [{ file: 'x', from: far, to: far }])).toBe(true)
  })
})

describe('repair prompts', () => {
  it('go to the model under one cache key per plugin version', async () => {
    install('cost_cache')
    repair.setRepairModel(null)
    await repair.repairPlugin('cost_cache', failure('cost_cache', 'KeyError', 'temp'))
    expect(llm.calls).toHaveLength(1)
    expect(llm.calls[0].opts).toMatchObject({ source: 'plugin-repair', cacheKey: 'plugin-repair:cost_cache@1.0.0' })
  })
})

describe('in-chat changes as exact text edits', () => {
  const folder = mkdtempSync(join(tmpdir(), 'llamarun-edits-'))
  mkdirSync(join(folder, 'pkg'), { recursive: true })
  writeFileSync(join(folder, 'pkg', '__init__.py'), 'a = 1\r\nb = 2\r\nb = 2\r\n')

  it('replace text that appears once, keeping the file’s line endings', () => {
    expect(applyTextEdits(folder, [{ file: 'pkg/__init__.py', find: 'a = 1\nb', replace: 'a = 10\nb' }])).toEqual({ 'pkg/__init__.py': 'a = 10\r\nb = 2\r\nb = 2\r\n' })
    // On top of a file given whole in the same change.
    expect(applyTextEdits(folder, [{ file: 'new.py', find: 'x', replace: 'y' }], { 'new.py': 'x = 1' })).toEqual({ 'new.py': 'y = 1' })
  })

  it('refuse text that appears more than once or not at all, and files outside the plugin', () => {
    expect(() => applyTextEdits(folder, [{ file: 'pkg/__init__.py', find: 'b = 2', replace: 'b = 3' }])).toThrow(/appears 2 times/)
    expect(() => applyTextEdits(folder, [{ file: 'pkg/__init__.py', find: 'zzz', replace: '' }])).toThrow(/appears 0 times/)
    expect(() => applyTextEdits(folder, [{ file: '../outside.py', find: 'a', replace: 'b' }])).toThrow(/isn't a file inside the plugin/)
    expect(() => applyTextEdits(folder, [{ file: 'missing.py', find: 'a', replace: 'b' }])).toThrow(/doesn't exist/)
  })
})

describe('the check that remarks ask for a change', () => {
  const PRIVATE = 'my friend Priya Sharma at 14 Elm Street wants her name in capitals'

  /** A chat only a local model answered. */
  function localChat(): string {
    const chat = chatStore.create('local-llama')
    chat.messages.push({ id: 'a', role: 'assistant', content: 'ok', model: 'local-llama', status: 'done', createdAt: 0 } as ChatMessage)
    chatStore.save(chat, false)
    return chat.id
  }
  /** A chat a cloud model answered. */
  function cloudChat(): string {
    const chat = chatStore.create('cloud-x')
    chat.messages.push({ id: 'a', role: 'assistant', content: 'ok', model: 'cloud-x', status: 'done', createdAt: 0 } as ChatMessage)
    chatStore.save(chat, false)
    return chat.id
  }
  function remarks(id: string, chatId?: string): void {
    ledger.recordRemark(id, PRIVATE, chatId)
    ledger.recordRemark(id, PRIVATE, chatId)
  }
  function cloud(): void {
    repair.setCloudModels((m) => m.startsWith('cloud'))
    settings.set({ selectedModel: 'cloud-x' })
  }
  const checks = () => calls.filter((c) => c.system === cost.REMARK_CHECK_SYSTEM)

  it('of a plugin kept on this computer runs on a local model, never the selected cloud one', async () => {
    install('cost_kept')
    repair.setRepairLocal('cost_kept', true)
    cloud()
    remarks('cost_kept', localChat())
    answer = (system) => (system === cost.REMARK_CHECK_SYSTEM ? 'yes' : JSON.stringify({ what: '', edits: [] }))
    await repair.evaluateWords('cost_kept')
    expect(checks()).toHaveLength(1)
    expect(checks()[0].prompt).toContain('Priya')
    expect(calls.map((c) => c.model)).toEqual(['local-llama', 'local-llama'])
  })

  it('of a plugin kept on this computer waits when no local model is installed', async () => {
    install('cost_kept_none')
    repair.setRepairLocal('cost_kept_none', true)
    cloud()
    remarks('cost_kept_none')
    expect(await repair.evaluateWords('cost_kept_none')).toEqual({ status: 'skipped', detail: 'it is kept on this computer, and no local model is installed' })
    expect(calls).toEqual([])
  })

  it('of words from a chat kept on this computer runs on that chat’s local model', async () => {
    install('cost_local_chat')
    cloud()
    remarks('cost_local_chat', localChat())
    answer = () => 'no'
    expect(await repair.evaluateWords('cost_local_chat')).toBeNull()
    expect(calls.map((c) => [c.model, c.system])).toEqual([['local-llama', cost.REMARK_CHECK_SYSTEM]])
  })

  it('of words from a chat no local model answered asks no model at all', async () => {
    install('cost_unknown_chat')
    cloud()
    remarks('cost_unknown_chat')
    expect(await repair.evaluateWords('cost_unknown_chat')).toMatchObject({ status: 'skipped' })
    expect(calls).toEqual([])
  })

  it('of words from a cloud chat runs on the selected model’s side, and a no is remembered', async () => {
    install('cost_cloud_chat')
    cloud()
    remarks('cost_cloud_chat', cloudChat())
    answer = () => 'No.'
    expect(await repair.evaluateWords('cost_cloud_chat')).toBeNull()
    expect(await repair.evaluateWords('cost_cloud_chat')).toBeNull()
    expect(calls.map((c) => [c.model, c.system])).toEqual([['cloud-x', cost.REMARK_CHECK_SYSTEM]])
  })

  it('runs once for remarks that come in together', async () => {
    install('cost_together')
    remarks('cost_together')
    let release = (): void => undefined
    answer = () => new Promise((done) => (release = () => done('no')))
    const first = repair.evaluateWords('cost_together')
    const second = repair.evaluateWords('cost_together')
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    release()
    expect(await second).toEqual({ status: 'skipped', detail: 'already looking at its remarks' })
    expect(await first).toBeNull()
    expect(calls).toHaveLength(1)
  })

  it('asks a thinking model not to think: one word is all it needs', async () => {
    install('cost_nothink')
    remarks('cost_nothink')
    repair.setRepairModel(null)
    await repair.evaluateWords('cost_nothink')
    expect(llm.calls[0].opts).toMatchObject({ system: cost.REMARK_CHECK_SYSTEM, thinking: 'off' })
  })

  it('writes no change on an answer that is neither yes nor no', async () => {
    install('cost_unclear')
    remarks('cost_unclear')
    answer = () => 'maybe'
    expect(await repair.evaluateWords('cost_unclear')).toEqual({ status: 'skipped', detail: 'couldn’t tell whether the remarks ask for a change' })
    expect(calls.map((c) => c.system)).toEqual([cost.REMARK_CHECK_SYSTEM])
  })
})
