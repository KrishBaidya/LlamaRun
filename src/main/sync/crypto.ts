import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'

/**
 * End-to-end encryption for sync. The key is derived from a passphrase only the user
 * knows (scrypt, with a salt every device shares through the server), and each record
 * is gzipped then sealed with AES-256-GCM, bound to its kind and id so the server can't
 * swap one record for another. The server stores the result and nothing else.
 */

export interface Kdf {
  name: 'scrypt'
  N: number
  r: number
  p: number
}

/** What the server keeps so another device can derive the same key and tell a wrong passphrase. */
export interface SyncKeyMeta {
  salt: string
  check: string
  kdf: Kdf
}

export const KDF: Kdf = { name: 'scrypt', N: 32768, r: 8, p: 1 }
const VERSION = 1
const CHECK = 'llamarun-sync-check'

export class WrongPassphraseError extends Error {
  constructor() {
    super('That passphrase doesn’t match the one sync was set up with.')
    this.name = 'WrongPassphraseError'
  }
}

/** Parameters a device will run: a hostile server can't make it spend gigabytes deriving a key. */
const sane = (kdf: Kdf): boolean => kdf?.name === 'scrypt' && kdf.N >= 16384 && kdf.N <= 1 << 20 && (kdf.N & (kdf.N - 1)) === 0 && kdf.r >= 1 && kdf.r <= 16 && kdf.p >= 1 && kdf.p <= 4

export function deriveKey(passphrase: string, salt: string, kdf: Kdf = KDF): Promise<Buffer> {
  if (!sane(kdf)) return Promise.reject(new Error('The server sent key settings this app won’t use.'))
  return new Promise((done, fail) =>
    scrypt(passphrase.normalize('NFKC'), Buffer.from(salt, 'base64'), 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 256 * kdf.N * kdf.r + 1024 * 1024 }, (err, key) => (err ? fail(err) : done(key)))
  )
}

/** Seals `plain` for the record `aad` (kind:id): base64 of version, IV, ciphertext and tag. */
export function encrypt(key: Buffer, aad: string, plain: string | Buffer): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(aad))
  const body = Buffer.concat([cipher.update(gzipSync(typeof plain === 'string' ? Buffer.from(plain) : plain)), cipher.final()])
  return Buffer.concat([Buffer.from([VERSION]), iv, body, cipher.getAuthTag()]).toString('base64')
}

/** Opens what `encrypt` sealed for the same record; throws if the key, record or bytes differ. */
export function decrypt(key: Buffer, aad: string, sealed: string): Buffer {
  const raw = Buffer.from(sealed, 'base64')
  if (raw.length < 1 + 12 + 16 || raw[0] !== VERSION) throw new Error('Not a sync record this app can read.')
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(1, 13))
  decipher.setAAD(Buffer.from(aad))
  decipher.setAuthTag(raw.subarray(raw.length - 16))
  return gunzipSync(Buffer.concat([decipher.update(raw.subarray(13, raw.length - 16)), decipher.final()]))
}

/** A new key for an account that hasn't set up sync: the key, and what the server keeps. */
export async function createKey(passphrase: string): Promise<{ key: Buffer; meta: SyncKeyMeta }> {
  const salt = randomBytes(16).toString('base64')
  const key = await deriveKey(passphrase, salt)
  return { key, meta: { salt, check: encrypt(key, 'check', CHECK), kdf: KDF } }
}

/** The account's key from its passphrase, checked against the server's check value. */
export async function openKey(passphrase: string, meta: SyncKeyMeta): Promise<Buffer> {
  const key = await deriveKey(passphrase, meta.salt, meta.kdf)
  try {
    if (decrypt(key, 'check', meta.check).toString() === CHECK) return key
  } catch {
    // wrong key
  }
  throw new WrongPassphraseError()
}

/** JSON with object keys sorted, so the same content always hashes the same. */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v
  )
}

export const hashOf = (value: unknown): string => createHash('sha256').update(stableJson(value)).digest('hex')

/** An opaque record id for something named (an MCP server, a skill), so names stay encrypted. */
export const idOf = (kind: string, name: string): string => createHash('sha256').update(`${kind}:${name}`).digest('hex').slice(0, 32)
