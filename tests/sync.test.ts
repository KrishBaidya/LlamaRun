import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { setTokenSource } from '../src/main/server/client'
import { SyncEngine, type LocalRecord, type SyncAdapter, type SyncState, type SyncStorage } from '../src/main/sync/engine'
import { redactServer, urlHasPathSecret, withLocalSecrets } from '../src/main/sync/secrets'
import type { McpServerConfig } from '../src/shared/types'

/** The server's /api/v1/sync/{kind}, in memory, with the same last-writer-wins rule. */
function fakeServer() {
  let seq = 0
  const kinds = new Map<string, Map<string, { id: string; updatedAt: number; deleted: boolean; data?: string; tooLarge?: boolean; seq: number }>>()
  const kind = (k: string) => kinds.get(k) ?? kinds.set(k, new Map()).get(k)!
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  const fetch = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input)
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    const name = url.pathname.split('/').pop()!
    if ((init?.method ?? 'GET') === 'GET') {
      const after = Number(url.searchParams.get('after') ?? 0)
      const records = [...kind(name).values()].filter((r) => r.seq > after).sort((a, b) => a.seq - b.seq)
      return json({ records: records.map(({ seq: _s, ...r }) => r), cursor: records.at(-1)?.seq ?? after, more: false })
    }
    const results = (body.records as { id: string; updatedAt: number; deleted?: boolean; data?: string }[]).map((pushed) => {
      // A clock more than five minutes ahead is kept at the server's time, as the real server does.
      const r = pushed.updatedAt > Date.now() + 5 * 60_000 ? { ...pushed, updatedAt: Date.now() } : pushed
      const old = kind(name).get(r.id)
      if (old && old.updatedAt >= r.updatedAt) return { id: r.id, status: 'stale' }
      kind(name).set(r.id, { id: r.id, updatedAt: r.updatedAt, deleted: !!r.deleted, ...(r.data ? { data: r.data } : {}), seq: ++seq })
      return { id: r.id, status: 'applied', updatedAt: r.updatedAt }
    })
    return json({ cursor: seq, results })
  })
  /** A record stored before the size limits: pulled without its data. */
  const tooLarge = (k: string, id: string) => kind(k).set(id, { id, updatedAt: 1, deleted: false, tooLarge: true, seq: ++seq })
  return { fetch, tooLarge, stored: (k: string) => [...kind(k).values()] }
}

interface Chat {
  id: string
  title: string
  updatedAt: number
  text: string
  /** Stays on the computer (a chat only local models answered). */
  local?: boolean
}

/** A computer: its preferences and chats, and a sync engine over them, signed in as `account`. */
function device(account: string | null = 'someone@example.com') {
  let prefs: Record<string, unknown> = { selectedModel: 'local-llama', tintedGlass: false }
  const chats = new Map<string, Chat>()
  let state: Partial<SyncState> = {}
  const storage: SyncStorage = { load: () => state, save: (s) => (state = structuredClone(s)) }
  const adapters: SyncAdapter[] = [
    { kind: 'settings', list: () => [{ id: 'preferences', updatedAt: 0, payload: prefs }], apply: (_id, p) => void (prefs = p as typeof prefs), remove: () => undefined },
    {
      kind: 'chats',
      list: (): LocalRecord[] => [...chats.values()].filter((c) => !c.local).map((c) => ({ id: c.id, updatedAt: c.updatedAt, payload: c })),
      exists: (id) => chats.has(id),
      apply: (_id, p) => void chats.set((p as Chat).id, p as Chat),
      remove: (id) => void chats.delete(id),
      keepCopy: (local) => {
        const c = local.payload as Chat
        chats.set(`${c.id}-copy`, { ...c, id: `${c.id}-copy`, title: `${c.title} (this device)` })
      }
    }
  ]
  const me = { account }
  const engine = new SyncEngine(adapters, storage, () => me.account)
  return {
    engine,
    chats,
    me,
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
const make = (account?: string | null) => {
  const d = device(account)
  devices.push(d)
  return d
}

beforeAll(() => setTokenSource({ token: async () => 'access-token', refresh: async () => false }))
afterEach(() => {
  for (const d of devices) d.engine.stop()
  devices = []
  vi.unstubAllGlobals()
})

describe('MCP servers on other computers', () => {
  const server: McpServerConfig = {
    name: 'github',
    mcpType: 'STDIO',
    data: { Command: 'npx', Arguments: ['server-github', '--token', 'ghp_secret', '--api-key=abc'], EnvironmentVariables: { GITHUB_TOKEN: 'ghp_secret', LOG_LEVEL: 'info' }, URL: null }
  }

  it('leave without anything that looks like a key or token', () => {
    const synced = redactServer(server)
    expect(JSON.stringify(synced)).not.toMatch(/ghp_secret|abc/)
    expect(synced.data.EnvironmentVariables).toEqual({ GITHUB_TOKEN: '', LOG_LEVEL: 'info' })
    expect(synced.data.Arguments).toEqual(['server-github', '--token', '', '--api-key='])
    expect(redactServer({ name: 'x', mcpType: 'SSE', data: { URL: 'https://user:pw@mcp.example.com/sse?api_key=k&team=1' } }).data.URL).toBe('https://mcp.example.com/sse?api_key=&team=1')
    // A token in the second value of a repeated parameter, or in a fragment, stays here too.
    const repeated = 'https://mcp.example.com/sse?id=docs&id=Zq8fK2mN4pR7tW1xY5bC9dE3gH6jL0aQ&team=1'
    expect(redactServer({ name: 'x', mcpType: 'SSE', data: { URL: repeated } }).data.URL).toBe('https://mcp.example.com/sse?id=&team=1')
    expect(redactServer({ name: 'x', mcpType: 'SSE', data: { URL: 'https://mcp.example.com/sse#access_token=abc' } }).data.URL).toBe('https://mcp.example.com/sse')
  })

  it('leave without credentials in connection strings, positional arguments or oddly named variables', () => {
    const db: McpServerConfig = {
      name: 'db',
      mcpType: 'STDIO',
      data: {
        Command: 'npx',
        Arguments: ['server-postgres', 'postgres://admin:hunter2@db.internal/app', 'ghp_0123456789abcdefABCDEF0123456789abcd', '--dsn=https://k@sentry.io/1', './data'],
        EnvironmentVariables: { DATABASE_URL: 'postgres://admin:hunter2@db.internal/app', GITHUB_PAT: 'x', SLACK_HOOK: 'https://hooks.slack.com/services/T0/B0/abcdefghijklmnopqrstuvwx1234567890', HOME_URL: 'https://example.com' },
        URL: null
      }
    }
    const synced = redactServer(db)
    expect(JSON.stringify(synced)).not.toMatch(/hunter2|ghp_0123|k@sentry/)
    expect(synced.data.Arguments).toEqual(['server-postgres', 'postgres://db.internal/app', '', '--dsn=', './data'])
    expect(synced.data.EnvironmentVariables).toMatchObject({ DATABASE_URL: 'postgres://db.internal/app', GITHUB_PAT: '', SLACK_HOOK: '', HOME_URL: 'https://example.com' })
    // Back on this computer, its own values stay.
    expect(withLocalSecrets(synced, db).data).toEqual(db.data)
  })

  it('stay here when the address itself carries the key', () => {
    for (const url of [
      'https://mcp.example.com/s/Zq8fK2mN4pR7tW1xY5bC9dE3gH6jL0aQ/sse',
      'https://mcp.example.com/s/dGhpcyBpcyBhIHRva2VuMTIz==/sse',
      'https://mcp.example.com/5f4dcc3b5aa765d61d8327de/sse',
      'https://8f14e45fceea167a5a36dedd4bea2543.mcp.example.com/sse'
    ]) {
      expect(urlHasPathSecret(url), url).toBe(true)
    }
    for (const url of ['https://mcp.example.com/v1/sse', 'https://my-team-tools-production-server-2.example.com/mcp', 'https://api.example.com/projects/customer-support-assistant/mcp', 'https://example.com/releases/1.24.300/sse']) {
      expect(urlHasPathSecret(url), url).toBe(false)
    }
  })

  it('arrive keeping the keys this computer already has', () => {
    const changed = redactServer({ ...server, data: { ...server.data, EnvironmentVariables: { GITHUB_TOKEN: 'other', LOG_LEVEL: 'debug' } } })
    expect(withLocalSecrets(changed, server).data).toMatchObject({
      Arguments: server.data.Arguments,
      EnvironmentVariables: { GITHUB_TOKEN: 'ghp_secret', LOG_LEVEL: 'debug' }
    })
    expect(withLocalSecrets(changed, undefined).data.EnvironmentVariables).toEqual({ GITHUB_TOKEN: '', LOG_LEVEL: 'debug' })
  })
})

describe('sync with the account', () => {
  it('saves a computer’s chats and settings to the account, and a second computer gets them by signing in', async () => {
    const server = fakeServer()
    vi.stubGlobal('fetch', server.fetch)
    const a = make()
    a.chats.set('c1', { id: 'c1', title: 'Trip plans', updatedAt: 1000, text: 'Book the train to Lisbon' })
    a.setPref('selectedModel', 'gemini-4-neon')
    await a.engine.syncNow()
    expect(server.stored('chats').map((r) => JSON.parse(r.data!).text)).toEqual(['Book the train to Lisbon'])

    const b = make()
    b.chats.set('c2', { id: 'c2', title: 'Recipes', updatedAt: 2000, text: 'Dal tadka' })
    await b.engine.syncNow()
    await a.engine.syncNow()

    expect([...b.chats.keys()].sort()).toEqual(['c1', 'c2'])
    expect([...a.chats.keys()].sort()).toEqual(['c1', 'c2'])
    // The computer that signs in takes the account's settings.
    expect(b.prefs.selectedModel).toBe('gemini-4-neon')
    expect(a.engine.status()).toMatchObject({ state: 'idle' })
  })

  it('goes on with the rest when one record can’t be saved here, says so, and tries it again next time', async () => {
    const server = fakeServer()
    vi.stubGlobal('fetch', server.fetch)
    const a = make()
    a.chats.set('c1', { id: 'c1', title: 'One', updatedAt: 1000, text: 'first' })
    a.chats.set('c2', { id: 'c2', title: 'Two', updatedAt: 2000, text: 'second' })
    await a.engine.syncNow()

    const b = make()
    const set = b.chats.set.bind(b.chats)
    b.chats.set = (id, chat) => {
      if (id === 'c1') throw new Error('EBUSY: file is locked')
      return set(id, chat)
    }
    await b.engine.syncNow()
    expect([...b.chats.keys()]).toEqual(['c2'])
    expect(b.engine.status()).toMatchObject({ state: 'error', error: expect.stringContaining('EBUSY') })
    // Nothing here told the account the record is gone.
    expect(server.stored('chats').every((r) => !r.deleted)).toBe(true)

    b.chats.set = set
    await b.engine.syncNow()
    expect([...b.chats.keys()].sort()).toEqual(['c1', 'c2'])
    expect(b.engine.status().state).toBe('idle')
  })

  it('measures records in bytes the way the server does, so non-English chats don’t overflow a request', async () => {
    const server = fakeServer()
    vi.stubGlobal('fetch', server.fetch)
    const a = make()
    // 1.2 million characters but 3.6 MB: over the server's per-record limit.
    a.chats.set('big', { id: 'big', title: 'Too big', updatedAt: 1000, text: 'あ'.repeat(1_200_000) })
    // 0.9 million characters each, 1.8 MB: fine alone, but two don't fit in one request.
    a.chats.set('h1', { id: 'h1', title: 'One', updatedAt: 1000, text: 'é'.repeat(900_000) })
    a.chats.set('h2', { id: 'h2', title: 'Two', updatedAt: 1000, text: 'é'.repeat(900_000) })
    await a.engine.syncNow()
    expect(server.stored('chats').map((r) => r.id).sort()).toEqual(['h1', 'h2'])
    const chatPushes = server.fetch.mock.calls.filter(([url, init]) => String(url).endsWith('/chats') && init?.method === 'POST')
    expect(chatPushes.length).toBe(2)
  })

  it('remembers the version the server kept, so a computer whose clock was ahead still takes later edits', async () => {
    const server = fakeServer()
    vi.stubGlobal('fetch', server.fetch)
    const a = make()
    const b = make()
    // A's clock is a day ahead when it saves the chat.
    a.chats.set('c1', { id: 'c1', title: 'Notes', updatedAt: Date.now() + 86_400_000, text: 'v1' })
    await a.engine.syncNow()
    await b.engine.syncNow()
    b.chats.set('c1', { ...b.chats.get('c1')!, updatedAt: Date.now() + 1000, text: 'v2 from B' })
    await b.engine.syncNow()
    await a.engine.syncNow()
    expect(a.chats.get('c1')?.text).toBe('v2 from B')
  })

  it('passes a record the account stored before the size limits, and counts it as too large', async () => {
    const server = fakeServer()
    vi.stubGlobal('fetch', server.fetch)
    server.tooLarge('chats', 'huge')
    const a = make()
    const status = await a.engine.syncNow()
    expect(a.chats.has('huge')).toBe(false)
    expect(status.skipped).toBe(1)
  })

  it('does nothing while signed out', async () => {
    const server = fakeServer()
    vi.stubGlobal('fetch', server.fetch)
    const a = make(null)
    a.chats.set('c1', { id: 'c1', title: 'Notes', updatedAt: 1000, text: 'v1' })
    expect((await a.engine.syncNow()).state).toBe('off')
    expect(server.fetch).not.toHaveBeenCalled()
  })

  it('sends an edit once and doesn’t echo what it pulled', async () => {
    const server = fakeServer()
    vi.stubGlobal('fetch', server.fetch)
    const a = make()
    const b = make()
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
    await a.engine.syncNow()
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

  // A record the server turned down as too large went out again, megabytes at a time, every round.
  it('doesn’t send a record the server turned down as too large again until it changes', async () => {
    const server = fakeServer()
    const sent: string[] = []
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return server.fetch(input, init)
      const body = JSON.parse(String(init.body)) as { records: { id: string }[] }
      sent.push(...body.records.map((r) => r.id))
      if (!body.records.some((r) => r.id === 'big')) return server.fetch(input, init)
      return new Response(JSON.stringify({ cursor: 0, results: body.records.map((r) => ({ id: r.id, status: 'too_large' })) }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    const a = make()
    a.chats.set('big', { id: 'big', title: 'Big', updatedAt: 1000, text: 'x'.repeat(1000) })
    await a.engine.syncNow()
    await a.engine.syncNow()
    expect(sent.filter((id) => id === 'big')).toHaveLength(1)
    expect(a.engine.status().skipped).toBe(1)
    a.chats.set('big', { id: 'big', title: 'Big', updatedAt: 2000, text: 'y'.repeat(1000) })
    await a.engine.syncNow()
    expect(sent.filter((id) => id === 'big')).toHaveLength(2)
  })

  it('says which chosen records the account has as they are here, and which still wait', async () => {
    const server = fakeServer()
    const a = make()
    a.chats.set('c1', { id: 'c1', title: 'Notes', updatedAt: 1000, text: 'v1' })
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed')
    })
    await a.engine.syncNow()
    expect(await a.engine.uploaded('chats', ['c1'])).toEqual({ synced: 0, waiting: 1, tooLarge: 0 })
    vi.stubGlobal('fetch', server.fetch)
    await a.engine.syncNow()
    expect(await a.engine.uploaded('chats', ['c1'])).toEqual({ synced: 1, waiting: 0, tooLarge: 0 })
    a.chats.set('c1', { id: 'c1', title: 'Notes', updatedAt: 2000, text: 'v2' })
    expect(await a.engine.uploaded('chats', ['c1'])).toEqual({ synced: 0, waiting: 1, tooLarge: 0 })
  })

  // The pull compared against what was here before its fetch, so a rename made meanwhile looked unchanged and was replaced.
  it('keeps an edit made while a pull was on its way', async () => {
    const server = fakeServer()
    const a = make()
    const b = make()
    vi.stubGlobal('fetch', server.fetch)
    a.chats.set('c1', { id: 'c1', title: 'Notes', updatedAt: 1000, text: 'v1' })
    await a.engine.syncNow()
    await b.engine.syncNow()
    a.chats.set('c1', { id: 'c1', title: 'Notes', updatedAt: 2000, text: 'edited on A' })
    await a.engine.syncNow()
    // B renames the chat while its pull of A's edit is in flight.
    let renamed = false
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const res = await server.fetch(input, init)
      if (!renamed && (init?.method ?? 'GET') === 'GET' && input.includes('/chats')) {
        renamed = true
        b.chats.set('c1', { ...b.chats.get('c1')!, title: 'Renamed on B', updatedAt: 2500 })
      }
      return res
    })
    await b.engine.syncNow()
    expect(b.chats.get('c1')?.text).toBe('edited on A')
    expect(b.chats.get('c1-copy')?.title).toBe('Renamed on B (this device)')
  })

  it('keeps local chats on the computer until they’re synced, and never deletes one elsewhere for staying local', async () => {
    const server = fakeServer()
    vi.stubGlobal('fetch', server.fetch)
    const a = make()
    a.chats.set('private', { id: 'private', title: 'Diary', updatedAt: 1000, text: 'only here', local: true })
    await a.engine.syncNow()
    expect(server.stored('chats')).toEqual([])

    // The user syncs it: it uploads like any other.
    a.chats.set('private', { ...a.chats.get('private')!, local: false })
    await a.engine.syncNow()
    expect(server.stored('chats').map((r) => r.id)).toEqual(['private'])

    // Listed no more but still here: not a deletion.
    a.chats.set('private', { ...a.chats.get('private')!, local: true })
    await a.engine.syncNow()
    expect(server.stored('chats')[0].deleted).toBe(false)
  })

  it('stops a round when another account signs in while it runs, so nothing of the first goes to the second', async () => {
    const server = fakeServer()
    const a = make('first@example.com')
    a.chats.set('c1', { id: 'c1', title: 'Notes', updatedAt: 1000, text: 'mine' })
    // The second account signs in while the first pull is on its way back.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        const res = await server.fetch(input, init)
        a.me.account = 'second@example.com'
        return res
      })
    )
    await a.engine.syncNow()
    expect(server.fetch.mock.calls.filter((c) => (c[1]?.method ?? 'GET') === 'POST')).toEqual([])
    expect(a.engine.status().error).toBeUndefined()
  })

  it('keeps the first account’s record held when the second account has it deleted', async () => {
    const first = fakeServer()
    vi.stubGlobal('fetch', first.fetch)
    const a = make('first@example.com')
    a.chats.set('c1', { id: 'c1', title: 'Notes', updatedAt: 1000, text: 'first' })
    await a.engine.syncNow()

    const second = fakeServer()
    await second.fetch('https://x/api/v1/sync/chats', { method: 'POST', body: JSON.stringify({ records: [{ id: 'c1', updatedAt: 500, deleted: true }] }) })
    vi.stubGlobal('fetch', second.fetch)
    a.me.account = 'second@example.com'
    await a.engine.syncNow()
    await a.engine.syncNow()
    expect(second.stored('chats')).toEqual([expect.objectContaining({ id: 'c1', deleted: true })])
    expect(a.chats.get('c1')?.text).toBe('first')
  })

  it('starts over when a different account signs in, without deleting anything from the first one', async () => {
    const first = fakeServer()
    vi.stubGlobal('fetch', first.fetch)
    const a = make('first@example.com')
    a.chats.set('c1', { id: 'c1', title: 'Notes', updatedAt: 1000, text: 'v1' })
    await a.engine.syncNow()

    const second = fakeServer()
    vi.stubGlobal('fetch', second.fetch)
    a.me.account = 'second@example.com'
    // The first account's chat is still on this computer: it stays here and never reaches the second account.
    await a.engine.syncNow()
    expect(second.stored('chats')).toEqual([])
    expect(first.stored('chats')[0].deleted).toBe(false)
    expect(a.chats.get('c1')?.text).toBe('v1')

    // Edited while the second account is signed in: still the first account's.
    a.chats.set('c1', { ...a.chats.get('c1')!, text: 'v2', updatedAt: 2000 })
    // What the second account makes here is its own.
    a.chats.set('c2', { id: 'c2', title: 'Mine', updatedAt: 3000, text: 'second' })
    await a.engine.syncNow()
    expect(second.stored('chats').map((r) => r.id)).toEqual(['c2'])
  })
})
