import { beforeEach, expect, it, vi } from 'vitest'
import type * as Constants from '../src/shared/constants'
import { settings } from '../src/main/settings'
import { Analytics } from '../src/main/analytics'

// The real client is only made in production builds, so this is one, with a stand-in for the library.
const posthog = vi.hoisted(() => ({ made: 0, sent: [] as string[] }))
vi.mock('@shared/constants', async (original) => ({ ...(await original<typeof Constants>()), ANALYTICS_ENABLED_BUILD: true, ANALYTICS_DEBUG: false, POSTHOG_KEY: 'test' }))
vi.mock('posthog-node', () => ({
  PostHog: class {
    constructor() {
      posthog.made++
    }
    capture = (m: { event: string }): number => posthog.sent.push(m.event)
    shutdown = async (): Promise<number> => posthog.sent.push('shutdown')
  }
}))

beforeEach(() => {
  Object.assign(posthog, { made: 0, sent: [] })
  settings.set({ telemetryEnabled: true })
})

it('loads PostHog after Llama Run has started, then sends what waited, in order', async () => {
  const analytics = new Analytics()
  analytics.track('first')
  analytics.track('second')
  await new Promise((done) => setImmediate(done))
  expect(posthog).toEqual({ made: 0, sent: [] })

  await vi.waitFor(() => expect(posthog.sent).toEqual(['first', 'second']), 5_000)
  expect(posthog.made).toBe(1)
})

it('sends what waited when Llama Run quits before then', async () => {
  const analytics = new Analytics()
  analytics.track('first')
  const started = Date.now()
  await analytics.shutdown()
  expect(posthog.sent).toEqual(['first', 'shutdown'])
  expect(Date.now() - started).toBeLessThan(1_500)
})
