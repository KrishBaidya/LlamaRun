import { createHash, createPublicKey, verify } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MarketplacePlugin, MarketplaceVersion, PluginInspection } from '@shared/types'
import { readJson, writeJson } from '../jsonFile'
import { userDataPath } from '../paths'
import { errorOf, request, requestJson } from '../server/client'
import { isNewer } from '@shared/semver'
import { discardReview, inspectPlugin } from './install'

/**
 * The plugin marketplace on the LlamaRun server (/api/v1/plugins). Installing one
 * downloads its .zip, checks it against the listed SHA-256, then goes through the same
 * review as a .zip from disk: the user sees its permissions before anything installs.
 */

/** Plugins too big to be real plugins aren't downloaded. */
const MAX_ZIP_BYTES = 50 * 1024 * 1024

export interface MarketplaceResults {
  available: boolean
  plugins: { id: string; name: string; description: string; version: string; author: string }[]
  message?: string
}

/** Every plugin in the marketplace (or those matching `query`), latest version only. */
export async function listMarketplace(query = ''): Promise<MarketplacePlugin[]> {
  const q = query.trim() ? `?q=${encodeURIComponent(query.trim())}` : ''
  const body = await requestJson<{ plugins?: MarketplacePlugin[] }>(`/api/v1/plugins${q}`, { auth: 'none', timeoutMs: 15_000 })
  return Array.isArray(body.plugins) ? body.plugins : []
}

/** For plugins (and the model through them): what the marketplace has for a search. */
export async function searchMarketplace(query: string): Promise<MarketplaceResults> {
  try {
    const plugins = await listMarketplace(query)
    return { available: true, plugins: plugins.map((p) => ({ id: p.id, name: p.name, description: p.description, version: p.latest.version, author: p.publisher })) }
  } catch (err) {
    return { available: false, plugins: [], message: `The plugin marketplace couldn't be reached: ${(err as Error).message}` }
  }
}

export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** DER prefix that turns a raw 32-byte Ed25519 public key into SPKI. */
const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex')
const publishersPath = (): string => userDataPath('plugin-publishers.json')

/** The publisher key remembered when the plugin was installed from the marketplace (undefined for any other plugin). */
export function pinnedPublisher(id: string): string | undefined {
  const key = readJson<Record<string, unknown>>(publishersPath(), {})[id]
  return typeof key === 'string' ? key : undefined
}

const floorsPath = (): string => userDataPath('plugin-floors.json')

/**
 * What a publisher signs for each version: the plugin id, the version, the lowest version that may
 * ever be installed after this one (so an old, signed but flawed build can't be served again), and
 * the SHA-256 of the .zip. The server's lib/marketplace.ts builds the same text.
 */
export function signedStatement(id: string, version: string, minVersion: string | undefined, zipSha256: string): string {
  return `llamarun-plugin-v1\nid=${id}\nversion=${version}\nmin=${minVersion ?? ''}\nsha256=${zipSha256}`
}

export interface PublisherCheck {
  id: string
  version: string
  minVersion?: string
  listedKey?: string
  signature?: string
  sha256: string
  /** Updates Llama Run installs by itself need a signature; a first install the user reviews doesn't. */
  required?: boolean
}

/**
 * Checks the publisher's signature on a download. The key is remembered the first time a plugin
 * installs; after that every version must be signed with it, so a marketplace that was tampered
 * with can't swap in a different publisher's build (or drop the signature). Signed versions also
 * raise the plugin's floor: nothing below a signed minimum version installs again. Returns whether
 * the download was signed.
 */
export function verifyPublisher(c: PublisherCheck, persist = true): { signed: boolean; commit: () => void; recheck: () => void } {
  const pinned = readJson<Record<string, string>>(publishersPath(), {})
  const floors = readJson<Record<string, string>>(floorsPath(), {})
  const known = pinned[c.id]
  if (known && c.listedKey && c.listedKey !== known) throw new Error(`${c.id}'s publisher key changed since it was installed, so this download wasn't installed.`)
  if (floors[c.id] && isNewer(floors[c.id], c.version))
    throw new Error(`${c.id} ${c.version} is older than ${floors[c.id]}, the lowest version its publisher still allows, so it wasn't installed.`)
  const key = known ?? c.listedKey
  // Read again when the download is about to replace the installed version: another version may have
  // installed since (pinning a key, or raising the floor) while this one's review was open.
  const recheck = (): void => {
    const pinNow = readJson<Record<string, string>>(publishersPath(), {})[c.id]
    if (pinNow && pinNow !== key) throw new Error(`${c.id}'s publisher key changed since this version was reviewed, so it wasn't installed.`)
    const floorNow = readJson<Record<string, string>>(floorsPath(), {})[c.id]
    if (floorNow && isNewer(floorNow, c.version))
      throw new Error(`${c.id} ${c.version} is older than ${floorNow}, the lowest version its publisher allows since it was reviewed, so it wasn't installed.`)
  }
  if (!key) {
    if (c.required) throw new Error(`${c.id} ${c.version} isn't signed by its publisher, so it can't update by itself.`)
    return { signed: false, commit: () => undefined, recheck }
  }
  if (!c.signature) throw new Error(`${c.id} ${c.version} isn't signed by its publisher, so it wasn't installed.`)
  const raw = Buffer.from(key, 'base64')
  if (raw.length !== 32) throw new Error(`${c.id}'s publisher key isn't an Ed25519 key.`)
  const publicKey = createPublicKey({ key: Buffer.concat([ED25519_SPKI, raw]), format: 'der', type: 'spki' })
  const statement = Buffer.from(signedStatement(c.id, c.version, c.minVersion, c.sha256), 'utf8')
  if (!verify(null, statement, publicKey, Buffer.from(c.signature, 'base64')))
    throw new Error(`The signature on ${c.id} ${c.version} doesn't match its publisher's key, so it wasn't installed.`)
  // The key and the floor are remembered once the version is installed (not when it's merely looked at),
  // read again at that moment so two downloads don't overwrite each other's entries.
  const commit = (): void => {
    const pinsNow = readJson<Record<string, string>>(publishersPath(), {})
    if (!pinsNow[c.id]) writeJson(publishersPath(), { ...pinsNow, [c.id]: key })
    const floorsNow = readJson<Record<string, string>>(floorsPath(), {})
    if (c.minVersion && (!floorsNow[c.id] || isNewer(c.minVersion, floorsNow[c.id]))) writeJson(floorsPath(), { ...floorsNow, [c.id]: c.minVersion })
  }
  if (persist) commit()
  return { signed: true, commit, recheck }
}

/** Reads a response body, giving up as soon as it passes `limit` bytes (a missing or wrong Content-Length can't make it buffer more). */
async function readLimited(res: Response, limit: number, what: string): Promise<Uint8Array> {
  const reader = res.body?.getReader()
  if (!reader) return new Uint8Array(await res.arrayBuffer())
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      await reader.cancel().catch(() => undefined)
      throw new Error(`${what} is too large to install.`)
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.byteLength
  }
  return out
}

/**
 * Downloads a version (the latest by default) and checks it, then reads it for the permission
 * review. The checked bytes are what installs (install.ts keeps them in memory), not whatever is
 * in the temp file by then. The .zip is named after the plugin, so it installs under its own id.
 * `requireSigned`: updates Llama Run installs by itself.
 */
export async function downloadPlugin(id: string, version = 'latest', requireSigned = false): Promise<PluginInspection> {
  if (!/^[a-z0-9][a-z0-9_-]{1,63}$/.test(id)) throw new Error(`"${id}" isn't a plugin id`)
  const listing = await requestJson<{ versions?: MarketplaceVersion[]; publisherKey?: string }>(`/api/v1/plugins/${id}`, { auth: 'none', timeoutMs: 15_000 })
  const wanted = version === 'latest' ? listing.versions?.[0] : listing.versions?.find((v) => v.version === version)
  if (!wanted) throw new Error(`The marketplace has no version ${version} of ${id}.`)
  const res = await request(`/api/v1/plugins/${id}/${wanted.version}/download`, { auth: 'none', timeoutMs: 120_000 })
  if (!res.ok) throw await errorOf(res)
  const declared = Number(res.headers.get('content-length') ?? 0)
  if (declared > MAX_ZIP_BYTES) throw new Error(`${id} is too large to install (${Math.round(declared / 1024 / 1024)} MB).`)
  const bytes = await readLimited(res, MAX_ZIP_BYTES, id)
  // Whatever the download host served, only the exact bytes the marketplace listed are installed.
  if (sha256(bytes) !== wanted.sha256) throw new Error(`The download of ${id} ${wanted.version} doesn't match the marketplace's checksum, so it wasn't installed.`)
  const { signed, commit, recheck } = verifyPublisher(
    { id, version: wanted.version, minVersion: wanted.minVersion, listedKey: listing.publisherKey, signature: wanted.signature, sha256: wanted.sha256, required: requireSigned },
    false
  )
  const temp = mkdtempSync(join(tmpdir(), 'llamarun-plugin-'))
  const file = join(temp, `${id}.zip`)
  writeFileSync(file, bytes)
  try {
    // The temp folder goes once the plugin installs or the review is dismissed (install.ts discardReview).
    return await inspectPlugin(file, 'zip', { bytes, signed, onInstalled: commit, recheck, temp })
  } catch (err) {
    discardReview(file, 'zip')
    rmSync(temp, { recursive: true, force: true })
    throw err
  }
}

export { isNewer }
