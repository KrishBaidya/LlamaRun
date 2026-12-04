import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { McpServerConfig } from '../src/shared/types'

/** The plugins installed here: what pluginHost.list would say. */
const host = vi.hoisted(() => ({ list: [] as { id: string; linked: boolean }[] }))
vi.mock('../src/main/plugins/host', async (importOriginal) => {
  const original = await importOriginal<{ pluginHost: object }>()
  // The real host, except for what's installed.
  const pluginHost = new Proxy(original.pluginHost, {
    get(target, key) {
      if (key === 'list') return host.list
      const value = Reflect.get(target, key, target) as unknown
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
  return { ...original, pluginHost }
})

/** What the user answers when a skill script asks to run; `during` runs while the question is open. */
const approval = vi.hoisted(() => ({ during: null as null | (() => void) }))
vi.mock('../src/main/assistant/approval', async (importOriginal) => {
  const original = await importOriginal<object>()
  return {
    ...original,
    askApproval: async () => {
      approval.during?.()
      return 'once'
    }
  }
})

/** Plugin downloads from the store: each one asked for, and whether it fails. */
const store = vi.hoisted(() => ({ downloads: [] as string[], fail: true }))
vi.mock('../src/main/plugins/marketplace', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  downloadPlugin: async (id: string) => {
    store.downloads.push(id)
    if (store.fail) throw new Error('offline')
    throw new Error('not in this test')
  }
}))

import { loadMcpConfig, saveMcpConfig } from '../src/main/mcp/config'
import { markFromStore } from '../src/main/plugins/storeOrigin'
import { setTokenSource } from '../src/main/server/client'
import { skillsDir, skillStore } from '../src/main/skills/store'
import { SyncEngine, type SyncState } from '../src/main/sync/engine'
import { mcpAdapter, pluginsAdapter, setSyncAccount, skillsAdapter, syncedPlugins } from '../src/main/sync/kinds'
import { idOf } from '../src/main/sync/records'

const local: McpServerConfig = { name: 'files', mcpType: 'STDIO', data: { Command: 'npx', Arguments: ['server-files', 'C:\\Users'] } }
const remote: McpServerConfig = { name: 'docs', mcpType: 'SSE', data: { URL: 'https://mcp.example.com/sse' } }

beforeAll(() => setTokenSource({ token: async () => 'access-token', refresh: async () => false }))
afterEach(() => {
  vi.unstubAllGlobals()
  saveMcpConfig([])
})

describe('what leaves this computer', () => {
  it('sends only MCP servers reached at a URL, never one that runs a command', () => {
    saveMcpConfig([local, remote])
    const sent = mcpAdapter.list() as { id: string; payload: McpServerConfig }[]
    expect(sent.map((r) => r.payload.name)).toEqual(['docs'])
    expect(sent.some((r) => r.id === idOf('mcp', 'files'))).toBe(false)
  })

  it('never applies an MCP server that runs a command, and never deletes a local one', () => {
    saveMcpConfig([remote])
    mcpAdapter.apply(idOf('mcp', 'files'), local)
    expect(loadMcpConfig().map((s) => s.name)).toEqual(['docs'])
    // A remote record of the same name doesn't replace a local server here, and deleting it leaves it.
    saveMcpConfig([local])
    mcpAdapter.apply(idOf('mcp', 'files'), { ...remote, name: 'files' })
    mcpAdapter.remove(idOf('mcp', 'files'))
    expect(loadMcpConfig()).toEqual([local])
  })

  it('ignores an old local MCP record on the account, and deletes it there', async () => {
    const stored = new Map<string, { id: string; updatedAt: number; deleted: boolean; data?: string; seq: number }>()
    stored.set(idOf('mcp', 'files'), { id: idOf('mcp', 'files'), updatedAt: 1000, deleted: false, data: JSON.stringify(local), seq: 1 })
    let seq = 1
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') {
          const after = Number(new URL(input).searchParams.get('after') ?? 0)
          const records = [...stored.values()].filter((r) => r.seq > after)
          return json({ records: records.map(({ seq: _s, ...r }) => r), cursor: records.at(-1)?.seq ?? after, more: false })
        }
        const body = JSON.parse(String(init!.body)) as { records: { id: string; updatedAt: number; deleted?: boolean; data?: string }[] }
        for (const r of body.records) stored.set(r.id, { id: r.id, updatedAt: r.updatedAt, deleted: !!r.deleted, data: r.data, seq: ++seq })
        return json({ cursor: seq, results: body.records.map((r) => ({ id: r.id, status: 'applied' })) })
      })
    )
    saveMcpConfig([remote])
    let state: Partial<SyncState> = {}
    // Without restarting real MCP servers after the pull.
    const engine = new SyncEngine([{ ...mcpAdapter, changed: undefined }], { load: () => state, save: (s) => (state = structuredClone(s)) }, () => 'someone@example.com')
    await engine.syncNow()
    engine.stop()
    expect(loadMcpConfig().map((s) => s.name)).toEqual(['docs'])
    expect(stored.get(idOf('mcp', 'files'))).toMatchObject({ deleted: true })
    expect(stored.get(idOf('mcp', 'docs'))?.data).toContain('mcp.example.com')
  })

  it('keeps a remote server on the account when a local server here has its name, and pages past filtered pages', async () => {
    const remoteDocs = JSON.stringify({ name: 'files', mcpType: 'SSE', data: { URL: 'https://mcp.example.com/files' } })
    let posted: unknown[] = []
    const pages = [
      { records: [], cursor: 3, more: true },
      { records: [{ id: idOf('mcp', 'files'), updatedAt: 1000, deleted: false, data: remoteDocs }], cursor: 4, more: false }
    ]
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') return json(pages.shift() ?? { records: [], cursor: 4, more: false })
        const body = JSON.parse(String(init!.body)) as { records: unknown[] }
        posted = [...posted, ...body.records]
        return json({ cursor: 5, results: (body.records as { id: string }[]).map((r) => ({ id: r.id, status: 'applied' })) })
      })
    )
    saveMcpConfig([local])
    let state: Partial<SyncState> = {}
    const engine = new SyncEngine([{ ...mcpAdapter, changed: undefined }], { load: () => state, save: (s) => (state = structuredClone(s)) }, () => 'someone@example.com')
    await engine.syncNow()
    engine.stop()
    expect(pages).toEqual([])
    expect(loadMcpConfig()).toEqual([local])
    expect(posted).toEqual([])
  })

  it('keeps a server whose address carries a key in its path on this computer', () => {
    saveMcpConfig([remote, { name: 'zap', mcpType: 'SSE', data: { URL: 'https://mcp.example.com/s/8f3kQ9x2Lm7vB4nR1tY6wZ0pA5cE2gH8/sse' } }])
    expect((mcpAdapter.list() as { payload: McpServerConfig }[]).map((r) => r.payload.name)).toEqual(['docs'])
  })

  it('lists only plugins installed from the store, as their id and store version', async () => {
    host.list = [
      { id: 'news_digest', linked: false }, // built here by Plugin Creator: never marked
      { id: 'my_dev_plugin', linked: true }, // linked for development
      { id: 'weather', linked: false }, // from the store, then changed here by Llama Run
      { id: 'clock', linked: false } // bundled with the app
    ]
    markFromStore('weather', '1.2.0')
    markFromStore('my_dev_plugin', '1.0.0')
    expect(await syncedPlugins()).toEqual([{ id: 'weather', version: '1.2.0' }])
  })

  it('leaves skills a Claude Code plugin installed out, and holds a synced skill’s scripts until it’s opened here', async () => {
    const files = {
      'SKILL.md': Buffer.from('---\nname: tidy\ndescription: Tidies files\n---\nRun tidy.py').toString('base64'),
      'tidy.py': Buffer.from('print("tidied")').toString('base64')
    }
    skillsAdapter.apply(idOf('skill', 'tidy'), { name: 'tidy', files })
    expect(existsSync(join(skillsDir(), 'tidy', 'tidy.py'))).toBe(true)
    const tidy = () => skillStore.list().find((s) => s.id === 'tidy')!
    expect(tidy().unopenedFromSync).toBe(true)
    await expect(skillStore.runScript('tidy', 'tidy.py')).rejects.toThrow(/other computer/)
    skillStore.markOpened('tidy')
    expect(tidy().unopenedFromSync).toBeUndefined()
    // The same scripts again change nothing; a changed script waits again.
    skillsAdapter.apply(idOf('skill', 'tidy'), { name: 'tidy', files })
    expect(tidy().unopenedFromSync).toBeUndefined()
    skillsAdapter.apply(idOf('skill', 'tidy'), { name: 'tidy', files: { ...files, 'tidy.py': Buffer.from('print("changed")').toString('base64') } })
    expect(tidy().unopenedFromSync).toBe(true)

    // An approval given for one version of a script doesn't run another that replaced it meanwhile.
    skillStore.markOpened('tidy')
    approval.during = () => skillsAdapter.apply(idOf('skill', 'tidy'), { name: 'tidy', files: { ...files, 'tidy.py': Buffer.from('print("swapped")').toString('base64') } })
    await expect(skillStore.runScript('tidy', 'tidy.py')).rejects.toThrow(/other computer/)
    skillStore.markOpened('tidy')
    approval.during = () => writeFileSync(join(skillsDir(), 'tidy', 'tidy.py'), 'print("edited")')
    await expect(skillStore.runScript('tidy', 'tidy.py')).rejects.toThrow(/changed while/)
    approval.during = null

    // A skill a Claude Code plugin installed doesn't sync as a copy.
    mkdirSync(join(skillsDir(), 'review-pr'), { recursive: true })
    writeFileSync(join(skillsDir(), 'review-pr', 'SKILL.md'), '---\nname: review-pr\ndescription: Reviews\n---\n')
    const bundles = await import('../src/main/plugins/claudeBundle')
    const spy = vi.spyOn(bundles, 'listBundles').mockReturnValue([{ name: 'pr-tools', description: '', root: '', installedAt: 0, skills: ['review-pr'], mcpServers: [] }])
    const ids = (skillsAdapter.list() as { id: string }[]).map((r) => r.id)
    spy.mockRestore()
    expect(ids).toContain(idOf('skill', 'tidy'))
    expect(ids).not.toContain(idOf('skill', 'review-pr'))
  })

  // A download that failed under one account was retried, and installed, in the next account's round.
  it('keeps a plugin install waiting to be retried for the account that asked for it', async () => {
    let account = 'alice'
    setSyncAccount(() => account)
    host.list = []
    await pluginsAdapter.apply(idOf('plugin', 'weather_pro'), { id: 'weather_pro', version: '2.0.0' })
    expect(store.downloads).toEqual(['weather_pro'])
    expect(pluginsAdapter.exists!(idOf('plugin', 'weather_pro'))).toBe(true)
    account = 'bob'
    expect(pluginsAdapter.exists!(idOf('plugin', 'weather_pro'))).toBe(false)
    vi.useFakeTimers({ now: Date.now() + 2 * 24 * 60 * 60_000 })
    try {
      await pluginsAdapter.retry!()
      expect(store.downloads).toEqual(['weather_pro'])
      account = 'alice'
      await pluginsAdapter.retry!()
      expect(store.downloads).toEqual(['weather_pro', 'weather_pro'])
    } finally {
      vi.useRealTimers()
      setSyncAccount(() => null)
    }
  })

  // A skill with a linked folder uploaded what the link pointed at, and an edit from another computer wrote through it.
  it('never reads or writes through a link inside a skill', () => {
    const outside = mkdtempSync(join(tmpdir(), 'llamarun-outside-'))
    writeFileSync(join(outside, 'secret.txt'), 'private')
    const folder = join(skillsDir(), 'linked')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'SKILL.md'), ['---', 'name: linked', 'description: Has a link', '---', ''].join(String.fromCharCode(10)))
    symlinkSync(outside, join(folder, 'config'), 'junction')
    const record = (skillsAdapter.list() as { id: string; payload: { files: Record<string, string> } }[]).find((r) => r.id === idOf('skill', 'linked'))!
    expect(Object.keys(record.payload.files)).toEqual(['SKILL.md'])
    skillsAdapter.apply(idOf('skill', 'linked'), {
      name: 'linked',
      files: { 'SKILL.md': record.payload.files['SKILL.md'], 'config/secret.txt': Buffer.from('overwritten').toString('base64') }
    })
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('private')
  })
})
