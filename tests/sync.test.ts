import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { setTokenSource } from '../src/main/server/client'
import { decrypt, encrypt, openKey, createKey, WrongPassphraseError, deriveKey } from '../src/main/sync/crypto'
import { SyncEngine, type LocalRecord, type SyncAdapter, type SyncState, type SyncStorage } from '../src/main/sync/engine'
import { redactServer, withLocalSecrets } from '../src/main/sync/secrets'
import type { McpServerConfig } from '../src/shared/types'

/** The server's /api/v1/sync, in memory, with the same last-writer-wins rule. */
function fakeServer() {
  let key: unknown = null
  let seq = 0
  const kinds = new Map<string, Map<string, { id: string; updatedAt: number; deleted: boolean; data?: string; seq: number }>>()
  const kind = (k: string) => kinds.get(k) ?? kinds.set(k, new Map()).get(k)!
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  const fetch = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input)
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    const method = init?.method ?? 'GET'
    if (url.pathname === '/api/v1/sync') {
      if (method === 'GET') return json({ key })
      if (method === 'DELETE') {
        key = null
        kinds.clear()
        return json({ ok: true })
      }
      if (key && !body.replace) return json({ code: 'KEY_EXISTS', error: 'exists' }, 409)
      if (body.replace) kinds.clear()
      key = body.key
      return json({ key })
    }
    const name = url.pathname.split('/').pop()!
    if (method === 'GET') {
      const after = Number(url.searchParams.get('after') ?? 0)
      const records = [...kind(name).values()].filter((r) => r.seq > after).sort((a, b) => a.seq - b.seq)
      return json({ records: records.map(({ seq: _s, ...r }) => r), cursor: records.at(-1)?.seq ?? after, more: false })
    }
    const results = (body.records as { id: string; updatedAt: number; deleted?: boolean; data?: string }[]).map((r) => {
      const old = kind(name).get(r.id)
      if (old && old.updatedAt >= r.updatedAt) return { id: r.id, status: 'stale' }
      kind(name).set(r.id, { id: r.id, updatedAt: r.updatedAt, deleted: !!r.deleted, ...(r.data ? { data: r.data } : {}), seq: ++seq })
      return { id: r.id, status: 'applied' }
    })
    return json({ cursor: seq, results })
  })
  return { fetch, stored: () => JSON.stringify([...kinds.values()].map((m) => [...m.values()])) }
}

interface Chat {
  id: string
  title: string
  updatedAt: number
  text: string
}

/** A computer: its preferences and chats, and a sync engine over them. */
function device() {
  let prefs: Record<string, unknown> = { selectedModel: 'local-llama', tintedGlass: false }
  const chats = new Map<string, Chat>()
  let state: Partial<SyncState> = {}
  let key: Buffer | null = null
  const storage: SyncStorage = { load: () => state, save: (s) => (state = structuredClone(s)), loadKey: () => key, saveKey: (k) => (key = k) }
  const adapters: SyncAdapter[] = [
    { kind: 'settings', list: () => [{ id: 'preferences', updatedAt: 0, payload: prefs }], apply: (_id, p) => void (prefs = p as typeof prefs), remove: () => undefined },
    {
      kind: 'chats',
      list: (): LocalRecord[] => [...chats.values()].map((c) => ({ id: c.id, updatedAt: c.updatedAt, payload: c })),
      apply: (_id, p) => void chats.set((p as Chat).id, p as Chat),
      remove: (id) => void chats.delete(id),
      keepCopy: (local) => {
        const c = local.payload as Chat
        chats.set(`${c.id}-copy`, { ...c, id: `${c.id}-copy`, title: `${c.title} (this device)` })
      }
    }
  ]
  const engine = new SyncEngine(adapters, storage, () => 'someone@example.com')
  return {
    engine,
    chats,
    get prefs() {
      return prefs
    },
    setPref(k: string, v: unknown) {
      prefs = { ...prefs, [k]: v }
      engine.stamp('settings', 'preferences')
    }
  }
}

let devices: ReturnType<typeof device>[] = []
const make = () => {
  const d = device()
  devices.push(d)
  return d
}

beforeAll(() => setTokenSource({ token: async () => 'access-token', refresh: async () => false }))
afterEach(() => {
  for (const d of devices) d.engine.stop()
  devices = []
  vi.unstubAllGlobals()
})

describe('sync encryption', () => {
  it('opens only with the same key and for the same record', async () => {
    const { key, meta } = await createKey('correct horse battery')
    const sealed = encrypt(key, 'chats:abc', 'hello')
    expect(decrypt(key, 'chats:abc', sealed).toString()).toBe('hello')
    // The server can't hand one record's ciphertext back as another's.
    expect(() => decrypt(key, 'chats:other', sealed)).toThrow()
    expect((await openKey('correct horse battery', meta)).equals(key)).toBe(true)
    await expect(openKey('wrong horse battery', meta)).rejects.toBeInstanceOf(WrongPassphraseError)
  })

  it('refuses key settings that would make the device spend gigabytes deriving a key', async () => {
    await expect(deriveKey('x', 'c2FsdA==', { name: 'scrypt', N: 1 << 24, r: 8, p: 1 })).rejects.toThrow(/won’t use/)
  })
})

describe('MCP servers on other devices', () => {
  const server: McpServerConfig = {
    name: 'github',
    mcpType: 'STDIO',
    data: { Command: 'npx', Arguments: ['server-github', '--token', 'ghp_secret', '--api-key=abc'], EnvironmentVariables: { GITHUB_TOKEN: 'ghp_secret', LOG_LEVEL: 'info' }, URL: null }
  }

  it('leave without anything that looks like a secret', () => {
    const synced = redactServer(server)
    expect(JSON.stringify(synced)).not.toMatch(/ghp_secret|abc/)
    expect(synced.data.EnvironmentVariables).toEqual({ GITHUB_TOKEN: '', LOG_LEVEL: 'info' })
    expect(synced.data.Arguments).toEqual(['server-github', '--token', '', '--api-key='])
    expect(redactServer({ name: 'x', mcpType: 'SSE', data: { URL: 'https://user:pw@mcp.example.com/sse?api_key=k&team=1' } }).data.URL).toBe('https://mcp.example.com/sse?api_key=&team=1')
  })

  it('arrive keeping the secrets this device already has', () => {
    const changed = redactServer({ ...server, data: { ...server.data, EnvironmentVariables: { GITHUB_TOKEN: 'other', LOG_LEVEL: 'debug' } } })
    expect(withLocalSecrets(changed, server).data).toMatchObject({
      Arguments: server.data.Arguments,
      EnvironmentVariables: { GITHUB_TOKEN: 'ghp_secret', LOG_LEVEL: 'debug' }
    })
    expect(withLocalSecrets(changed, undefined).data.EnvironmentVariables).toEqual({ GITHUB_TOKEN: '', LOG_LEVEL: 'debug' })
  })
})

describe('sync between two computers', () => {
  it('brings a second computer the first one’s chats and settings, and the server only ever holds ciphertext', async () => {
    const server = fakeServer()
    vi.stubGlobal('fetch', server.fetch)
    const a = make()
    a.chats.set('c1', { id: 'c1', title: 'Trip plans', updatedAt: 1000, text: 'Book the train to Lisbon' })
    a.setPref('selectedModel', 'gemini-4-neon')
    await a.engine.enable('correct horse battery')
    await a.engine.syncNow()

    const b = make()
    b.chats.set('c2', { id: 'c2', title: 'Recipes', updatedAt: 2000, text: 'Dal tadka' })
    await b.engine.enable('correct horse battery')
    await b.engine.syncNow()
    await a.engine.syncNow()

    expect([...b.chats.keys()].sort()).toEqual(['c1', 'c2'])
    expect([...a.chats.keys()].sort()).toEqual(['c1', 'c2'])
    // The computer that joins takes the account's settings.
    expect(b.prefs.selectedModel).toBe('gemini-4-neon')
    expect(server.stored()).not.toMatch(/Lisbon|Dal tadka|gemini-4-neon|Trip plans/)
    expect(a.engine.status()).toMatchObject({ enabled: true, state: 'idle' })
  })

  it('sends an edit once and doesn’t echo what it pulled', async () => {
    const server = fakeServer()
    vi.stubGlobal('fetch', server.fetch)
    const a = make()
    const b = make()
    await a.engine.enable('correct horse battery')
    await b.engine.enable('correct horse battery')
    await Promise.all([a.engine.syncNow(), b.engine.syncNow()])

    b.setPref('tintedGlass', true)
    await b.engine.syncNow()
    await a.engine.syncNow()
    expect(a.prefs.tintedGlass).toBe(true)

    const pushes = () => server.fetch.mock.calls.filter(([, init]) => init?.method === 'POST').length
    const before = pushes()
    await a.engine.syncNow()
    await b.engine.syncNow()
    expect(pushes()).toBe(before)
  })

  it('keeps both versions of a chat changed on two computers at once, and passes deletions on', async () => {
    const server = fakeServer()
    vi.stubGlobal('fetch', server.fetch)
    const a = make()
    const b = make()
    a.chats.set('c1', { id: 'c1', title: 'Notes', updatedAt: 1000, text: 'v1' })
    await a.engine.enable('correct horse battery')
    await a.engine.syncNow()
    await b.engine.enable('correct horse battery')
    await b.engine.syncNow()

    a.chats.set('c1', { id: 'c1', title: 'Notes', updatedAt: 3000, text: 'edited on A' })
    b.chats.set('c1', { id: 'c1', title: 'Notes', updatedAt: 3500, text: 'edited on B' })
    await a.engine.syncNow()
    await b.engine.syncNow()
    await a.engine.syncNow()

    expect(b.chats.get('c1')?.text).toBe('edited on A')
    expect(b.chats.get('c1-copy')).toMatchObject({ text: 'edited on B', title: 'Notes (this device)' })
    expect(a.chats.get('c1-copy')?.text).toBe('edited on B')
    expect(b.engine.status().conflicts).toBe(1)

    a.chats.delete('c1-copy')
    await a.engine.syncNow()
    await b.engine.syncNow()
    expect(b.chats.has('c1-copy')).toBe(false)
  })

  it('turns a wrong passphrase away, and pauses when another computer picks a new one', async () => {
    const server = fakeServer()
    vi.stubGlobal('fetch', server.fetch)
    const a = make()
    const b = make()
    a.chats.set('c1', { id: 'c1', title: 'Notes', updatedAt: 1000, text: 'v1' })
    await a.engine.enable('correct horse battery')
    await expect(b.engine.enable('not the passphrase')).rejects.toBeInstanceOf(WrongPassphraseError)
    expect(b.engine.status().enabled).toBe(false)

    await b.engine.enable('correct horse battery')
    await b.engine.syncNow()
    await a.engine.resetPassphrase('a brand new passphrase')
    await a.engine.syncNow()
    b.chats.set('c3', { id: 'c3', title: 'More', updatedAt: 5000, text: 'x' })
    await b.engine.syncNow()
    expect(b.engine.status().state).toBe('locked')

    await b.engine.enable('a brand new passphrase')
    await b.engine.syncNow()
    await a.engine.syncNow()
    expect([...a.chats.keys()].sort()).toEqual(['c1', 'c3'])
  })
})
