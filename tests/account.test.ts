import { createHash } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { userData } from './helpers'


const { auth, parseAccount } = await import('../src/main/auth')
const { generateCloud, cloudUsage } = await import('../src/main/llm/cloud')
const { BASE_SERVER_URL } = await import('../src/shared/constants')

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const ME = {
  profile: { displayName: 'Ada', email: 'ada@example.com', photoURL: 'https://x/p.png' },
  plan: { tier: 'free', status: 'none', currentPeriodEnd: null },
  usage: { used: 180, limit: 200, periodEnd: '2026-11-01T00:00:00.000Z' }
}

afterAll(() => rmSync(userData, { recursive: true, force: true }))

describe('parseAccount', () => {
  it('maps a /api/v1/me body', () => {
    expect(parseAccount(ME)).toEqual({
      name: 'Ada',
      email: 'ada@example.com',
      photoURL: 'https://x/p.png',
      plan: { tier: 'free', status: 'none', currentPeriodEnd: null },
      usage: { used: 180, limit: 200, periodEnd: '2026-11-01T00:00:00.000Z' }
    })
  })

  it('maps a legacy profile body and tolerates junk', () => {
    expect(parseAccount({ profile: { email: 'a@b.c' } })).toEqual({
      name: 'User',
      email: 'a@b.c',
      photoURL: '',
      plan: undefined,
      usage: undefined
    })
    const odd = parseAccount({ plan: { tier: 'pro', status: 'weird', currentPeriodEnd: 5 }, usage: { used: '1' } })
    expect(odd.plan).toEqual({ tier: 'pro', status: 'none', currentPeriodEnd: null })
    expect(odd.usage).toBeUndefined()
    expect(parseAccount(null).name).toBe('User')
  })
})

describe('auth.refreshProfile', () => {
  beforeEach(async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(200, ME)))
    await auth.setTokens({ token: 'tok' })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    auth.signOut()
  })

  it('reads plan and usage from /api/v1/me with the bearer token', async () => {
    const fetchMock = vi.fn(async () => json(200, ME))
    vi.stubGlobal('fetch', fetchMock)
    const profile = await auth.refreshProfile()
    expect(fetchMock).toHaveBeenCalledWith(`${BASE_SERVER_URL}/api/v1/me`, expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer tok' }) }))
    expect(profile).toMatchObject({ signedIn: true, name: 'Ada', plan: { tier: 'free' }, usage: { used: 180, limit: 200 } })
  })

  it('keeps tokens in memory, never in plain text on disk, when the OS can’t encrypt them', () => {
    const stored = JSON.parse(readFileSync(join(userData, 'auth.json'), 'utf8'))
    expect(stored.token).toBe('')
    expect(auth.token).toBe('tok')
  })

  it('signs out on 401', async () => {
    const changed = vi.fn()
    auth.on('changed', changed)
    vi.stubGlobal('fetch', vi.fn(async () => json(401, { error: 'expired' })))
    const profile = await auth.refreshProfile()
    auth.off('changed', changed)
    expect(profile.signedIn).toBe(false)
    expect(profile.plan).toBeUndefined()
    expect(auth.token).toBe('')
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ signedIn: false }))
  })

  it('reuses a recently read profile unless forced', async () => {
    const fetchMock = vi.fn(async (_url: string) => json(200, ME))
    vi.stubGlobal('fetch', fetchMock)
    const meCalls = (): number => fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/api/v1/me')).length
    expect(await auth.refreshProfile({ maxAgeMs: 60_000 })).toMatchObject({ signedIn: true, usage: { used: 180 } })
    expect(meCalls()).toBe(0)
    await auth.refreshProfile()
    expect(meCalls()).toBe(1)
  })

  it('keeps the profile photo on disk', async () => {
    auth.signOut()
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const fetchMock = vi.fn(async (url: string) =>
      url === 'https://x/p.png' ? new Response(png, { headers: { 'Content-Type': 'image/png' } }) : json(200, ME)
    )
    vi.stubGlobal('fetch', fetchMock)
    await auth.setTokens({ token: 'tok' })
    expect(auth.profile().photoURL).toBe('data:image/png;base64,iVBORw==')
    await auth.refreshProfile()
    expect(fetchMock.mock.calls.filter((c) => c[0] === 'https://x/p.png')).toHaveLength(1)
  })

  it('keeps the cached profile when offline', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('offline'))))
    const profile = await auth.refreshProfile()
    expect(profile).toMatchObject({ signedIn: true, name: 'Ada', usage: { used: 180 } })
  })

  it('opens the pricing and account pages', async () => {
    const { shell } = await import('electron')
    auth.openUpgrade()
    auth.openAccount()
    expect(shell.openExternal).toHaveBeenCalledWith(`${BASE_SERVER_URL}/pricing?from=app`)
    expect(shell.openExternal).toHaveBeenCalledWith(`${BASE_SERVER_URL}/profile`)
  })
})

describe('cloud generate errors', () => {
  afterEach(() => vi.unstubAllGlobals())

  const run = (): Promise<string> => generateCloud('hi', { model: 'gemini-2.5-pro', token: 't' } as never)

  it('maps 402 PLAN_REQUIRED with the server message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(402, { error: 'Gemini 2.5 Pro requires LlamaRun Pro', code: 'PLAN_REQUIRED' })))
    const usage = vi.fn()
    cloudUsage.on('changed', usage)
    await expect(run()).rejects.toMatchObject({ code: 'PLAN_REQUIRED', message: 'Gemini 2.5 Pro requires LlamaRun Pro' })
    cloudUsage.off('changed', usage)
    expect(usage).toHaveBeenCalled()
  })

  it('maps 429 QUOTA_EXCEEDED with the server message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(429, { error: 'Monthly limit reached', code: 'QUOTA_EXCEEDED' })))
    await expect(run()).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED', message: 'Monthly limit reached' })
  })

  it('treats any 429 as the quota being used up', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Too Many Requests', { status: 429 })))
    await expect(run()).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' })
  })

  it('reports a 404 from the server as it is, without retrying elsewhere', async () => {
    const fetchMock = vi.fn(async () => json(404, { error: 'Unknown model' }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(run()).rejects.toMatchObject({ code: 'UNKNOWN', message: 'LlamaRun server returned HTTP 404: Unknown model' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('keeps other errors generic', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(400, { error: 'bad model' })))
    await expect(run()).rejects.toMatchObject({ code: 'UNKNOWN', message: 'LlamaRun server returned HTTP 400: bad model' })
    vi.stubGlobal('fetch', vi.fn(async () => json(401, {})))
    await expect(run()).rejects.toMatchObject({ code: 'NOT_AUTHENTICATED' })
  })
})

describe('desktop sign-in', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    auth.signOut()
  })

  /** The state the app put in the sign-in page's address. */
  let challenge = ''
  async function startSignIn(): Promise<string> {
    const { shell } = await import('electron')
    vi.mocked(shell.openExternal).mockClear()
    auth.openLogin()
    const url = new URL(String(vi.mocked(shell.openExternal).mock.calls[0][0]))
    expect(url.pathname).toBe('/login')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    challenge = url.searchParams.get('code_challenge')!
    return url.searchParams.get('state')!
  }

  it('takes the deep link only with the state it sent, then trades the code for tokens', async () => {
    const state = await startSignIn()
    expect(state).toMatch(/^[A-Za-z0-9_-]{32}$/)
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/api/v1/auth/exchange')) {
        const body = JSON.parse(String(init.body))
        expect(body).toMatchObject({ code: 'c1', state })
        // PKCE: the verifier sent at the exchange is the one the challenge in the page's address was made from.
        expect(createHash('sha256').update(body.codeVerifier).digest('base64url')).toBe(challenge)
        return json(200, { token: 'access-1', refreshToken: 'refresh-1', expiresIn: 3600 })
      }
      return json(200, ME)
    })
    vi.stubGlobal('fetch', fetchMock)

    await auth.handleProtocolUrl('llama-run://auth?code=c1&state=not-the-one-it-sent')
    expect(auth.token).toBe('')
    expect(fetchMock).not.toHaveBeenCalled()

    await auth.handleProtocolUrl(`llama-run://auth?code=c1&state=${state}`)
    expect(auth.token).toBe('access-1')
    expect(auth.profile()).toMatchObject({ signedIn: true, name: 'Ada' })
  })

  it('ignores a sign-in link when no sign-in was started here, so another app’s link can’t sign it in', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(200, ME)))
    await auth.handleProtocolUrl('llama-run://auth?token=someone-elses-token')
    expect(auth.token).toBe('')
  })

  it('never takes a bare token link, even while a sign-in started here is pending', async () => {
    await startSignIn()
    vi.stubGlobal('fetch', vi.fn(async () => json(200, ME)))
    await auth.handleProtocolUrl('llama-run://auth?token=legacy-token')
    expect(auth.token).toBe('')
  })

  it('drops tokens whose code was still being traded when the user signed out or started another sign-in', async () => {
    for (const interrupt of [() => auth.signOut(), () => auth.openLogin()]) {
      const state = await startSignIn()
      let answer!: () => void
      const traded = new Promise<void>((resolve) => (answer = resolve))
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (url.endsWith('/api/v1/auth/exchange')) {
            await traded
            return json(200, { token: 'late', refreshToken: 'late-r', expiresIn: 3600 })
          }
          return json(200, ME)
        })
      )
      const done = auth.handleProtocolUrl(`llama-run://auth?code=c1&state=${state}`)
      await Promise.resolve()
      interrupt()
      answer()
      await done
      expect(auth.token).toBe('')
    }
  })

  it('shows nobody as signed in for sync until the new account has been read', async () => {
    let read!: () => void
    const gate = new Promise<void>((resolve) => (read = resolve))
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        await gate
        return json(200, ME)
      })
    )
    const signing = auth.setTokens({ token: 'access-2', refreshToken: 'r', expiresIn: 3600 })
    expect(auth.accountId()).toBeNull()
    read()
    await signing
    expect(auth.accountId()).toBe(ME.profile.email)
  })

  it('refreshes the access token once after a 401 and retries the request', async () => {
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      const bearer = (init.headers as Record<string, string>)?.Authorization
      if (url.endsWith('/api/v1/auth/refresh')) return json(200, { token: 'new', refreshToken: 'r2', expiresIn: 3600 })
      return bearer === 'Bearer new' ? json(200, ME) : json(401, { code: 'UNAUTHORIZED' })
    })
    vi.stubGlobal('fetch', fetchMock)
    await auth.setTokens({ token: 'old', refreshToken: 'r1', expiresIn: 3600 })
    expect(auth.token).toBe('new')
    expect(auth.profile()).toMatchObject({ signedIn: true, name: 'Ada' })
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/api/v1/auth/refresh'))).toHaveLength(1)
  })

  it('refreshes ahead of time when the access token is about to expire', async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url.endsWith('/api/v1/auth/refresh') ? json(200, { token: 'fresh', refreshToken: 'r2', expiresIn: 3600 }) : json(200, ME)
    )
    vi.stubGlobal('fetch', fetchMock)
    await auth.setTokens({ token: 'stale', refreshToken: 'r1', expiresIn: 30 })
    expect(await auth.validToken()).toBe('fresh')
  })

  it('drops a refresh that finishes after sign-out, and keeps the refresh token when only the access token is renewed', async () => {
    let answer: (r: Response) => void = () => undefined
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => (url.endsWith('/api/v1/auth/refresh') ? new Promise<Response>((r) => (answer = r)) : json(200, ME)))
    )
    await auth.setTokens({ token: 'old', refreshToken: 'r1', expiresIn: 3600 })
    const pending = auth.refresh()
    await new Promise((r) => setTimeout(r, 0))
    auth.signOut()
    answer(json(200, { token: 'resurrected', refreshToken: 'r2', expiresIn: 3600 }))
    expect(await pending).toBe(false)
    expect(auth.token).toBe('')

    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.endsWith('/api/v1/auth/refresh') ? json(200, { token: 'new', expiresIn: 3600 }) : json(200, ME))))
    await auth.setTokens({ token: 'a', refreshToken: 'keep-me', expiresIn: 3600 })
    expect(await auth.refresh()).toBe(true)
    expect(auth.token).toBe('new')
    expect(await auth.refresh()).toBe(true) // still has a refresh token to send
  })

  it('signs out when the server refuses the refresh token', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(401, { code: 'UNAUTHORIZED' })))
    await auth.setTokens({ token: 'old', refreshToken: 'revoked', expiresIn: 3600 })
    expect(auth.token).toBe('')
    expect(auth.profile().signedIn).toBe(false)
  })
})
