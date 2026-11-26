import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { SyncKind, SyncKinds, SyncStatus } from '@shared/types'
import { requestJson, ServerError } from '../server/client'
import { createKey, decrypt, encrypt, hashOf, openKey, stableJson, type SyncKeyMeta } from './crypto'

/**
 * Keeps this device's settings, chats, MCP servers and skills in step with the account's
 * other devices, through the server's /api/v1/sync (which only ever sees ciphertext).
 *
 * Each round, per kind: pull what changed since the last cursor and merge it, then push
 * what changed here. "Changed here" is by content hash against what was last synced, so
 * applying a pulled record never echoes back. When both sides changed a record, chats keep
 * both versions (this device's becomes a copy); everything else keeps the newer edit.
 */

/** What this device does with one kind of thing. */
export interface SyncAdapter {
  kind: SyncKind
  /** Everything of this kind that should sync, as plain JSON. */
  list(): LocalRecord[] | Promise<LocalRecord[]>
  apply(id: string, payload: unknown): void | Promise<void>
  remove(id: string): void | Promise<void>
  /** When both devices changed a record: keep this device's version under a new id. */
  keepCopy?(local: LocalRecord): void | Promise<void>
  /** Not now (a reply is running): the kind waits for the next round. */
  busy?(): boolean
  /** After a pull changed something (restart MCP servers, say). */
  changed?(): void | Promise<void>
}

export interface LocalRecord {
  id: string
  /** When it last changed here (ms), 0 when unknown. */
  updatedAt: number
  payload: unknown
  /** Here, but too big to sync: never pushed, never overwritten, and not taken for deleted. */
  tooLarge?: boolean
}

interface Known {
  hash: string
  updatedAt: number
}

export interface SyncState {
  enabled: boolean
  kinds: SyncKinds
  /** The server's sequence number each kind has been pulled up to. */
  cursors: Partial<Record<SyncKind, number>>
  /** What each record looked like when it last synced. */
  known: Partial<Record<SyncKind, Record<string, Known>>>
  /** When records without a timestamp of their own last changed here (settings). */
  stamps: Partial<Record<SyncKind, Record<string, number>>>
  /** The account the state belongs to. */
  account?: string
  /** Fingerprint of the key the cursors belong to. */
  keyId?: string
  lastSyncedAt?: number
}

export interface SyncStorage {
  load(): Partial<SyncState>
  save(state: SyncState): void
  /** The derived key, kept with the OS's encryption; null when it isn't available (then it lives in memory). */
  loadKey(): Buffer | null
  saveKey(key: Buffer | null): void
}

interface PullPage {
  records: { id: string; updatedAt: number; deleted: boolean; data?: string }[]
  cursor: number
  more: boolean
}

export const ORDER: SyncKind[] = ['settings', 'mcp', 'skills', 'chats']
export const ALL_KINDS: SyncKinds = { settings: true, chats: true, mcp: true, skills: true }
/** Matches the server's limits (lib/sync.ts). */
const MAX_RECORD_CHARS = 3_000_000
const MAX_PUSH_CHARS = 3_300_000
const MAX_PUSH_RECORDS = 50
const MIN_PASSPHRASE = 8
const CHANGE_DELAY_MS = 4_000
const MIN_GAP_MS = 15_000
const FOCUS_STALE_MS = 60_000
const PERIOD_MS = 5 * 60_000

class KeyChangedError extends Error {}

const keyIdOf = (key: Buffer): string => createHash('sha256').update(key).digest('hex').slice(0, 16)

export class SyncEngine extends EventEmitter<{ changed: [SyncStatus] }> {
  private state: SyncState
  private key: Buffer | null
  private running: Promise<void> | null = null
  private again = false
  private applyingDepth = 0
  private error: string | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private interval: ReturnType<typeof setInterval> | undefined
  private skipped = new Set<string>()
  private conflicts = 0
  private adapters: Map<SyncKind, SyncAdapter>

  constructor(
    adapters: SyncAdapter[],
    private storage: SyncStorage,
    private account: () => string | null
  ) {
    super()
    this.adapters = new Map(adapters.map((a) => [a.kind, a]))
    const saved = storage.load()
    this.state = { enabled: false, kinds: { ...ALL_KINDS }, cursors: {}, known: {}, stamps: {}, ...saved }
    this.state.kinds = { ...ALL_KINDS, ...saved.kinds }
    this.key = this.state.enabled ? storage.loadKey() : null
  }

  /** True while pulled records are being written, so store listeners don't count them as edits here. */
  get applying(): boolean {
    return this.applyingDepth > 0
  }

  status(): SyncStatus {
    const { enabled, kinds, lastSyncedAt } = this.state
    const state: SyncStatus['state'] = !enabled ? 'off' : !this.key ? 'locked' : this.running ? 'syncing' : this.error ? 'error' : 'idle'
    return {
      enabled,
      kinds: { ...kinds },
      state,
      ...(lastSyncedAt ? { lastSyncedAt } : {}),
      ...(this.error ? { error: this.error } : {}),
      ...(this.skipped.size ? { skipped: this.skipped.size } : {}),
      ...(this.conflicts ? { conflicts: this.conflicts } : {})
    }
  }

  /** Records that a record without a timestamp of its own (settings) changed here. */
  stamp(kind: SyncKind, id: string, at = Date.now()): void {
    ;(this.state.stamps[kind] ??= {})[id] = at
    this.persist()
  }

  /**
   * Turns sync on with the account's passphrase: sets sync up when the account hasn't yet,
   * otherwise checks the passphrase against it. Also unlocks sync after a restart without
   * OS encryption, or after the passphrase was changed on another device.
   */
  async enable(passphrase: string, kinds?: Partial<SyncKinds>): Promise<SyncStatus> {
    const account = this.account()
    if (!account) throw new Error('Sign in to your LlamaRun account to sync.')
    const { key: meta } = await requestJson<{ key: SyncKeyMeta | null }>('/api/v1/sync', { auth: 'required', timeoutMs: 20_000 })
    let key: Buffer
    if (meta) key = await openKey(passphrase, meta)
    else {
      if (passphrase.length < MIN_PASSPHRASE) throw new Error(`Use a passphrase of at least ${MIN_PASSPHRASE} characters.`)
      const created = await createKey(passphrase)
      try {
        await requestJson('/api/v1/sync', { method: 'PUT', body: { key: created.meta }, auth: 'required', timeoutMs: 20_000 })
        key = created.key
      } catch (err) {
        // Another device set sync up a moment ago: this passphrase has to match its.
        if (!(err instanceof ServerError) || err.status !== 409) throw err
        const again = await requestJson<{ key: SyncKeyMeta | null }>('/api/v1/sync', { auth: 'required', timeoutMs: 20_000 })
        if (!again.key) throw err
        key = await openKey(passphrase, again.key)
      }
    }
    this.useKey(key, account)
    if (kinds) this.state.kinds = { ...this.state.kinds, ...kinds }
    this.state.enabled = true
    this.error = undefined
    this.persist()
    this.start()
    void this.syncNow()
    return this.status()
  }

  /**
   * A forgotten passphrase: sets sync up again with a new one. Everything synced under the
   * old one is deleted from the server (this device's copies stay and upload again).
   */
  async resetPassphrase(passphrase: string): Promise<SyncStatus> {
    const account = this.account()
    if (!account) throw new Error('Sign in to your LlamaRun account to sync.')
    if (passphrase.length < MIN_PASSPHRASE) throw new Error(`Use a passphrase of at least ${MIN_PASSPHRASE} characters.`)
    const created = await createKey(passphrase)
    await requestJson('/api/v1/sync', { method: 'PUT', body: { key: created.meta, replace: true }, auth: 'required', timeoutMs: 60_000 })
    this.useKey(created.key, account)
    this.state.enabled = true
    this.error = undefined
    this.persist()
    this.start()
    void this.syncNow()
    return this.status()
  }

  /** Stops syncing on this device. What's on the server stays, for the other devices. */
  disable(): SyncStatus {
    this.state.enabled = false
    this.key = null
    this.storage.saveKey(null)
    this.error = undefined
    this.stop()
    this.persist()
    this.emitChanged()
    return this.status()
  }

  /** Deletes everything synced from the server (every device keeps its own copies) and stops syncing here. */
  async deleteServerData(): Promise<SyncStatus> {
    await requestJson('/api/v1/sync', { method: 'DELETE', auth: 'required', timeoutMs: 60_000 })
    this.state.cursors = {}
    return this.disable()
  }

  setKinds(kinds: Partial<SyncKinds>): SyncStatus {
    this.state.kinds = { ...this.state.kinds, ...kinds }
    this.persist()
    this.request('change')
    return this.status()
  }

  /** Starts the timer that syncs every few minutes (called at launch and when sync is turned on). */
  start(): void {
    if (!this.state.enabled || this.interval) return
    this.interval = setInterval(() => this.request('timer'), PERIOD_MS)
    this.interval.unref?.()
    this.request('timer', 15_000)
  }

  stop(): void {
    clearInterval(this.interval)
    clearTimeout(this.timer)
    this.interval = undefined
    this.timer = undefined
  }

  /** Asks for a round soon: after a change here (debounced), on focus (if it's been a while), or on the timer. */
  request(reason: 'change' | 'focus' | 'timer', delay = reason === 'change' ? CHANGE_DELAY_MS : 0): void {
    if (!this.state.enabled || !this.key || this.applying) return
    const since = Date.now() - (this.state.lastSyncedAt ?? 0)
    if (reason === 'focus' && since < FOCUS_STALE_MS) return
    const wait = Math.max(delay, reason === 'change' ? MIN_GAP_MS - since : 0)
    clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.syncNow(), Math.max(0, wait))
    this.timer.unref?.()
  }

  /** One round now (or joins the one running). */
  syncNow(): Promise<SyncStatus> {
    if (!this.state.enabled || !this.key) return Promise.resolve(this.status())
    if (this.running) {
      this.again = true
      return this.running.then(() => this.status())
    }
    this.running = (async () => {
      for (let round = 0; round < 3; round++) {
        this.again = false
        await this.round()
        if (!this.again || !this.key) break
      }
    })().finally(() => {
      this.running = null
      this.emitChanged()
    })
    this.emitChanged()
    return this.running.then(() => this.status())
  }

  private useKey(key: Buffer, account: string): void {
    if (this.state.account !== account) {
      // Another account's records don't belong in this one.
      this.state = { ...this.state, cursors: {}, known: {}, stamps: {}, account }
    } else if (this.state.keyId !== keyIdOf(key)) {
      // A new key means the server was emptied: pull everything again and upload what it lacks.
      this.state.cursors = {}
    }
    this.state.keyId = keyIdOf(key)
    this.key = key
    this.storage.saveKey(key)
  }

  private async round(): Promise<void> {
    const account = this.account()
    if (!account) {
      this.error = 'Signed out: sign in to keep syncing.'
      return
    }
    if (this.state.account && account !== this.state.account) {
      this.disable()
      this.error = 'Sync was turned off because a different account signed in.'
      return
    }
    try {
      for (const kind of ORDER) {
        const adapter = this.adapters.get(kind)
        if (!adapter || !this.state.kinds[kind]) continue
        if (adapter.busy?.()) {
          this.request('change')
          continue
        }
        await this.syncKind(adapter)
      }
      this.state.lastSyncedAt = Date.now()
      this.error = undefined
    } catch (err) {
      if (err instanceof KeyChangedError) {
        this.key = null
        this.storage.saveKey(null)
        this.error = 'Sync was set up again with a new passphrase on another device. Enter it to keep syncing.'
      } else if (err instanceof ServerError && err.code === 'UNAUTHORIZED') this.error = 'Signed out: sign in to keep syncing.'
      else this.error = (err as Error)?.message ?? String(err)
    } finally {
      this.persist()
    }
  }

  private async syncKind(adapter: SyncAdapter): Promise<void> {
    const kind = adapter.kind
    const known = (this.state.known[kind] ??= {})
    const stamps = (this.state.stamps[kind] ??= {})
    const listLocal = async (): Promise<Map<string, LocalRecord>> =>
      new Map((await adapter.list()).map((r) => [r.id, { ...r, updatedAt: Math.max(r.updatedAt, stamps[r.id] ?? 0) }]))
    let locals = await listLocal()

    // Pull. From cursor 0 the pull sees everything the server has, so what it lacks can be uploaded.
    const full = !this.state.cursors[kind]
    const seen = new Set<string>()
    let after = this.state.cursors[kind] ?? 0
    let pulled = false
    for (;;) {
      const page = await requestJson<PullPage>(`/api/v1/sync/${kind}?after=${after}`, { auth: 'required', timeoutMs: 60_000 })
      for (const record of page.records) {
        seen.add(record.id)
        if (await this.merge(adapter, record, locals, known, stamps)) pulled = true
      }
      after = page.cursor
      this.state.cursors[kind] = after
      this.persist()
      if (!page.more || !page.records.length) break
    }
    if (pulled) {
      await this.whileApplying(() => adapter.changed?.())
      locals = await listLocal()
    }

    // Push what changed here, and what the server lacks after a full pull.
    const key = this.key!
    const pushes: { record: { id: string; updatedAt: number; deleted?: boolean; data?: string }; hash: string | null }[] = []
    for (const local of locals.values()) {
      if (local.tooLarge) {
        this.skipped.add(`${kind}:${local.id}`)
        continue
      }
      const hash = hashOf(local.payload)
      const k = known[local.id]
      if (k?.hash === hash && !(full && !seen.has(local.id))) continue
      const data = encrypt(key, `${kind}:${local.id}`, stableJson(local.payload))
      if (data.length > MAX_RECORD_CHARS) {
        this.skipped.add(`${kind}:${local.id}`)
        continue
      }
      this.skipped.delete(`${kind}:${local.id}`)
      pushes.push({ record: { id: local.id, updatedAt: Math.max(local.updatedAt || Date.now(), (k?.updatedAt ?? 0) + 1), data }, hash })
    }
    for (const [id, k] of Object.entries(known)) {
      if (locals.has(id)) continue
      if (full && !seen.has(id)) delete known[id]
      else pushes.push({ record: { id, updatedAt: Math.max(Date.now(), k.updatedAt + 1), deleted: true }, hash: null })
    }
    for (const batch of batches(pushes)) {
      const res = await requestJson<{ cursor: number; results: { id: string; status: 'applied' | 'stale' }[] }>(`/api/v1/sync/${kind}`, {
        method: 'POST',
        body: { records: batch.map((p) => p.record) },
        auth: 'required',
        timeoutMs: 120_000
      })
      let applied = 0
      res.results.forEach((result, i) => {
        const push = batch[i]
        if (!push || push.record.id !== result.id) return
        if (result.status !== 'applied') {
          // The server has a newer version; the next round pulls it.
          this.again = true
          return
        }
        applied++
        if (push.hash) known[result.id] = { hash: push.hash, updatedAt: push.record.updatedAt }
        else delete known[result.id]
      })
      // Nobody else wrote in between: skip pulling our own records back.
      if (res.cursor === (this.state.cursors[kind] ?? 0) + applied) this.state.cursors[kind] = res.cursor
      this.persist()
    }
  }

  /** Merges one pulled record; true when it changed something here. */
  private async merge(adapter: SyncAdapter, record: PullPage['records'][number], locals: Map<string, LocalRecord>, known: Record<string, Known>, stamps: Record<string, number>): Promise<boolean> {
    const kind = adapter.kind
    const k = known[record.id]
    if (k && record.updatedAt <= k.updatedAt) return false
    const local = locals.get(record.id)
    if (local?.tooLarge) return false
    const localHash = local ? hashOf(local.payload) : undefined
    const changedHere = !!local && localHash !== k?.hash

    if (record.deleted) {
      if (!local) delete known[record.id]
      else if (!changedHere) {
        await this.whileApplying(() => adapter.remove(record.id))
        delete known[record.id]
        locals.delete(record.id)
        return true
      } else known[record.id] = { hash: 'deleted', updatedAt: record.updatedAt } // edited here after it was deleted there: kept, and pushed
      return false
    }

    let payload: unknown
    try {
      payload = JSON.parse(decrypt(this.key!, `${kind}:${record.id}`, record.data ?? '').toString('utf8'))
    } catch {
      await this.checkKey()
      return false // unreadable but the key is right: leave it
    }
    const remoteHash = hashOf(payload)
    if (local && localHash === remoteHash) {
      known[record.id] = { hash: remoteHash, updatedAt: record.updatedAt }
      return false
    }
    if (local && changedHere) {
      if (adapter.keepCopy) {
        await this.whileApplying(() => adapter.keepCopy!(local))
        this.conflicts++
      } else if (local.updatedAt > record.updatedAt) {
        // This device's edit is newer: it stays, and is pushed over the server's.
        known[record.id] = { hash: remoteHash, updatedAt: record.updatedAt }
        return false
      }
    }
    await this.whileApplying(() => adapter.apply(record.id, payload))
    known[record.id] = { hash: remoteHash, updatedAt: record.updatedAt }
    if (record.id in stamps) stamps[record.id] = record.updatedAt
    return true
  }

  /** After a record didn't decrypt: is the account still on this key? */
  private async checkKey(): Promise<void> {
    const { key: meta } = await requestJson<{ key: SyncKeyMeta | null }>('/api/v1/sync', { auth: 'required', timeoutMs: 20_000 })
    try {
      if (meta && decrypt(this.key!, 'check', meta.check).length) return
    } catch {
      // a different key
    }
    throw new KeyChangedError()
  }

  private async whileApplying<T>(fn: () => T | Promise<T>): Promise<T> {
    this.applyingDepth++
    try {
      return await fn()
    } finally {
      this.applyingDepth--
    }
  }

  private persist(): void {
    this.storage.save(this.state)
  }

  private emitChanged(): void {
    this.emit('changed', this.status())
  }
}

/** Pushes in requests the server takes: at most 50 records and ~3.3 MB each. */
function batches<T extends { record: { data?: string } }>(items: T[]): T[][] {
  const out: T[][] = []
  let current: T[] = []
  let chars = 0
  for (const item of items) {
    const size = item.record.data?.length ?? 0
    if (current.length && (current.length >= MAX_PUSH_RECORDS || chars + size > MAX_PUSH_CHARS)) {
      out.push(current)
      current = []
      chars = 0
    }
    current.push(item)
    chars += size
  }
  if (current.length) out.push(current)
  return out
}
