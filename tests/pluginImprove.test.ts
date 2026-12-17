import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Chat, ChatMessage, PluginInfo } from '../src/shared/types'

/**
 * Milestone 4: tests mined from a plugin's successful calls, the requirements ledger, rebuilding
 * instead of patching, and improvements grown from the user's own words.
 */

const host = vi.hoisted(() => ({ plugins: [] as Partial<PluginInfo>[], services: {} as Record<string, (k: Record<string, unknown>) => unknown> }))
vi.mock('../src/main/plugins/host', () => ({
  pluginHost: {
    get list() {
      return host.plugins
    },
    swap: vi.fn(async (id: string, replace: () => unknown) => {
      await replace()
      const p = host.plugins.find((x) => x.id === id)!
      p.version = JSON.parse(readFileSync(join(p.folder!, 'plugin.json'), 'utf8')).version
      p.state = 'running'
      return { ...p }
    }),
    callModelTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }], isError: false })),
    manifestOf: () => null,
    offersService: (module: string, method: string) => `${module}.${method}` in host.services,
    callPluginService: vi.fn(async (module: string, method: string, kwargs: Record<string, unknown>) => host.services[`${module}.${method}`](kwargs)),
    log: vi.fn()
  }
}))
const asked = vi.hoisted(() => ({ n: 0 }))
vi.mock('../src/main/assistant/approval', () => ({ askApproval: vi.fn(async () => (asked.n++, 'deny')) }))
vi.mock('../src/main/plugins/install', () => ({ installRequirements: vi.fn(async () => undefined) }))

const mined = await import('../src/main/plugins/minedTests')
const ledger = await import('../src/main/plugins/ledger')
const repair = await import('../src/main/plugins/selfRepair')
const { pluginsDir } = await import('../src/main/paths')
const { REMARK_CHECK_SYSTEM } = await import('../src/main/plugins/repairCost')

const PLUGIN = (lookupBody: string, saveFolder: string) => `import os
import json
import llamarun


class P(llamarun.Plugin):
    @llamarun.tool
    def lookup(self, name: str) -> dict:
        """Look a name up.

        Args:
            name: The name.
        """
${lookupBody}

    @llamarun.tool
    def save(self, name: str) -> str:
        """Save a name.

        Args:
            name: The name.
        """
        folder = ${JSON.stringify(saveFolder)}
        with open(os.path.join(folder, "names.txt"), "a") as fh:
            fh.write(name)
        return "saved"
`
const GOOD_LOOKUP = '        return {"name": name, "length": len(name), "tags": ["a"]}'
const scratch = mkdtempSync(join(tmpdir(), 'llamarun-improve-'))
const saves = join(scratch, 'Saves')
mkdirSync(saves, { recursive: true })

/** An installed AI-built plugin with two tools: one read-only, one that writes to a folder. */
function install(id: string, body = GOOD_LOOKUP): string {
  const folder = join(pluginsDir(), id)
  mkdirSync(join(folder, id), { recursive: true })
  writeFileSync(join(folder, 'plugin.json'), JSON.stringify({ name: 'Names', description: 'd', version: '1.0.0', author: 'Plugin Creator', sdk_version: '1.8', entry: { module: id, class: 'P' }, permissions: ['tools', 'filesystem'] }))
  writeFileSync(join(folder, id, '__init__.py'), PLUGIN(body, saves))
  host.plugins = [{ id, name: 'Names', author: 'Plugin Creator', folder, module: id, version: '1.0.0', linked: false, permissions: ['tools', 'filesystem'], granted: ['tools', 'filesystem'], state: 'running', sdkVersion: '1.8' }]
  return folder
}

/** Five successful calls of each tool, as the host records them. */
function recordHistory(id: string): void {
  for (const name of ['ann', 'bob', 'cy', 'dee', 'eve']) {
    mined.recordCall(id, 'lookup', { name }, [{ type: 'text', text: JSON.stringify({ name, length: name.length, tags: ['a', 'b'], ...(name === 'ann' ? { extra: true } : {}) }) }])
    mined.recordCall(id, 'save', { name }, [{ type: 'text', text: 'saved' }], [['write', saves.toLowerCase()]])
  }
}

beforeEach(() => {
  host.services = {}
  asked.n = 0
  repair.setRepairModel(null)
})

describe('shapes', () => {
  it('keep what every result shares, and say what a new result lost', () => {
    const shape = [{ a: 1, b: 'x', c: [1] }, { a: 2, b: 'y', d: true }].map(mined.shapeOf).reduce(mined.mergeShape)
    expect(shape).toEqual({ object: { a: 'number', b: 'string' } })
    expect(mined.misfit({ a: 3, b: 'z', more: 1 }, shape)).toBeNull()
    expect(mined.misfit({ a: 3 }, shape)).toBe('result.b is missing')
    expect(mined.misfit({ a: '3', b: 'z' }, shape)).toBe('result.a is string, not number')
  })
})

describe('tests mined from successful calls', () => {
  it('need five successful calls, then check the read-only tool’s shape and the other tool’s reach', async () => {
    const folder = install('names_mined')
    for (const name of ['w', 'x', 'y', 'z']) mined.recordCall('names_few', 'lookup', { name }, [{ type: 'text', text: '{"name":"x"}' }])
    expect(await mined.minedTests('names_few', folder)).toEqual([])
    recordHistory('names_mined')
    const tests = await mined.minedTests('names_mined', folder)
    expect(tests.map((t) => [t.tool, t.kind])).toEqual([
      ['lookup', 'shape'],
      ['save', 'effects']
    ])
    expect(mined.describeTests(tests)[0]).toBe('lookup keeps returning JSON shaped like {"object":{"name":"string","length":"number","tags":{"array":"string"}}}')
    // The plugin as it is passes; nothing it does in the run actually happens.
    expect(await mined.runMinedTests(folder, tests, ['tools', 'filesystem'])).toEqual({ passed: 2, failed: [] })
    expect(() => readFileSync(join(saves, 'names.txt'))).toThrow()
  }, 90_000)

  // A save tool that stopped saving (or vanished) left no effects behind, and passed.
  it('catch a tool that no longer does what it did, or is gone', async () => {
    const folder = install('names_noop')
    recordHistory('names_noop')
    const tests = (await mined.minedTests('names_noop', folder)).filter((t) => t.kind === 'effects')
    const noop = join(scratch, 'noop')
    mkdirSync(join(noop, 'names_noop'), { recursive: true })
    writeFileSync(join(noop, 'plugin.json'), readFileSync(join(folder, 'plugin.json')))
    writeFileSync(join(noop, 'names_noop', '__init__.py'), PLUGIN(GOOD_LOOKUP, saves).replace(/        with open\(.*\n.*fh\.write\(name\)\n/, ''))
    expect((await mined.runMinedTests(noop, tests, ['tools', 'filesystem'])).failed).toEqual([{ tool: 'save', why: expect.stringMatching(/^it no longer reaches write /) }])
    const gone = await mined.runMinedTests(noop, [{ ...tests[0], tool: 'missing' }], ['tools', 'filesystem'])
    expect(gone.failed).toEqual([{ tool: 'missing', why: expect.stringMatching(/^it fails/) }])
  }, 90_000)

  it('catch a version that returns a different shape or writes somewhere new', async () => {
    const folder = install('names_broken')
    recordHistory('names_broken')
    const tests = await mined.minedTests('names_broken', folder)
    const broken = join(scratch, 'broken')
    mkdirSync(join(broken, 'names_broken'), { recursive: true })
    writeFileSync(join(broken, 'plugin.json'), readFileSync(join(folder, 'plugin.json')))
    writeFileSync(join(broken, 'names_broken', '__init__.py'), PLUGIN('        return {"name": name}', join(scratch, 'Elsewhere')))
    mkdirSync(join(scratch, 'Elsewhere'), { recursive: true })
    const run = await mined.runMinedTests(broken, tests, ['tools', 'filesystem'])
    expect(run.passed).toBe(0)
    expect(run.failed).toEqual([
      { tool: 'lookup', why: 'result.length is missing' },
      { tool: 'save', why: expect.stringMatching(/^it now reaches write .*elsewhere$/) }
    ])
  }, 90_000)

  it('keep a repair that breaks them out: it waits in the Fix list, and counts toward a rebuild', async () => {
    const folder = install('names_gate')
    recordHistory('names_gate')
    const { evolvePlugin } = await import('../src/main/plugins/evolve')
    const result = await evolvePlugin({
      plugin: 'names_gate',
      goal: 'shorter results',
      files: { 'names_gate/__init__.py': PLUGIN('        return {"name": name}', saves) },
      mode: 'auto',
      cleanContext: true
    })
    expect(result).toMatch(/fails 1 of 2 checks \(lookup: result.length is missing\)/)
    expect(readFileSync(join(folder, 'names_gate', '__init__.py'), 'utf8')).toContain('"length"')
    expect(repair.repairState(host.plugins[0] as PluginInfo).fixes[0]).toMatchObject({ what: 'shorter results', reasons: ['lookup: result.length is missing'] })
    expect(ledger.ledgerOf('names_gate').gateFailures).toEqual({ 'shorter results': 1 })
  }, 120_000)
})

describe('the requirements ledger and rebuilding', () => {
  it('keeps the prompt, the user’s asks and failures as requirements, and says when to rebuild', () => {
    ledger.recordPrompt('ledgered', 'A clock that shows the time in big digits')
    ledger.recordAsk('ledgered', 'make the digits bigger')
    ledger.recordAsk('ledgered', 'Make the digits bigger')
    ledger.recordRequirement('ledgered', 'tool show works where it once failed with KeyError (font)', 'failure')
    const l = ledger.ledgerOf('ledgered')
    expect(l.requirements.map((r) => r.source)).toEqual(['prompt', 'ask', 'failure'])
    expect(l.asks).toHaveLength(2)
    // Made again with a new request: the original brief stays the prompt, the new one is an ask.
    ledger.recordPrompt('ledgered', 'A clock with a seconds hand')
    ledger.recordPrompt('ledgered', 'A clock that shows the time in big digits')
    expect(ledger.ledgerOf('ledgered').prompt).toBe('A clock that shows the time in big digits')
    expect(ledger.ledgerOf('ledgered').asks.map((a) => a.text)).toEqual(['make the digits bigger', 'Make the digits bigger', 'A clock with a seconds hand'])
    expect(ledger.shouldRegenerate(l)).toBeNull()
    // A long brief is kept whole: a rebuild works from every word the user wrote.
    const brief = `A dashboard. ${'Show the weather for each city I add. '.repeat(200)}End with a summary.`
    ledger.recordPrompt('long_brief', brief)
    expect(ledger.ledgerOf('long_brief').prompt).toBe(brief.trim())
    for (let i = 0; i < 6; i++) ledger.recordPatch('ledgered', 1, 1000)
    expect(ledger.shouldRegenerate(ledger.ledgerOf('ledgered'))).toBe('6 patches')
    ledger.recordPatch('churned', 400, 1000)
    expect(ledger.shouldRegenerate(ledger.ledgerOf('churned'))).toBe('40% of its lines changed')
    ledger.recordGateFailure('gated', 'k')
    ledger.recordGateFailure('gated', 'k')
    expect(ledger.shouldRegenerate(ledger.ledgerOf('gated'))).toBe('a fix failed the checks twice')
  })

  it('rebuilds through Plugin Creator’s regenerate service from the ledger (no user data), and installs it with no prompt when every mined test passes', async () => {
    const folder = install('names_regen')
    recordHistory('names_regen')
    ledger.recordPrompt('names_regen', 'Look names up and save them')
    ledger.recordAsk('names_regen', 'also tell me how long the name is')
    let request: Record<string, unknown> | undefined
    host.services['plugin_creator.regenerate'] = (k) => {
      request = k.request as Record<string, unknown>
      return { files: { 'names_regen/__init__.py': PLUGIN('        n = name.strip()\n        return {"name": n, "length": len(n), "tags": ["a"]}', saves), 'names_regen/old_helper.py': undefined } }
    }
    writeFileSync(join(folder, 'names_regen', 'old_helper.py'), 'X = 1\n')
    const outcome = await repair.regeneratePlugin('names_regen', '6 patches')
    expect(outcome).toMatchObject({ status: 'applied' })
    expect(asked.n).toBe(0)
    expect(request).toMatchObject({ reason: '6 patches', prompt: 'Look names up and save them', asks: ['also tell me how long the name is'] })
    expect(JSON.stringify(request)).not.toMatch(/"ann"|"bob"/) // the recorded calls' data stays here
    expect(readFileSync(join(folder, 'names_regen', '__init__.py'), 'utf8')).toContain('name.strip()')
    expect(() => readFileSync(join(folder, 'names_regen', 'old_helper.py'))).toThrow()
    expect(ledger.ledgerOf('names_regen').patches).toBe(0)
  }, 120_000)

  it('reports a declined rebuild as skipped, so the repair patches instead', async () => {
    install('names_declined')
    host.services['plugin_creator.regenerate'] = () => {
      throw new Error('Plugin Creator needs the llm permission to rebuild plugins')
    }
    expect(await repair.regeneratePlugin('names_declined', '6 patches')).toEqual({
      status: 'skipped',
      detail: "Plugin Creator didn't rebuild it: Plugin Creator needs the llm permission to rebuild plugins"
    })
    delete host.services['plugin_creator.regenerate']
  })

  it('says so when Plugin Creator can’t rebuild yet', async () => {
    install('names_noregen')
    expect(await repair.regeneratePlugin('names_noregen', '6 patches')).toEqual({ status: 'skipped', detail: 'Plugin Creator has no regenerate service' })
  })
})

describe('improving from the user’s own words', () => {
  const chatWith = (messages: Partial<ChatMessage>[]): Chat => ({ id: 'c1', title: '', model: '', createdAt: 0, updatedAt: 0, messages: messages as ChatMessage[] })
  const reply = { role: 'assistant' as const, content: 'done', tools: [{ name: 'lookup', server: 'Names' }] }

  it('keeps remarks that name the plugin or answer its reply, and acts once they repeat', async () => {
    const folder = install('names_words')
    let prompt = ''
    let checked = ''
    repair.setRepairModel(async (p, _m, system) => {
      // A small model first says whether the words ask for a change.
      if (system === REMARK_CHECK_SYSTEM) return ((checked = p), 'yes')
      prompt = p
      expect(system).toMatch(/Make the change the user asked for/)
      const line = p.split('\n').findIndex((l) => l.includes('"length": len(name)'))
      const n = p.split('\n')[line].trim().split(' |')[0]
      return JSON.stringify({ what: 'adds an uppercase version of the name', edits: [{ file: 'names_words/__init__.py', from: Number(n), to: Number(n), code: '        return {"name": name, "length": len(name), "tags": ["a"], "upper": name.upper()}' }] })
    })
    const first = { role: 'user' as const, content: 'the names plugin should always give me the name in uppercase', status: 'done' as const }
    repair.noteUserWords(chatWith([first]), first as ChatMessage)
    expect(ledger.ledgerOf('names_words').remarks).toHaveLength(1)
    // An unrelated message isn't a remark.
    const other = { role: 'user' as const, content: 'what is the weather like', status: 'done' as const }
    repair.noteUserWords(chatWith([reply, other]), other as ChatMessage)
    expect(ledger.ledgerOf('names_words').remarks).toHaveLength(1)
    // The same ask again, this time answering a reply that used the plugin: that's the evidence.
    const again = { role: 'user' as const, content: "it still doesn't give me the name in uppercase", status: 'done' as const }
    repair.noteUserWords(chatWith([reply, again]), again as ChatMessage)
    await vi.waitFor(() => expect(repair.repairState(host.plugins[0] as PluginInfo).changes.length).toBe(1), { timeout: 60_000, interval: 200 })
    expect(readFileSync(join(folder, 'names_words', '__init__.py'), 'utf8')).toContain('name.upper()')
    expect(prompt).toContain('the names plugin should always give me the name in uppercase')
    expect(checked).toContain('the names plugin should always give me the name in uppercase')
    expect(ledger.ledgerOf('names_words').requirements.map((r) => r.source)).toContain('words')
    expect(repair.repairState(host.plugins[0] as PluginInfo).changes[0]).toMatchObject({ what: 'adds an uppercase version of the name', by: 'auto' })
  }, 120_000)

  it('counts regenerated and edited replies that used the plugin as signs', () => {
    install('names_signals')
    repair.noteReplySignal(chatWith([]), 'retry', [reply as ChatMessage])
    repair.noteReplySignal(chatWith([]), 'edit', [reply as ChatMessage])
    repair.noteReplySignal(chatWith([]), 'retry', [{ role: 'assistant', content: 'x', status: 'done', createdAt: 0, id: 'z' }])
    expect(ledger.ledgerOf('names_signals').signals.map((s) => s.kind)).toEqual(['retry', 'edit'])
  })
})
