import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, extname, isAbsolute, join } from 'node:path'
import { readJson, writeJson } from '../jsonFile'
import { userDataPath } from '../paths'
import { staticTargets, type StaticTargets } from './changeCheck'

/**
 * Where each plugin has reached: folders it wrote to, websites (by registrable domain), programs it
 * started, the kinds of requests it sent, and files it created. The plugin's sandbox reports these
 * (llamarun/_reach.py) whether or not the plugin has the permission, and they're kept here.
 *
 * A version Llama Run changed is armed for its whole life: its baseline is everything the version
 * before it could reach in its code plus everything the plugin has actually reached, and the first
 * time it goes past that (a new folder, website, program, kind of request, or a burst of calls) the
 * sandbox stops it and selfRepair.ts puts the old version back and asks.
 */

const MAX = 500

export interface ReachEntry {
  kind: 'folder' | 'domain' | 'program' | 'verb' | 'created' | 'overwrite' | 'delete' | 'rate'
  target: string
}

interface Armed {
  version: string
  previous: string
  /** What the version before it says in its code. */
  code: StaticTargets
  /** What the user allowed it since (or a fix they applied asked for). */
  allowed: ReachEntry[]
}

interface Observed {
  folders: string[]
  domains: string[]
  programs: string[]
  verbs: Record<string, string[]>
  created: string[]
  armed?: Armed
}

const safe = (id: string): string => id.replace(/[^A-Za-z0-9_.-]/g, '_')
const pathOf = (id: string): string => userDataPath('PluginReach', `${safe(id)}.json`)

/** Each plugin's record, read once; the sandbox reports many things in a burst, so writes are batched. */
const cache = new Map<string, Observed>()
const dirty = new Set<string>()
let flushTimer: NodeJS.Timeout | undefined

function load(id: string): Observed {
  let o = cache.get(id)
  if (!o) {
    o = { folders: [], domains: [], programs: [], verbs: {}, created: [], ...readJson<Partial<Observed>>(pathOf(id), {}) }
    cache.set(id, o)
  }
  return o
}

/** Writes what changed since the last write (also on its own a moment after a change). */
export function flushReach(): void {
  if (flushTimer) clearTimeout(flushTimer)
  flushTimer = undefined
  for (const id of dirty) {
    const o = cache.get(id)
    if (!o) continue
    mkdirSync(dirname(pathOf(id)), { recursive: true })
    writeJson(pathOf(id), o)
  }
  dirty.clear()
}

/** `now`: written before returning (arming a version must survive a crash); otherwise within a second. */
function save(id: string, o: Observed, now = false): void {
  cache.set(id, o)
  dirty.add(id)
  if (now) return flushReach()
  if (!flushTimer) {
    flushTimer = setTimeout(flushReach, 1000)
    flushTimer.unref?.()
  }
}

const add = (list: string[], value: string): string[] => (list.includes(value) ? list : [...list, value].slice(-MAX))

function apply(o: Observed, e: ReachEntry): void {
  if (e.kind === 'folder') o.folders = add(o.folders, e.target)
  else if (e.kind === 'domain') o.domains = add(o.domains, e.target.toLowerCase())
  else if (e.kind === 'program') o.programs = add(o.programs, e.target.toLowerCase())
  else if (e.kind === 'created' || e.kind === 'overwrite' || e.kind === 'delete') o.created = add(o.created, e.target)
  else if (e.kind === 'verb') {
    const [domain, verb] = e.target.split(' ')
    if (domain && verb) o.verbs[domain] = add(o.verbs[domain] ?? [], verb.toUpperCase())
  }
}

/** The sandbox saw the plugin reach something (kept even for versions that aren't armed). */
export function recordReach(id: string, entry: ReachEntry): void {
  const o = load(id)
  apply(o, entry)
  save(id, o)
}

/** Expands %VAR% (any case) the way Windows does; unknown ones stay as they are. */
function expand(path: string): string {
  return path.replace(/%([A-Za-z_][A-Za-z0-9_()]*)%/g, (m, name: string) => {
    const key = Object.keys(process.env).find((k) => k.toLowerCase() === name.toLowerCase())
    return key ? (process.env[key] ?? m) : m
  })
}

/** Paths in code as folders (absolute) or folder-name endings ("Pictures/Screen Vision"). */
export function foldersFromCode(paths: string[]): { folders: string[]; fragments: string[] } {
  const folders: string[] = []
  const fragments: string[] = []
  for (const raw of paths) {
    const p = expand(raw).replace(/\\\\/g, '\\')
    const isFile = !!extname(p) && !/[\\/]$/.test(p)
    if (isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p)) folders.push(isFile ? dirname(p) : p)
    else if (/^~[\\/]/.test(p)) folders.push(join(homedir(), isFile ? dirname(p.slice(2)) : p.slice(2)))
    else if (!isFile) fragments.push(p)
    else if (/[\\/]/.test(p)) fragments.push(dirname(p))
  }
  return { folders, fragments }
}

const programOf = (p: string): string =>
  expand(p)
    .replace(/\\\\/g, '\\')
    .split(/[\\/]/)
    .pop()!
    .replace(/\.(exe|cmd|bat|com|ps1)$/i, '')
    .toLowerCase()

/** Arms a version Llama Run is about to put in, with the code of the one it replaces (still in `previousFolder`). */
export async function armVersion(id: string, version: string, previous: string, previousFolder: string, allowed: ReachEntry[] = []): Promise<void> {
  const code = await staticTargets(previousFolder)
  const o = load(id)
  const carried = o.armed && o.armed.previous === previous ? o.armed.allowed : []
  o.armed = { version, previous, code, allowed: [...carried, ...allowed] }
  save(id, o, true)
}

export interface WatchConfig {
  armed: boolean
  home: string
  folders: string[]
  fragments: string[]
  domains: string[]
  programs: string[]
  verbs: Record<string, string[]>
  created: string[]
  rate?: number
}

/** What the plugin's sandbox gets at start: its baseline, and whether this version is armed. */
export function watchConfig(id: string, version: string): WatchConfig {
  const o = load(id)
  const armed = o.armed?.version === version ? o.armed : undefined
  const fromCode = foldersFromCode(armed?.code.paths ?? [])
  const allowed = armed?.allowed ?? []
  const pick = (kind: ReachEntry['kind']): string[] => allowed.filter((a) => a.kind === kind).map((a) => a.target)
  const verbs: Record<string, string[]> = { ...o.verbs }
  // Websites written in the code may get any kind of request: only what the plugin was seen doing narrows that.
  for (const host of armed?.code.hosts ?? []) verbs[host] = ['*']
  for (const v of pick('verb')) {
    const [domain, verb] = v.split(' ')
    verbs[domain] = [...(verbs[domain] ?? []), verb]
  }
  const rate = pick('rate').length ? 0 : undefined
  return {
    armed: !!armed,
    home: homedir(),
    folders: [...o.folders, ...fromCode.folders, ...pick('folder')],
    fragments: fromCode.fragments,
    domains: [...o.domains, ...(armed?.code.hosts ?? []), ...pick('domain')],
    programs: [...o.programs, ...(armed?.code.programs ?? []).map(programOf), ...pick('program')],
    verbs,
    created: [...o.created, ...pick('overwrite'), ...pick('delete')],
    ...(rate === 0 ? { rate: 100_000 } : {})
  }
}

/** Writes the config where the plugin host reads it at start (outside the plugin's own folders). */
export function writeWatchFile(id: string, version: string): string {
  const file = userDataPath('PluginReach', `${safe(id)}.watch.json`)
  mkdirSync(dirname(file), { recursive: true })
  writeJson(file, watchConfig(id, version))
  return file
}

/** "save files in C:\…\Pictures" → how the one prompt says it. */
export function describeReach(e: ReachEntry): string {
  switch (e.kind) {
    case 'folder':
      return `save files in ${e.target}`
    case 'domain':
      return `connect to ${e.target}`
    case 'program':
      return `run ${e.target}`
    case 'verb':
      return `send ${e.target.split(' ')[1]} requests to ${e.target.split(' ')[0]}`
    case 'overwrite':
      return `overwrite ${e.target}`
    case 'delete':
      return `delete ${e.target}`
    case 'rate':
      return `make more than ${e.target} calls a minute`
    default:
      return e.target
  }
}
