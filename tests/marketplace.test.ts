import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

// The review step reads the .zip with the bundled Python; here it just reports what it was given.
vi.mock('../src/main/plugins/install', () => ({
  inspectPlugin: vi.fn(async (source: string, kind: string) => ({ source, kind, id: basename(source).replace(/\.zip$/, '') }))
}))

const { downloadPlugin, searchMarketplace, sha256 } = await import('../src/main/plugins/marketplace')
const { isNewer } = await import('../src/shared/semver')

const ZIP = new TextEncoder().encode('PK fake plugin archive')
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

/** A marketplace with one plugin, whose download serves `served`. */
function marketplace(served: Uint8Array, listed = sha256(ZIP)) {
  return vi.fn(async (url: string) => {
    if (url.endsWith('/api/v1/plugins/screen_capture')) return json({ id: 'screen_capture', versions: [{ version: '1.5.0', url: 'https://x/screen.zip', sha256: listed, permissions: [], contributes: {} }] })
    if (url.endsWith('/api/v1/plugins/screen_capture/1.5.0/download')) return new Response(Buffer.from(served))
    if (url.includes('/api/v1/plugins?q=')) return json({ plugins: [{ id: 'screen_capture', name: 'Screen Capture', description: 'Screenshots', publisher: 'LlamaRun', latest: { version: '1.5.0' } }] })
    return json({ code: 'NOT_FOUND' }, 404)
  })
}

afterEach(() => vi.unstubAllGlobals())

describe('plugin marketplace', () => {
  it('downloads the latest version, checks its SHA-256, and hands it to the permission review under its own id', async () => {
    vi.stubGlobal('fetch', marketplace(ZIP))
    const inspection = await downloadPlugin('screen_capture')
    expect(inspection).toMatchObject({ kind: 'zip', id: 'screen_capture' })
    expect(readFileSync(inspection.source)).toEqual(Buffer.from(ZIP))
  })

  it('refuses a download whose bytes don’t match the listed checksum, so a swapped file never installs', async () => {
    vi.stubGlobal('fetch', marketplace(new TextEncoder().encode('something else')))
    await expect(downloadPlugin('screen_capture')).rejects.toThrow(/doesn't match the marketplace's checksum/)
  })

  it('rejects ids that aren’t plugin ids before asking the server', async () => {
    const fetchMock = marketplace(ZIP)
    vi.stubGlobal('fetch', fetchMock)
    await expect(downloadPlugin('../../evil')).rejects.toThrow(/isn't a plugin id/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('answers plugins’ marketplace searches, and says so when it can’t be reached', async () => {
    vi.stubGlobal('fetch', marketplace(ZIP))
    expect(await searchMarketplace('screen')).toEqual({
      available: true,
      plugins: [{ id: 'screen_capture', name: 'Screen Capture', description: 'Screenshots', version: '1.5.0', author: 'LlamaRun' }]
    })
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('offline'))))
    expect(await searchMarketplace('screen')).toMatchObject({ available: false, plugins: [] })
  })

  it('compares versions for the Update badge', () => {
    expect(isNewer('1.10.0', '1.9.9')).toBe(true)
    expect(isNewer('1.5.0', '1.5.0-beta.1')).toBe(true)
    expect(isNewer('1.5.0', '1.5.0')).toBe(false)
    expect(isNewer('1.4.9', '1.5.0')).toBe(false)
    expect(isNewer('1.0.0-beta.10', '1.0.0-beta.2')).toBe(true)
    expect(isNewer('1.0.0-beta', '1.0.0-alpha.9')).toBe(true)
    expect(isNewer('1.0.0-alpha.1', '1.0.0-alpha')).toBe(true)
    // Build metadata isn't a pre-release and doesn't order anything.
    expect(isNewer('1.0.0', '1.0.0+build.5')).toBe(false)
    expect(isNewer('1.0.0+build.5', '1.0.0-rc.1')).toBe(true)
  })
})
