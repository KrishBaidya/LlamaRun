import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { safeStorage, shell } from 'electron'
import type { PlanInfo, PlanStatus, UsageInfo, UserProfile } from '@shared/types'
import { PROTOCOL } from '@shared/constants'
import { analytics } from './analytics'
import { settings } from './settings'
import { readJson, writeJson } from './jsonFile'
import { userDataPath } from './paths'
import { request, requestJson, serverUrl, setTokenSource } from './server/client'

interface StoredAuth {
  /** base64 of the safeStorage-encrypted access token. Never plain text: without encryption tokens stay in memory. */
  token: string
  encrypted: boolean
  /** base64 of the encrypted refresh token, when the server gave one (sign-ins since the code flow). */
  refreshToken?: string
  /** When the access token expires (ms since epoch); absent for older 30-day tokens. */
  expiresAt?: number
  name: string
  email: string
  photoURL: string
  /** The account's id (Firebase uid), when the server sends it. Links app and website analytics. */
  uid?: string
  /** Cached from /api/v1/me so the UI has something to show offline. */
  plan?: PlanInfo
  usage?: UsageInfo
  /** When the account was last read from the server (ms since epoch). */
  fetchedAt?: number
}

/** The profile photo, kept on disk so it shows offline and isn't downloaded on every open. */
interface CachedAvatar {
  url: string
  dataUrl: string
}

const EMPTY: StoredAuth = { token: '', encrypted: false, name: 'User', email: '', photoURL: '' }

/** Account fields read from the server. */
export interface AccountInfo {
  name: string
  email: string
  photoURL: string
  uid?: string
  plan?: PlanInfo
  usage?: UsageInfo
}

const PLAN_STATUSES: readonly PlanStatus[] = ['active', 'pending', 'halted', 'cancelled', 'none']

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '')
const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

function parsePlan(value: unknown): PlanInfo | undefined {
  const p = record(value)
  if (p.tier !== 'free' && p.tier !== 'pro') return undefined
  const status = PLAN_STATUSES.includes(p.status as PlanStatus) ? (p.status as PlanStatus) : 'none'
  return { tier: p.tier, status, currentPeriodEnd: str(p.currentPeriodEnd) || null }
}

function parseUsage(value: unknown): UsageInfo | undefined {
  const u = record(value)
  const used = num(u.used)
  const limit = num(u.limit)
  if (used === undefined || limit === undefined) return undefined
  return { used: Math.max(0, used), limit: Math.max(0, limit), periodEnd: str(u.periodEnd) }
}

/**
 * Maps a `GET /api/v1/me` body (or the legacy `/api/auth/get-profile` body,
 * which only has `profile`) to the fields we store.
 */
export function parseAccount(body: unknown): AccountInfo {
  const b = record(body)
  const p = record(b.profile)
  const uid = str(b.uid) || str(p.uid)
  return {
    name: str(p.displayName) || 'User',
    email: str(p.email),
    photoURL: str(p.photoURL),
    ...(uid ? { uid } : {}),
    plan: parsePlan(b.plan),
    usage: parseUsage(b.usage)
  }
}

/** Tokens from POST /api/v1/auth/exchange and /refresh. */
export interface DesktopTokens {
  token: string
  refreshToken?: string
  /** Access token lifetime (seconds). */
  expiresIn?: number
}

/** A sign-in the user started from the app: only its deep link is accepted, and only this long. */
const SIGN_IN_WINDOW_MS = 15 * 60_000
/** Refresh the access token this long before it expires. */
const EXPIRY_MARGIN_MS = 60_000

/** How long to wait after a cloud reply before re-reading usage, so bursts make one request. */
const REFRESH_DEBOUNCE_MS = 2000
/**
 * A profile read this recently is reused instead of asking the server again. Usage stays
 * current anyway: every cloud reply schedules a forced refresh.
 */
export const PROFILE_FRESH_MS = 5 * 60_000
const MAX_AVATAR_BYTES = 512 * 1024

class AuthService extends EventEmitter<{ changed: [UserProfile] }> {
  private refreshTimer: ReturnType<typeof setTimeout> | undefined
  private inflight: Promise<UserProfile> | undefined
  // undefined = not read from disk yet.
  private avatarCache: CachedAvatar | null | undefined
  /** Photo URLs already tried this session, so a broken one isn't fetched on every refresh. */
  private avatarTried = new Set<string>()
  /** The state sent with the sign-in the user started (llama-run://auth must bring it back). */
  private pending: { state: string; verifier: string; at: number } | null = null
  /** Goes up with every sign-in started here, so the answer to an earlier one is dropped. */
  private attempt = 0
  /** Tokens kept in memory only, when the OS can't encrypt them (they're never written in plain text). */
  private session: { token: string; refreshToken?: string; expiresAt?: number } | null = null
  private refreshing: Promise<boolean> | undefined
  /** Goes up at every sign-in and sign-out, so answers to requests made before it are dropped. */
  private epoch = 0

  private get path(): string {
    return userDataPath('auth.json')
  }

  private get avatarPath(): string {
    return userDataPath('cache', 'avatar.json')
  }

  private cachedAvatar(url: string): string | undefined {
    if (this.avatarCache === undefined) {
      const stored = readJson<Partial<CachedAvatar>>(this.avatarPath, {})
      this.avatarCache = stored.url && stored.dataUrl ? { url: stored.url, dataUrl: stored.dataUrl } : null
    }
    return url && this.avatarCache?.url === url ? this.avatarCache.dataUrl : undefined
  }

  /** Downloads the profile photo once; returns true when a new copy was saved. */
  private async cacheAvatar(url: string): Promise<boolean> {
    if (!url || this.cachedAvatar(url) || this.avatarTried.has(url)) return false
    this.avatarTried.add(url)
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000) })
      const type = res.headers.get('content-type')?.split(';')[0].trim() ?? ''
      if (!res.ok || !type.startsWith('image/')) return false
      const bytes = Buffer.from(await res.arrayBuffer())
      if (bytes.length > MAX_AVATAR_BYTES || this.read().photoURL !== url) return false
      this.avatarCache = { url, dataUrl: `data:${type};base64,${bytes.toString('base64')}` }
      writeJson(this.avatarPath, this.avatarCache)
      return true
    } catch {
      return false
    }
  }

  private read(): StoredAuth {
    return { ...EMPTY, ...readJson<Partial<StoredAuth>>(this.path, {}) }
  }

  private decrypt(value: string | undefined): string {
    if (!value) return ''
    try {
      return safeStorage.decryptString(Buffer.from(value, 'base64'))
    } catch {
      return ''
    }
  }

  /** The access token as stored ('' when signed out). Plain-text tokens from older versions are no longer read. */
  get token(): string {
    if (this.session) return this.session.token
    const s = this.read()
    return s.token && s.encrypted ? this.decrypt(s.token) : ''
  }

  private get refreshToken(): string {
    if (this.session) return this.session.refreshToken ?? ''
    const s = this.read()
    return s.encrypted ? this.decrypt(s.refreshToken) : ''
  }

  private get expiresAt(): number | undefined {
    return this.session ? this.session.expiresAt : this.read().expiresAt
  }

  /** Which sign-in is current: changes at every sign-in and sign-out, not at a refresh. */
  get signInId(): number {
    return this.epoch
  }

  /** The access token to send, refreshed first when it is about to expire. */
  async validToken(): Promise<string> {
    const at = this.expiresAt
    if (at && Date.now() > at - EXPIRY_MARGIN_MS && this.refreshToken) await this.refresh()
    return this.token
  }

  /**
   * A new access token from the refresh token (concurrent calls share one request).
   * False when there is none or the server refused it; a refusal signs out.
   */
  refresh(): Promise<boolean> {
    this.refreshing ??= (async () => {
      const refreshToken = this.refreshToken
      const epoch = this.epoch
      if (!refreshToken) return false
      try {
        const res = await request('/api/v1/auth/refresh', { body: { refreshToken }, auth: 'none', timeoutMs: 15_000 })
        // Signed out, or someone else signed in, while it was out: its answer belongs to nobody now.
        const current = (): boolean => this.epoch === epoch && this.refreshToken === refreshToken
        if (res.status === 401) {
          if (current()) this.signOutQuietly()
          return false
        }
        if (!res.ok) return false
        const tokens = (await res.json()) as DesktopTokens
        if (!current()) return false
        // A server that renews only the access token leaves the refresh token as it was.
        this.storeTokens({ ...tokens, refreshToken: tokens.refreshToken || refreshToken })
        return true
      } catch {
        return false // offline: try again next time
      }
    })().finally(() => (this.refreshing = undefined))
    return this.refreshing
  }

  /** Saves tokens encrypted, or keeps them in memory when the OS can't encrypt (never plain text on disk). */
  private storeTokens(t: DesktopTokens): void {
    const expiresAt = t.expiresIn ? Date.now() + t.expiresIn * 1000 : undefined
    const { token: _t, refreshToken: _r, expiresAt: _e, ...rest } = this.read()
    if (!safeStorage.isEncryptionAvailable()) {
      this.session = { token: t.token, refreshToken: t.refreshToken, expiresAt }
      writeJson(this.path, { ...rest, token: '', encrypted: false } satisfies StoredAuth)
      return
    }
    this.session = null
    writeJson(this.path, {
      ...rest,
      token: safeStorage.encryptString(t.token).toString('base64'),
      encrypted: true,
      ...(t.refreshToken ? { refreshToken: safeStorage.encryptString(t.refreshToken).toString('base64') } : {}),
      ...(expiresAt ? { expiresAt } : {})
    } satisfies StoredAuth)
  }

  /**
   * Who is signed in (their email), once the account has been read for the tokens in use; null
   * when signed out or while a new sign-in's account is still being read. Sync binds to this.
   */
  accountId(): string | null {
    const email = this.read().email
    return this.token && email ? email : null
  }

  profile(): UserProfile {
    const s = this.read()
    const signedIn = Boolean(this.token)
    return {
      signedIn,
      name: s.name,
      email: s.email,
      photoURL: this.cachedAvatar(s.photoURL) ?? s.photoURL,
      ...(signedIn && s.plan ? { plan: s.plan } : {}),
      ...(signedIn && s.usage ? { usage: s.usage } : {})
    }
  }

  /** Opens the sign-in page with a fresh state; the deep link that comes back must carry it. */
  openLogin(): void {
    const state = randomBytes(24).toString('base64url')
    // PKCE: the code that comes back is only good with this verifier, which never leaves the app,
    // so another program that catches the llama-run:// link can't trade it for tokens.
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    this.pending = { state, verifier, at: Date.now() }
    this.attempt++
    void shell.openExternal(serverUrl(`/login?state=${state}&code_challenge=${challenge}&code_challenge_method=S256`))
  }

  /** Pricing page; it sends the browser back with `llama-run://billing?status=…` after checkout. */
  openUpgrade(): void {
    void shell.openExternal(serverUrl('/pricing?from=app'))
  }

  /** Account page, where a subscription is managed or cancelled. */
  openAccount(): void {
    void shell.openExternal(serverUrl('/profile'))
  }

  /**
   * Handles the sign-in deep link `llama-run://auth?code=…&state=…`: accepted only while a sign-in the
   * user started here is pending, only with that sign-in's state, and the code is good only with its
   * PKCE verifier, so a link from anywhere else can't sign the app into someone else's account. A bare
   * `?token=…` link (older servers, with no state or verifier) is never accepted. The tokens are kept
   * only if nobody signed out, and no newer sign-in started, while the code was being traded.
   */
  async handleProtocolUrl(rawUrl: string): Promise<boolean> {
    if (!rawUrl.startsWith(`${PROTOCOL}://`)) return false
    let params: URLSearchParams
    try {
      params = new URL(rawUrl).searchParams
    } catch {
      return false
    }
    const code = params.get('code')
    if (!code && !params.get('token')) return false
    const pending = this.pending
    if (!pending || Date.now() - pending.at > SIGN_IN_WINDOW_MS) return true // not a sign-in started here: ignore it
    if (!code || params.get('state') !== pending.state) return true
    this.pending = null
    const epoch = this.epoch
    const attempt = this.attempt
    const tokens = await requestJson<DesktopTokens>('/api/v1/auth/exchange', { body: { code, state: pending.state, codeVerifier: pending.verifier }, auth: 'none', timeoutMs: 15_000 })
    if (this.epoch !== epoch || this.attempt !== attempt) return true
    await this.setTokens(tokens)
    return true
  }

  async setTokens(tokens: DesktopTokens): Promise<void> {
    this.epoch++
    // Until the account is read for these tokens, nobody is shown or synced as signed in: the stored
    // name and email may be the previous account's.
    const { name: _n, email: _e, photoURL: _p, uid: _u, plan: _pl, usage: _us, fetchedAt: _f, ...rest } = this.read()
    writeJson(this.path, { ...EMPTY, ...rest, name: EMPTY.name, email: '', photoURL: '' } satisfies StoredAuth)
    this.storeTokens(tokens)
    // A refresh already in flight was for the previous token; read the account again for this one.
    await this.inflight
    const profile = await this.refreshProfile()
    if (profile.signedIn) analytics.track('signed_in', { plan: profile.plan?.tier ?? 'free' })
  }

  /**
   * Re-reads the account (plan and usage) from the server. Concurrent calls share one request.
   * With `maxAgeMs`, a profile read that recently is returned without asking the server.
   */
  refreshProfile({ maxAgeMs = 0 }: { maxAgeMs?: number } = {}): Promise<UserProfile> {
    const s = this.read()
    const age = Date.now() - (s.fetchedAt ?? 0)
    if (!this.inflight && maxAgeMs > 0 && this.token && age >= 0 && age < maxAgeMs) {
      // Fresh enough; still pick up a photo saved before the avatar cache existed.
      void this.cacheAvatar(s.photoURL).then((saved) => saved && this.emit('changed', this.profile()))
      return Promise.resolve(this.profile())
    }
    this.inflight ??= this.fetchProfile().finally(() => (this.inflight = undefined))
    return this.inflight
  }

  /** Refresh soon, coalescing repeated calls (e.g. after every cloud reply). */
  scheduleRefresh(delayMs = REFRESH_DEBOUNCE_MS): void {
    clearTimeout(this.refreshTimer)
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined
      void this.refreshProfile()
    }, delayMs)
  }

  private async fetchProfile(): Promise<UserProfile> {
    const epoch = this.epoch
    const token = await this.validToken()
    if (token && this.epoch === epoch) {
      try {
        // With usage data off, the server is told not to put this account in analytics either.
        const analyticsOff = settings.get('telemetryEnabled') === false
        const res = await request('/api/v1/me', { auth: 'required', token, timeoutMs: 15_000, ...(analyticsOff ? { headers: { 'X-LlamaRun-Analytics': 'off' } } : {}) })
        // A sign-in or sign-out while the request was out wins over its answer.
        if (res.status === 401) {
          // The token expired or was revoked (and couldn't be refreshed): sign out so the UI asks to sign in again.
          if (this.epoch === epoch && (this.token === token || !this.token)) this.signOutQuietly()
        } else if (res.ok) {
          const account = parseAccount(await res.json())
          // Only for the session that asked: not after a sign-out, nor onto another account's tokens.
          if (this.token && this.epoch === epoch) {
            const { plan: _plan, usage: _usage, ...rest } = this.read()
            writeJson(this.path, { ...rest, ...account, fetchedAt: Date.now() } satisfies StoredAuth)
            if (account.uid) analytics.identify(account.uid, { email: account.email, plan: account.plan?.tier ?? 'free' })
            await this.cacheAvatar(account.photoURL)
          }
        }
      } catch {
        // Offline: keep the cached profile.
      }
    }
    const profile = this.profile()
    this.emit('changed', profile)
    return profile
  }

  /** Signed out by the server (a refused token): forget the tokens without a sign-out event in analytics. */
  private signOutQuietly(): void {
    this.clear()
    analytics.reset()
  }

  private clear(): void {
    this.epoch++
    this.pending = null
    clearTimeout(this.refreshTimer)
    this.session = null
    writeJson(this.path, EMPTY)
    this.avatarCache = null
    this.avatarTried.clear()
    writeJson(this.avatarPath, {})
  }

  signOut(): void {
    analytics.track('signed_out')
    this.clear()
    analytics.reset()
    this.emit('changed', this.profile())
  }
}

export const auth = new AuthService()

// Every server request gets the account's token through this, refreshed when needed.
setTokenSource({ token: () => auth.validToken(), refresh: () => auth.refresh(), session: () => auth.signInId })
