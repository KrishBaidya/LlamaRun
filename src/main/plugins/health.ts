import { looksLikeToken } from '../sync/secrets'
import { readdirSync, rmSync } from 'node:fs'
import type { FailureSignature, PluginHealth, PluginHealthEvent } from '@shared/types'
import { readJson, writeJson } from '../jsonFile'
import { userDataPath } from '../paths'

/**
 * Each plugin's recent failures (crashes, failed loads, hooks and tools that threw,
 * errors it logged), kept per version in PluginHealth/<id>.json. The model reads it
 * before it improves a plugin (plugin_evolve), Settings shows when one keeps failing,
 * and a failure with a signature can start a repair (selfRepair.ts).
 */

const MAX_EVENTS = 50
const DAY_MS = 24 * 60 * 60_000
const MAX_ARGS_CHARS = 4000
/** Failures in a day that count as "keeps failing". */
export const FAILING_AFTER = 3

const safe = (id: string): string => id.replace(/[^A-Za-z0-9_.-]/g, '_')
const pathOf = (id: string): string => userDataPath('PluginHealth', `${safe(id)}.json`)
const cache = new Map<string, PluginHealth>()

export interface FailureDetail {
  part?: string
  signature?: FailureSignature
}

type Listener = (id: string, version: string, event: PluginHealthEvent, health: PluginHealth) => void
const listeners = new Set<Listener>()

/** Called after each failure is recorded (self-repair and its probation listen). */
export function onFailure(listener: Listener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function healthOf(id: string): PluginHealth | null {
  if (!cache.has(id)) {
    const saved = readJson<PluginHealth | null>(pathOf(id), null)
    if (!saved || !Array.isArray(saved.events)) return null
    cache.set(id, saved)
  }
  return cache.get(id) ?? null
}

/** Letters, digits and _ only, at most 40: how a failure's message may reach a model. */
export function reduceMessage(text: string): string {
  return text.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+/, '').slice(0, 40).replace(/_+$/, '')
}

/**
 * An exception message reduced to its wording, without the data it failed on. Gone first: URLs, email
 * addresses, file paths, anything shaped like a key or token, numbers of 4+ digits, and quoted text
 * that isn't a plain name (a quoted 'lower' or 'NoneType' says what broke; 'buy milk at 5' is the user's).
 * Each leaves a placeholder word, so the model still reads the sentence.
 */
export function reduceExceptionMessage(text: string): string {
  const scrubbed = text
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' url ')
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, ' email ')
    .replace(/(['"`])([^'"`\n]{0,400})\1/g, (_m, _q, inner: string) => (/^[A-Za-z_][A-Za-z0-9_.]{0,39}$/.test(inner) && !looksLikeToken(inner) ? ` ${inner} ` : ' value '))
    .replace(/(?:[A-Za-z]:)?(?:[\\/][^\s\\/:'"]+){2,}[\\/]?/g, ' path ')
    .replace(/\S+/g, (w) => (looksLikeToken(w) ? 'value' : w))
    .replace(/\d{4,}/g, ' number ')
  return scrubbed.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+/, '').slice(0, 160).replace(/_+$/, '')
}

/**
 * The same failure across versions: its type, the functions it went through and its reduced
 * message. Line numbers are left out so a fix that moves code still matches.
 */
export function signatureKey(sig: FailureSignature, part = ''): string {
  return [part, sig.type, sig.frames.map((f) => `${f.file}:${f.function}`).join('>'), sig.message].join('|')
}

/**
 * A signature from a Python traceback in text (warnings plugins logged, failures recorded
 * before signatures existed). Frames outside the plugin's folder and in .deps are dropped.
 */
export function signatureFromText(text: string, folder?: string): FailureSignature | undefined {
  const lines = text.split(/\r?\n/)
  const tb = lines.findIndex((l) => l.includes('Traceback (most recent call last)'))
  const frames: FailureSignature['frames'] = []
  const root = folder?.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  for (const line of tb >= 0 ? lines.slice(tb) : []) {
    const m = /^\s*File "(.+)", line (\d+), in (.+)$/.exec(line)
    if (!m) continue
    const file = m[1].replace(/\\/g, '/')
    const lower = file.toLowerCase()
    if (!root || !lower.startsWith(`${root}/`) || lower.startsWith(`${root}/.deps/`)) continue
    frames.push({ file: file.slice(root.length + 1), line: Number(m[2]), function: reduceMessage(m[3]) })
  }
  const last = [...lines].reverse().find((l) => /^[A-Za-z_][\w.]*(Error|Exception|Warning|Exit|Interrupt)\b/.test(l.trim()))?.trim()
  if (!last && !frames.length) return undefined
  const [type, ...rest] = (last ?? 'Error').split(':')
  return { type: reduceMessage(type.split('.').pop() ?? type), frames: frames.slice(-8), message: reduceExceptionMessage(rest.join(':')) }
}

/** Adds a failure. A new version starts with a clean slate. */
export function recordHealth(id: string, version: string, kind: PluginHealthEvent['kind'], message: string, now = Date.now(), detail: FailureDetail = {}): PluginHealth {
  const current = healthOf(id)
  const health: PluginHealth = current && current.version === version ? current : { version, events: [] }
  const event: PluginHealthEvent = { at: now, kind, message: message.slice(0, 1000) }
  if (detail.part) event.part = detail.part.slice(0, 120)
  if (detail.signature) event.signature = detail.signature
  health.events = [...health.events, event].slice(-MAX_EVENTS)
  const part = detail.part ?? kind
  health.counts = { ...(health.counts ?? {}), [part]: (health.counts?.[part] ?? 0) + 1 }
  cache.set(id, health)
  writeJson(pathOf(id), health)
  for (const listener of listeners) {
    try {
      listener(id, version, event, health)
    } catch (err) {
      console.warn(`plugin health listener: ${(err as Error).message}`)
    }
  }
  return health
}

/** Adds the failing call's arguments to the failure just recorded for that part (tools answer after they report). */
export function attachArgs(
  id: string,
  version: string,
  part: string,
  args: Record<string, unknown>,
  now = Date.now(),
  call: { caller?: 'user' | 'model'; allowed?: string[]; chatId?: string } = {}
): void {
  const health = healthOf(id)
  if (!health || health.version !== version) return
  const event = [...health.events].reverse().find((e) => e.part === part && !e.args && now - e.at < 60_000)
  if (!event) return
  const text = JSON.stringify(args ?? {})
  if (text.length > MAX_ARGS_CHARS) return
  event.args = JSON.parse(text) as Record<string, unknown>
  if (call.caller) event.caller = call.caller
  if (call.allowed?.length) event.allowed = [...call.allowed]
  if (call.chatId) event.chatId = call.chatId
  writeJson(pathOf(id), health)
}

/** A chat was deleted: the arguments of its failed calls go too (the failures stay, without them). */
export function forgetChatArgs(chatId: string): void {
  let files: string[] = []
  try {
    files = readdirSync(userDataPath('PluginHealth')).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -'.json'.length))
  } catch {
    // No failures on disk.
  }
  for (const id of new Set([...cache.keys(), ...files])) {
    const health = healthOf(id)
    const from = health?.events.filter((e) => e.chatId === chatId) ?? []
    if (!health || !from.length) continue
    for (const event of from) {
      delete event.args
      delete event.allowed
      delete event.chatId
    }
    writeJson(pathOf(id), health)
  }
}

export function clearHealth(id: string): void {
  cache.delete(id)
  rmSync(pathOf(id), { force: true })
}

/** Failures in the last day, for the version that's installed. */
export function recentFailures(id: string, version: string, now = Date.now()): number {
  const health = healthOf(id)
  if (!health || health.version !== version) return 0
  return health.events.filter((e) => now - e.at < DAY_MS).length
}

/** A failure as a model may read it: its signature, never the data it failed on. */
export function describeSignature(sig: FailureSignature, part?: string): string {
  const at = sig.frames.map((f) => `${f.file}:${f.line} in ${f.function}`).join(' > ')
  return `${part ? `${part}: ` : ''}${sig.type}${sig.message ? ` (${sig.message})` : ''}${at ? ` at ${at}` : ''}`
}

/** The log as the model reads it: newest last. Failures with a signature show only the signature. */
export function describeHealth(id: string, version: string): string {
  const health = healthOf(id)
  if (!health || health.version !== version || !health.events.length) return 'No failures recorded for this version.'
  return health.events.map((e) => `${new Date(e.at).toISOString()} [${e.kind}] ${e.signature ? describeSignature(e.signature, e.part) : e.message}`).join('\n')
}
