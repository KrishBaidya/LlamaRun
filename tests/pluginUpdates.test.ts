import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MarketplacePlugin, PluginInfo } from '../src/shared/types'

const state = vi.hoisted(() => ({
  plugins: [] as Partial<PluginInfo>[],
  market: [] as Partial<MarketplacePlugin>[],
  loads: 'running' as string,
  installed: [] as string[],
  rolledBack: [] as string[],
  /** Publisher keys remembered at install (marketplace plugins only), and store-marked ids. */
  pins: {} as Record<string, string>,
  store: {} as Record<string, string>
}))
const KEY = 'k'.repeat(43) + '='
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
  pinnedPublisher: (id: string) => state.pins[id],
  downloadPlugin: vi.fn(async (id: string, version: string) => {
    const listed = state.market.find((m) => m.id === id)!
    return { id, version, source: `${id}-${version}.zip`, kind: 'zip', permissions: listed.latest!.permissions.map((p) => ({ id: p })) }
  })
}))
vi.mock('../src/main/plugins/storeOrigin', () => ({ storePlugins: () => state.store }))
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
  publisherKey: KEY,
  latest: { version, permissions, url: '', sha256: '', contributes: {} },
  ...extra
})

beforeEach(() => {
  state.loads = 'running'
  state.installed = []
  state.rolledBack = []
  carried.ids = []
  state.store = {}
})
/** Every plugin in the list counts as installed from the marketplace by that publisher. */
const allFromStore = (): void => void (state.pins = Object.fromEntries(state.plugins.map((p) => [p.id!, KEY])))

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
    allFromStore()
    const result = await checkPluginUpdates(true)
    expect(result.updated.map((u) => u.id)).toEqual(['verified', 'improved'])
    expect(result.available.map((u) => u.id)).toEqual(['unverified', 'unsigned', 'more_perms'])
    expect(state.installed).toEqual(['verified-1.1.0.zip', 'improved-1.1.0.zip'])
    expect(carried.ids).toEqual(['verified', 'improved'])
  })

  it('only report updates when automatic updates are off', async () => {
    state.plugins = [plugin('verified')]
    state.market = [listing('verified', '1.1.0')]
    allFromStore()
    const result = await checkPluginUpdates(false)
    expect(result).toMatchObject({ updated: [], available: [{ id: 'verified', version: '1.1.0' }] })
    expect(state.installed).toEqual([])
  })

  it('roll back an update that doesn’t load', async () => {
    state.plugins = [plugin('fragile')]
    state.market = [listing('fragile', '2.0.0')]
    state.loads = 'error'
    allFromStore()
    const result = await checkPluginUpdates(true)
    expect(result.failed).toMatchObject([{ id: 'fragile', error: expect.stringMatching(/didn't load \(boom\), so 1\.0\.0 was put back/) }])
    expect(state.rolledBack).toEqual(['fragile@1.0.0'])
  })

  // A plugin built here (or picked from a file) shared an id with a signed listing: the listing took it over, grants and all.
  it('never replace a plugin that didn’t come from the marketplace, or update one whose publisher changed', async () => {
    state.plugins = [plugin('built_here'), plugin('store_unsigned'), plugin('new_publisher')]
    state.market = [listing('built_here', '2.0.0'), listing('store_unsigned', '2.0.0'), listing('new_publisher', '2.0.0')]
    state.pins = { new_publisher: 'o'.repeat(43) + '=' }
    state.store = { store_unsigned: '1.0.0' }
    const result = await checkPluginUpdates(true)
    expect(result.updated).toEqual([])
    expect(result.available.map((u) => u.id)).toEqual(['store_unsigned', 'new_publisher'])
    expect(state.installed).toEqual([])
  })
})
