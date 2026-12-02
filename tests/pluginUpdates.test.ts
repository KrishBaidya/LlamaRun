import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MarketplacePlugin, PluginInfo } from '../src/shared/types'

const state = vi.hoisted(() => ({
  plugins: [] as Partial<PluginInfo>[],
  market: [] as Partial<MarketplacePlugin>[],
  loads: 'running' as string,
  installed: [] as string[],
  rolledBack: [] as string[]
}))
vi.mock('../src/main/plugins/host', () => ({
  pluginHost: {
    get list() {
      return state.plugins
    },
    swap: vi.fn(async (id: string, replace: () => Promise<void>) => {
      await replace()
      return { ...state.plugins.find((p) => p.id === id), state: state.loads, error: state.loads === 'error' ? 'boom' : undefined }
    }),
    log: vi.fn()
  }
}))
vi.mock('../src/main/plugins/marketplace', () => ({
  listMarketplace: vi.fn(async () => state.market),
  downloadPlugin: vi.fn(async (id: string, version: string) => {
    const listed = state.market.find((m) => m.id === id)!
    return { id, version, source: `${id}-${version}.zip`, kind: 'zip', permissions: listed.latest!.permissions.map((p) => ({ id: p })) }
  })
}))
vi.mock('../src/main/plugins/install', () => ({ installPlugin: vi.fn(async (source: string) => void state.installed.push(source)), discardReview: vi.fn() }))
vi.mock('../src/main/plugins/evolve', () => ({ rollbackPlugin: vi.fn(async (id: string, version: string) => void state.rolledBack.push(`${id}@${version}`)) }))
vi.mock('../src/main/plugins/manifest', () => ({ readManifest: vi.fn(() => ({ version: '1.0.0', module: 'm', tunables: {} })) }))
const carried = vi.hoisted(() => ({ ids: [] as string[] }))
vi.mock('../src/main/plugins/selfRepair', () => ({ carryOver: vi.fn(async (id: string) => void carried.ids.push(id)) }))

const { checkPluginUpdates } = await import('../src/main/plugins/updater')

const plugin = (id: string, extra: Partial<PluginInfo> = {}): Partial<PluginInfo> => ({ id, name: id, version: '1.0.0', linked: false, granted: ['llm'], state: 'running', ...extra })
const listing = (id: string, version: string, extra: Partial<MarketplacePlugin> = {}, permissions = ['llm']): Partial<MarketplacePlugin> => ({
  id,
  verified: true,
  publisherKey: 'k'.repeat(43) + '=',
  latest: { version, permissions, url: '', sha256: '', contributes: {} },
  ...extra
})

beforeEach(() => {
  state.loads = 'running'
  state.installed = []
  state.rolledBack = []
  carried.ids = []
})

describe('plugin updates', () => {
  it('update verified, signed plugins on their own (ones Llama Run changed too, carrying its changes over), and leave the rest to the user', async () => {
    state.plugins = [plugin('verified'), plugin('unverified'), plugin('unsigned'), plugin('more_perms'), plugin('improved', { evolved: true }), plugin('dev', { linked: true }), plugin('current')]
    state.market = [
      listing('verified', '1.1.0'),
      listing('unverified', '1.1.0', { verified: false }),
      listing('unsigned', '1.1.0', { publisherKey: undefined }),
      listing('more_perms', '1.1.0', {}, ['llm', 'network']),
      listing('improved', '1.1.0'),
      listing('dev', '9.0.0'),
      listing('current', '1.0.0')
    ]
    const result = await checkPluginUpdates(true)
    expect(result.updated.map((u) => u.id)).toEqual(['verified', 'improved'])
    expect(result.available.map((u) => u.id)).toEqual(['unverified', 'unsigned', 'more_perms'])
    expect(state.installed).toEqual(['verified-1.1.0.zip', 'improved-1.1.0.zip'])
    expect(carried.ids).toEqual(['verified', 'improved'])
  })

  it('only report updates when automatic updates are off', async () => {
    state.plugins = [plugin('verified')]
    state.market = [listing('verified', '1.1.0')]
    const result = await checkPluginUpdates(false)
    expect(result).toMatchObject({ updated: [], available: [{ id: 'verified', version: '1.1.0' }] })
    expect(state.installed).toEqual([])
  })

  it('roll back an update that doesn’t load', async () => {
    state.plugins = [plugin('fragile')]
    state.market = [listing('fragile', '2.0.0')]
    state.loads = 'error'
    const result = await checkPluginUpdates(true)
    expect(result.failed).toMatchObject([{ id: 'fragile', error: expect.stringMatching(/didn't load \(boom\), so 1\.0\.0 was put back/) }])
    expect(state.rolledBack).toEqual(['fragile@1.0.0'])
  })
})
