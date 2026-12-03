import { createHash, createPublicKey, verify } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MarketplacePlugin, MarketplaceVersion, PluginInspection } from '@shared/types'
import { readJson, writeJson } from '../jsonFile'
import { userDataPath } from '../paths'
import { errorOf, request, requestJson } from '../server/client'
import { inspectPlugin } from './install'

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

/**
 * Checks the publisher's signature on a download. The key is remembered the first time a
 * plugin installs; after that every version must be signed with it, so a marketplace that
 * was tampered with can't swap in a different publisher's build (or drop the signature).
 */
export function verifyPublisher(id: string, version: string, listedKey: string | undefined, signature: string | undefined, bytes: Uint8Array): void {
  const pinned = readJson<Record<string, string>>(publishersPath(), {})
  const known = pinned[id]
  if (known && listedKey && listedKey !== known) throw new Error(`${id}'s publisher key changed since it was installed, so this download wasn't installed.`)
  const key = known ?? listedKey
  if (!key) return
  if (!signature) throw new Error(`${id} ${version} isn't signed by its publisher, so it wasn't installed.`)
  const raw = Buffer.from(key, 'base64')
  if (raw.length !== 32) throw new Error(`${id}'s publisher key isn't an Ed25519 key.`)
  const publicKey = createPublicKey({ key: Buffer.concat([ED25519_SPKI, raw]), format: 'der', type: 'spki' })
  if (!verify(null, bytes, publicKey, Buffer.from(signature, 'base64'))) throw new Error(`The signature on ${id} ${version} doesn't match its publisher's key, so it wasn't installed.`)
  if (!known) writeJson(publishersPath(), { ...pinned, [id]: key })
}

/**
 * Downloads a version (the latest by default) and checks it, then reads it for the
 * permission review. The .zip is named after the plugin, so it installs under its own id.
 */
export async function downloadPlugin(id: string, version = 'latest'): Promise<PluginInspection> {
  if (!/^[a-z0-9][a-z0-9_-]{1,63}$/.test(id)) throw new Error(`"${id}" isn't a plugin id`)
  const listing = await requestJson<{ versions?: MarketplaceVersion[]; publisherKey?: string }>(`/api/v1/plugins/${id}`, { auth: 'none', timeoutMs: 15_000 })
  const wanted = version === 'latest' ? listing.versions?.[0] : listing.versions?.find((v) => v.version === version)
  if (!wanted) throw new Error(`The marketplace has no version ${version} of ${id}.`)
  const res = await request(`/api/v1/plugins/${id}/${wanted.version}/download`, { auth: 'none', timeoutMs: 120_000 })
  if (!res.ok) throw await errorOf(res)
  const declared = Number(res.headers.get('content-length') ?? 0)
  if (declared > MAX_ZIP_BYTES) throw new Error(`${id} is too large to install (${Math.round(declared / 1024 / 1024)} MB).`)
  const bytes = new Uint8Array(await res.arrayBuffer())
  if (bytes.byteLength > MAX_ZIP_BYTES) throw new Error(`${id} is too large to install.`)
  // Whatever the download host served, only the exact bytes the marketplace listed are installed.
  if (sha256(bytes) !== wanted.sha256) throw new Error(`The download of ${id} ${wanted.version} doesn't match the marketplace's checksum, so it wasn't installed.`)
  verifyPublisher(id, wanted.version, listing.publisherKey, wanted.signature, bytes)
  const file = join(mkdtempSync(join(tmpdir(), 'llamarun-plugin-')), `${id}.zip`)
  writeFileSync(file, bytes)
  return inspectPlugin(file, 'zip')
}

export { isNewer } from '@shared/semver'
