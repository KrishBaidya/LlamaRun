// Privacy audit 2026-12-17, finding 4: "Share usage data" off didn't turn it all off. The app's
// identify() does nothing while the switch is off, but the account read (/api/v1/me) made the server
// put the account on its PostHog person anyway. With the switch off, the app now tells the server so
// (X-LlamaRun-Analytics: off), and the server leaves analytics alone.
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { userData } from './helpers'

const { Analytics } = await import('../src/main/analytics')
const { auth } = await import('../src/main/auth')
const { settings } = await import('../src/main/settings')

afterAll(() => rmSync(userData, { recursive: true, force: true }))

const fakeClient = () => ({ capture: vi.fn(), alias: vi.fn(), identify: vi.fn(), shutdown: vi.fn(async () => undefined) })

describe('usage data turned off, signed in', () => {
  it('identifies nobody', () => {
    rmSync(join(userData, 'analytics.json'), { force: true })
    settings.set({ telemetryEnabled: false })
    const client = fakeClient()
    const analytics = new Analytics(() => client)
    analytics.identify('uid-1', { email: 'someone@example.com', plan: 'free' })
    analytics.track('signed_in')
    expect(client.identify).not.toHaveBeenCalled()
    expect(client.alias).not.toHaveBeenCalled()
    expect(client.capture).not.toHaveBeenCalled()
  })

  it('tells the server not to put the account in analytics while usage data is off', async () => {
    const seen: Record<string, string>[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      seen.push({ ...(init?.headers as Record<string, string>) })
      return new Response(JSON.stringify({ uid: 'uid-1', profile: { displayName: 'A', email: 'someone@example.com' } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    try {
      await auth.setTokens({ token: 'tok' })
      settings.set({ telemetryEnabled: false })
      await auth.refreshProfile()
      expect(seen.at(-1)?.['X-LlamaRun-Analytics']).toBe('off')
      settings.set({ telemetryEnabled: true })
      await auth.refreshProfile()
      expect(seen.at(-1)?.['X-LlamaRun-Analytics']).toBeUndefined()
    } finally {
      auth.signOut()
      vi.unstubAllGlobals()
    }
  })
})
