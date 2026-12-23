import { EventEmitter } from 'node:events'
import type { SyncKind, SyncStatus } from '@shared/types'
import { requestJson, ServerError, SessionChangedError } from '../server/client'
import { hashOf, stableJson } from './records'

/**
 * Keeps this computer's settings, chats, MCP servers and skills in step with the account
 * on the LlamaRun server (/api/v1/sync), the way a website keeps them: whenever someone is
 * signed in, without being asked.
 *
 * Each round, per kind: pull what changed since the last cursor and merge it, then push
 * what changed here. "Changed here" is by content hash against what was last synced, so
 * applying a pulled record never echoes back. When both sides changed a record, chats keep
 * both versions (this computer's becomes a copy); everything else keeps the newer edit.
 */

/** What this computer does with one kind of thing. */
export interface SyncAdapter {
  kind: SyncKind
  /** Everything of this kind that syncs, as plain JSON. */
  list(): LocalRecord[] | Promise<LocalRecord[]>
  apply(id: string, payload: unknown): void | Promise<void>
  remove(id: string): void | Promise<void>
  /** Still here but no longer listed (a chat that stays local): not a deletion to pass on. */
  exists?(id: string): boolean
  /** When both computers changed a record: keep this computer's version under a new id. */
  keepCopy?(local: LocalRecord): void | Promise<void>
  /** Not now (a reply is running): the kind waits for the next round. */
  busy?(): boolean
  /** After a pull changed something (restart MCP servers, say). */
  changed?(): void | Promise<void>
  /**
   * A pulled record of a shape this version never uses (an MCP server that runs a command, synced
   * before that stopped): never applied, and deleted from the account even if something of the same
   * id stays here.
   */
  obsolete?(payload: unknown): boolean
  /** Before each pull: tries again what an earlier pull couldn't apply here (a plugin download, say). */
  retry?(): void | Promise<void>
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
  /** The server's sequence number each kind has been pulled up to. */
  cursors: Partial<Record<SyncKind, number>>
  /** What each record looked like when it last synced. */
  known: Partial<Record<SyncKind, Record<string, Known>>>
  /** When records without a timestamp of their own last changed here (settings). */
  stamps: Partial<Record<SyncKind, Record<string, number>>>
  /** The account the state belongs to. */
  account?: string
  /**
   * Records that were on this computer when a different account signed in: they belong to the
   * earlier account, so they stay here but are never uploaded to this one. A kind without an
   * entry yet is listed on its next round. Absent when nobody else was signed in before.
   */
  held?: Partial<Record<SyncKind, string[]>>
  /** Records the server turned down as too large, by the hash of what was sent: not sent again until they change. */
  tooLarge?: Partial<Record<SyncKind, Record<string, string>>>
  lastSyncedAt?: number
}

export interface SyncStorage {
  load(): Partial<SyncState>
  save(state: SyncState): void
}

interface PullPage {
  records: { id: string; updatedAt: number; deleted: boolean; data?: string; tooLarge?: boolean }[]
  cursor: number
  more: boolean
}

export const ORDER: SyncKind[] = ['settings', 'mcp', 'skills', 'plugins', 'chats']
/**
 * Matches the server's limits (lib/sync.ts), in UTF-8 bytes of the record as it goes in the request
 * body (escaped into a JSON string), so a batch the engine builds is one the server takes.
 */
const MAX_RECORD_BYTES = 3_000_000
const MAX_PUSH_BYTES = 3_300_000
/** A record's size in the push body. */
const wireBytes = (data: string): number => Buffer.byteLength(JSON.stringify(data), 'utf8')
const MAX_PUSH_RECORDS = 50
/** What `known` holds for a pulled record that is never applied here (SyncAdapter.obsolete). */
const OBSOLETE = 'obsolete'
const CHANGE_DELAY_MS = 4_000
const MIN_GAP_MS = 15_000
const FOCUS_STALE_MS = 60_000
const PERIOD_MS = 5 * 60_000

export class SyncEngine extends EventEmitter<{ changed: [SyncStatus] }> {
  private state: SyncState
  private running: Promise<void> | null = null
  private again = false
  private applyingDepth = 0
  private error: string | undefined
  /** Why a pulled record couldn't be written here this round (a locked file, say). */
  private unwritten: string | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private interval: ReturnType<typeof setInterval> | undefined
  private skipped = new Set<string>()
  private conflicts = 0
  private adapters: Map<SyncKind, SyncAdapter>
  /** Whether the account the running round belongs to is still the one signed in. */
  private still: () => boolean = () => true

  constructor(
    adapters: SyncAdapter[],
    private storage: SyncStorage,
    private account: () => string | null,
    /** Extra facts for the status (chats on local models that aren't synced). */
    private extra: () => Partial<SyncStatus> = () => ({})
  ) {
    super()
    this.adapters = new Map(adapters.map((a) => [a.kind, a]))
    this.state = { cursors: {}, known: {}, stamps: {}, ...storage.load() }
  }

  /** True while pulled records are being written, so store listeners don't count them as edits here. */
  get applying(): boolean {
    return this.applyingDepth > 0
  }

  status(): SyncStatus {
    const state: SyncStatus['state'] = !this.account() ? 'off' : this.running ? 'syncing' : this.error ? 'error' : 'idle'
    return {
      state,
      ...(this.state.lastSyncedAt ? { lastSyncedAt: this.state.lastSyncedAt } : {}),
      ...(this.error ? { error: this.error } : {}),
      ...(this.skipped.size ? { skipped: this.skipped.size } : {}),
      ...(this.conflicts ? { conflicts: this.conflicts } : {}),
      ...this.extra()
    }
  }

  /** Whether the account has these records as they are here now, or they still wait, or are too large to sync. */
  async uploaded(kind: SyncKind, ids: string[]): Promise<NonNullable<SyncStatus['requested']>> {
    const out = { synced: 0, waiting: 0, tooLarge: 0 }
    const adapter = this.adapters.get(kind)
    const locals = new Map(adapter ? (await adapter.list()).map((r) => [r.id, r]) : [])
    const known = this.account() === this.state.account ? (this.state.known[kind] ?? {}) : {}
    for (const id of ids) {
      const local = locals.get(id)
      if (local?.tooLarge || this.skipped.has(`${kind}:${id}`)) out.tooLarge++
      else if (local && known[id]?.hash === hashOf(local.payload)) out.synced++
      else out.waiting++
    }
    return out
  }

  /** Records that a record without a timestamp of its own (settings) changed here. */
  stamp(kind: SyncKind, id: string, at = Date.now()): void {
    ;(this.state.stamps[kind] ??= {})[id] = at
    this.persist()
  }

  /** Starts syncing every few minutes (and soon after launch). */
  start(): void {
    if (this.interval) return
    this.interval = setInterval(() => this.request('timer'), PERIOD_MS)
    this.interval.unref?.()
    this.request('timer', 10_000)
  }

  stop(): void {
    clearInterval(this.interval)
    clearTimeout(this.timer)
    this.interval = undefined
    this.timer = undefined
  }

  /** Asks for a round soon: after a change here (debounced), on focus (if it's been a while), or on the timer. */
  request(reason: 'change' | 'focus' | 'timer', delay = reason === 'change' ? CHANGE_DELAY_MS : 0): void {
    if (!this.account() || this.applying) return
    const since = Date.now() - (this.state.lastSyncedAt ?? 0)
    if (reason === 'focus' && since < FOCUS_STALE_MS) return
    const wait = Math.max(delay, reason === 'change' ? MIN_GAP_MS - since : 0)
    clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.syncNow(), Math.max(0, wait))
    this.timer.unref?.()
  }

  /** One round now (or joins the one running). */
  syncNow(): Promise<SyncStatus> {
    if (!this.account()) return Promise.resolve(this.status())
    if (this.running) {
      this.again = true
      return this.running.then(() => this.status())
    }
    this.running = (async () => {
      for (let round = 0; round < 3; round++) {
        this.again = false
        await this.round()
        if (!this.again) break
      }
    })().finally(() => {
      this.running = null
      this.emitChanged()
    })
    this.emitChanged()
    return this.running.then(() => this.status())
  }

  /** Tells listeners the status changed (a chat became syncable, say). */
  emitChanged(): void {
    this.emit('changed', this.status())
  }

  private async round(): Promise<void> {
    const account = this.account()
    if (!account) return
    if (this.state.account !== account) {
      // Another account's records don't belong in this one: start over for this account, and hold
      // back what is already here when someone else was signed in (it's theirs, not this account's).
      const before = this.state.account
      this.state = { cursors: {}, known: {}, stamps: {}, account, ...(before ? { held: {} } : {}) }
    }
    // Every request, retry and local write of this round belongs to this account: once someone else
    // signs in (or nobody is), the round stops where it is.
    this.still = () => this.account() === account
    this.unwritten = undefined
    try {
      for (const kind of ORDER) {
        const adapter = this.adapters.get(kind)
        if (!adapter) continue
        if (adapter.busy?.()) {
          this.request('change')
          continue
        }
        try {
          await this.syncKind(adapter)
        } catch (err) {
          // A kind this server doesn't sync yet (the app is newer than the server): the others still do.
          if (err instanceof ServerError && err.status === 404 && err.code === 'NOT_FOUND') continue
          throw err
        }
      }
      this.state.lastSyncedAt = Date.now()
      this.error = this.unwritten
    } catch (err) {
      if (err instanceof SessionChangedError) {
        // Not this round's account anymore: the next round starts for whoever is signed in now.
        this.request('timer', 2000)
        return
      }
      this.error = err instanceof ServerError && err.code === 'UNAUTHORIZED' ? 'Signed out: sign in to keep syncing.' : ((err as Error)?.message ?? String(err))
    } finally {
      this.still = () => true
      this.persist()
    }
  }

  /** Stops the round when its account isn't signed in anymore. */
  private check(): void {
    if (!this.still()) throw new SessionChangedError()
  }

  private async syncKind(adapter: SyncAdapter): Promise<void> {
    const kind = adapter.kind
    const known = (this.state.known[kind] ??= {})
    const stamps = (this.state.stamps[kind] ??= {})
    const listLocal = async (): Promise<Map<string, LocalRecord>> =>
      new Map((await adapter.list()).map((r) => [r.id, { ...r, updatedAt: Math.max(r.updatedAt, stamps[r.id] ?? 0) }]))
    let locals = await listLocal()
    if (this.state.held && !this.state.held[kind]) {
      this.state.held[kind] = [...locals.keys()]
      this.persist()
    }
    const held = new Set(this.state.held?.[kind] ?? [])
    if (adapter.retry) await this.whileApplying(() => adapter.retry!())

    // Pull. From cursor 0 the pull sees everything the server has, so what it lacks can be uploaded.
    const full = !this.state.cursors[kind]
    const seen = new Set<string>()
    let after = this.state.cursors[kind] ?? 0
    let pulled = false
    // Records that couldn't be written here don't stop the others; the next round pulls again from the
    // first page that had one.
    const failed = new Set<string>()
    let retryFrom: number | undefined
    for (;;) {
      const page = await requestJson<PullPage>(`/api/v1/sync/${kind}?after=${after}`, { auth: 'required', timeoutMs: 60_000, still: this.still })
      this.check()
      // What's here now, not before the fetch: an edit made while the page was on its way (a chat renamed)
      // isn't taken for unchanged and replaced. A reply that started meanwhile stops the pull where it
      // is, with the cursor left before this page, and the kind syncs again once it's done.
      if (page.records.length) locals = await listLocal()
      let interrupted = false
      for (const record of page.records) {
        if (adapter.busy?.()) {
          interrupted = true
          break
        }
        seen.add(record.id)
        try {
          if (await this.merge(adapter, record, locals, known, stamps, held)) pulled = true
        } catch (err) {
          if (err instanceof SessionChangedError) throw err
          failed.add(record.id)
          retryFrom ??= after
          this.unwritten ??= `Couldn’t save something that synced: ${err instanceof Error ? err.message : String(err)}`
        }
      }
      if (interrupted) {
        this.persist()
        if (pulled) await this.whileApplying(() => adapter.changed?.())
        this.request('change')
        return
      }
      // A page the server filtered down to nothing still moves the cursor: keep going while it does.
      const moved = page.cursor > after
      after = page.cursor
      this.state.cursors[kind] = retryFrom ?? after
      this.persist()
      if (!page.more || (!page.records.length && !moved)) break
    }
    if (pulled) {
      await this.whileApplying(() => adapter.changed?.())
      locals = await listLocal()
    }

    // Push what changed here, and what the server lacks after a full pull.
    const pushes: { record: { id: string; updatedAt: number; deleted?: boolean; data?: string }; hash: string | null }[] = []
    for (const local of locals.values()) {
      if (held.has(local.id)) continue // another account's: stays here, never uploaded to this one
      if (failed.has(local.id)) continue // the account's version isn't here yet: this one must not replace it
      if (local.tooLarge) {
        this.skipped.add(`${kind}:${local.id}`)
        continue
      }
      const hash = hashOf(local.payload)
      const rejected = this.state.tooLarge?.[kind]
      if (rejected?.[local.id] === hash) {
        this.skipped.add(`${kind}:${local.id}`)
        continue
      }
      if (rejected?.[local.id]) delete rejected[local.id]
      const k = known[local.id]
      if (k?.hash === hash && !(full && !seen.has(local.id))) continue
      const data = stableJson(local.payload)
      if (wireBytes(data) > MAX_RECORD_BYTES) {
        this.skipped.add(`${kind}:${local.id}`)
        continue
      }
      this.skipped.delete(`${kind}:${local.id}`)
      pushes.push({ record: { id: local.id, updatedAt: Math.max(local.updatedAt || Date.now(), (k?.updatedAt ?? 0) + 1), data }, hash })
    }
    for (const [id, k] of Object.entries(known)) {
      if (locals.has(id) || failed.has(id) || (k.hash !== OBSOLETE && adapter.exists?.(id))) continue
      if (full && !seen.has(id)) delete known[id]
      else pushes.push({ record: { id, updatedAt: Math.max(Date.now(), k.updatedAt + 1), deleted: true }, hash: null })
    }
    for (const batch of batches(pushes)) {
      this.check()
      const res = await requestJson<{ cursor: number; results: { id: string; status: 'applied' | 'stale' | 'too_large'; updatedAt?: number }[] }>(`/api/v1/sync/${kind}`, {
        method: 'POST',
        body: { records: batch.map((p) => p.record) },
        auth: 'required',
        timeoutMs: 120_000,
        still: this.still
      })
      let applied = 0
      res.results.forEach((result, i) => {
        const push = batch[i]
        if (!push || push.record.id !== result.id) return
        if (result.status === 'too_large') {
          // Over what the server keeps for one record: skipped, like one found too large here, and not
          // sent again (every round) until it changes.
          this.skipped.add(`${kind}:${result.id}`)
          if (push.hash) ((this.state.tooLarge ??= {})[kind] ??= {})[result.id] = push.hash
          return
        }
        if (result.status !== 'applied') {
          // The server has a newer version; the next round pulls it.
          this.again = true
          return
        }
        applied++
        // The version the server kept (a clock that was ahead is brought back to its time), so edits made
        // later on other computers are newer than it.
        if (push.hash) known[result.id] = { hash: push.hash, updatedAt: result.updatedAt ?? push.record.updatedAt }
        else delete known[result.id]
      })
      // Nobody else wrote in between: skip pulling our own records back.
      if (res.cursor === (this.state.cursors[kind] ?? 0) + applied) this.state.cursors[kind] = res.cursor
      this.persist()
    }
  }

  /** Merges one pulled record; true when it changed something here. */
  private async merge(
    adapter: SyncAdapter,
    record: PullPage['records'][number],
    locals: Map<string, LocalRecord>,
    known: Record<string, Known>,
    stamps: Record<string, number>,
    held: Set<string>
  ): Promise<boolean> {
    if (held.has(record.id)) {
      // This account has its own record under the same id: its version replaces the earlier account's
      // here, and only once it has, the record is this account's. A deletion (or anything that can't be
      // applied) leaves the earlier account's record held: it stays here and is never uploaded to this one.
      if (record.deleted) return false
      let payload: unknown
      try {
        payload = JSON.parse(record.data ?? '')
      } catch {
        return false
      }
      if (adapter.obsolete?.(payload)) return false
      await this.whileApplying(() => adapter.apply(record.id, payload))
      held.delete(record.id)
      const list = this.state.held?.[adapter.kind]
      if (list) this.state.held![adapter.kind] = list.filter((id) => id !== record.id)
      locals.delete(record.id)
      known[record.id] = { hash: hashOf(payload), updatedAt: record.updatedAt }
      return true
    }
    if (record.tooLarge) {
      // Stored on the account before the size limits; no response can carry it, so it's passed.
      this.skipped.add(`${adapter.kind}:${record.id}`)
      return false
    }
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
      payload = JSON.parse(record.data ?? '')
    } catch {
      return false // not JSON: leave it
    }
    if (adapter.obsolete?.(payload)) {
      // Never applied; the push that follows deletes it from the account.
      known[record.id] = { hash: OBSOLETE, updatedAt: record.updatedAt }
      return false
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
        // This computer's edit is newer: it stays, and is pushed over the server's.
        known[record.id] = { hash: remoteHash, updatedAt: record.updatedAt }
        return false
      }
    }
    await this.whileApplying(() => adapter.apply(record.id, payload))
    known[record.id] = { hash: remoteHash, updatedAt: record.updatedAt }
    if (record.id in stamps) stamps[record.id] = record.updatedAt
    return true
  }

  private async whileApplying<T>(fn: () => T | Promise<T>): Promise<T> {
    this.check()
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
}

/** Pushes in requests the server takes: at most 50 records and ~3.3 MB each. */
function batches<T extends { record: { data?: string } }>(items: T[]): T[][] {
  const out: T[][] = []
  let current: T[] = []
  let bytes = 0
  for (const item of items) {
    // As it goes in the request: the record's JSON (its data escaped) and the comma between records.
    const size = wireBytes(JSON.stringify(item.record)) + 1
    if (current.length && (current.length >= MAX_PUSH_RECORDS || bytes + size > MAX_PUSH_BYTES)) {
      out.push(current)
      current = []
      bytes = 0
    }
    current.push(item)
    bytes += size
  }
  if (current.length) out.push(current)
  return out
}
