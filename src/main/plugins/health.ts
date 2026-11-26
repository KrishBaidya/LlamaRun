import { rmSync } from 'node:fs'
import type { PluginHealth, PluginHealthEvent } from '@shared/types'
import { readJson, writeJson } from '../jsonFile'
import { userDataPath } from '../paths'

/**
 * Each plugin's recent failures (crashes, failed loads, hooks and tools that threw,
 * errors it logged), kept per version in PluginHealth/<id>.json. The model reads it
 * before it improves a plugin (plugin_evolve), and Settings shows when one keeps failing.
 */

const MAX_EVENTS = 50
const DAY_MS = 24 * 60 * 60_000
/** Failures in a day that count as "keeps failing". */
export const FAILING_AFTER = 3

const safe = (id: string): string => id.replace(/[^A-Za-z0-9_.-]/g, '_')
const pathOf = (id: string): string => userDataPath('PluginHealth', `${safe(id)}.json`)
const cache = new Map<string, PluginHealth>()

export function healthOf(id: string): PluginHealth | null {
  if (!cache.has(id)) {
    const saved = readJson<PluginHealth | null>(pathOf(id), null)
    if (!saved || !Array.isArray(saved.events)) return null
    cache.set(id, saved)
  }
  return cache.get(id) ?? null
}

/** Adds a failure. A new version starts with a clean slate. */
export function recordHealth(id: string, version: string, kind: PluginHealthEvent['kind'], message: string, now = Date.now()): PluginHealth {
  const current = healthOf(id)
  const health: PluginHealth = current && current.version === version ? current : { version, events: [] }
  health.events = [...health.events, { at: now, kind, message: message.slice(0, 1000) }].slice(-MAX_EVENTS)
  cache.set(id, health)
  writeJson(pathOf(id), health)
  return health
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

/** The log as the model reads it: newest last. */
export function describeHealth(id: string, version: string): string {
  const health = healthOf(id)
  if (!health || health.version !== version || !health.events.length) return 'No failures recorded for this version.'
  return health.events.map((e) => `${new Date(e.at).toISOString()} [${e.kind}] ${e.message}`).join('\n')
}
