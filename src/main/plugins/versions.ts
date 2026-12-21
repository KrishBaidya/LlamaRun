import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { PluginVersionInfo } from '@shared/types'
import { readJson, writeJson } from '../jsonFile'
import { pluginsDir, userDataPath } from '../paths'
import { readManifest } from './manifest'
import { copyPackages, PACKAGES } from './panelPackages'

/**
 * Earlier versions of each installed plugin, kept in PluginVersions/<id>/<version> whenever
 * one replaces another (an update, an improvement the model made, a library upgrade, a bundled
 * refresh), so the user can go back with one click and a version that fails to load is undone
 * at once. Installed packages (.deps) are kept with it when they're under DEPS_LIMIT, so going
 * back also undoes a library upgrade; bigger ones are installed again on the way back.
 */

const KEEP = 3
const SKIP = new Set(['__pycache__', '.deps', '.git', '.venv', 'node_modules'])
const DEPS_SKIP = new Set(['__pycache__'])
const DEPS_LIMIT = 300 * 1024 * 1024

function sizeOf(dir: string, limit: number): number {
  let total = 0
  const visit = (d: string): void => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      if (total > limit) return
      const full = join(d, entry.name)
      if (entry.isDirectory()) visit(full)
      else total += statSync(full).size
    }
  }
  visit(dir)
  return total
}

/** Whether a kept version carries its own installed packages (so going back needs no reinstall). */
export function hasDeps(folder: string): boolean {
  return existsSync(join(folder, '.deps'))
}
/** One folder name: never empty, never `.` or `..`, never hidden. */
const safe = (s: string): string => {
  const name = s.replace(/[^A-Za-z0-9_.+-]/g, '_').slice(0, 100)
  return !name || name.startsWith('.') ? `_${name}` : name
}
/** `parent/name`, refusing anything that isn't a folder directly inside `parent`. */
function childOf(parent: string, name: string): string {
  const full = resolve(parent, name)
  if (dirname(full) !== resolve(parent)) throw new Error(`Refusing to use ${full}: it isn't inside ${parent}`)
  return full
}
const rootOf = (id: string): string => childOf(userDataPath('PluginVersions'), safe(id))

/** Notes on how the installed version came to be (the model improved it, say). */
interface Origin {
  version: string
  evolved?: { at: number; goal: string }
}

const originPath = (id: string): string => join(rootOf(id), 'installed.json')

/**
 * Beside a kept version: what happened to its panel packages. "none" (it had none, so going back
 * removes the newer version's), "kept" (a complete copy is in it) or "too-big" (not copied: going
 * back keeps the packages installed then).
 */
const PACKAGES_STATE = '.llamarun-packages'
type PackagesState = 'none' | 'kept' | 'too-big'
const skipped = (src: string): boolean => SKIP.has(basename(src).toLowerCase()) || basename(src) === PACKAGES_STATE

/** Copies the installed folder aside before it's replaced; returns the version kept, if any. */
export function backupVersion(id: string, folder = join(pluginsDir(), id)): string | null {
  if (!existsSync(folder)) return null
  let version: string
  try {
    version = readManifest(folder).version
  } catch {
    return null
  }
  const dest = childOf(rootOf(id), safe(version))
  rmSync(dest, { recursive: true, force: true })
  mkdirSync(rootOf(id), { recursive: true })
  cpSync(folder, dest, { recursive: true, filter: (src) => !skipped(src) })
  const deps = join(folder, '.deps')
  if (existsSync(deps) && sizeOf(deps, DEPS_LIMIT) <= DEPS_LIMIT) cpSync(deps, join(dest, '.deps'), { recursive: true, filter: (src) => !DEPS_SKIP.has(basename(src)) })
  let state: PackagesState = existsSync(join(folder, PACKAGES)) ? 'kept' : 'none'
  if (state === 'kept') {
    try {
      copyPackages(folder, dest)
    } catch {
      // Too big to keep a copy of (or the copy failed): no part of one is kept.
      rmSync(join(dest, PACKAGES), { recursive: true, force: true })
      state = 'too-big'
    }
  }
  writeFileSync(join(dest, PACKAGES_STATE), state)
  prune(id)
  return version
}

/** Kept versions, newest first. */
export function listVersions(id: string): PluginVersionInfo[] {
  const root = rootOf(id)
  if (!existsSync(root)) return []
  return readdirSync(root)
    .filter((name) => statSync(join(root, name)).isDirectory() && existsSync(join(root, name, 'plugin.json')))
    .map((name) => {
      let version = name
      try {
        version = readManifest(join(root, name)).version
      } catch {
        // a damaged copy still shows by folder name
      }
      return { version, savedAt: Math.floor(statSync(join(root, name)).mtimeMs) }
    })
    .sort((a, b) => b.savedAt - a.savedAt)
}

/** The folder a kept version lives in. */
export function versionFolder(id: string, version: string): string {
  const folder = childOf(rootOf(id), safe(version))
  if (!existsSync(join(folder, 'plugin.json'))) throw new Error(`No saved copy of ${id} ${version}`)
  return folder
}

function prune(id: string): void {
  for (const old of listVersions(id).slice(KEEP)) rmSync(childOf(rootOf(id), safe(old.version)), { recursive: true, force: true })
}

/**
 * Replaces the plugin's folder with `source`'s files. Its installed dependencies (.deps) and
 * panel packages (node_modules) stay, so an unchanged requirements.txt needs no reinstall, unless
 * `source` has its own: then those come back instead. A kept version that had no packages takes
 * the newer version's away.
 */
export function replaceFolder(folder: string, source: string): void {
  mkdirSync(folder, { recursive: true })
  const withDeps = hasDeps(source)
  let state: PackagesState | null = null
  try {
    state = readFileSync(join(source, PACKAGES_STATE), 'utf8').trim() as PackagesState
  } catch {
    // not a kept version (an edited copy): its packages are whatever is installed
  }
  // A kept version's packages count only when the record says the copy is complete.
  const withPackages = state ? state === 'kept' && existsSync(join(source, PACKAGES)) : existsSync(join(source, PACKAGES))
  const dropPackages = state === 'none'
  for (const entry of readdirSync(folder)) {
    if ((entry === '.deps' && !withDeps) || (entry === PACKAGES && !withPackages && !dropPackages)) continue
    rmSync(join(folder, entry), { recursive: true, force: true })
  }
  cpSync(source, folder, { recursive: true, filter: (src) => !skipped(src) })
  if (withDeps) cpSync(join(source, '.deps'), join(folder, '.deps'), { recursive: true })
  if (withPackages) copyPackages(source, folder)
}

export function setOrigin(id: string, origin: Origin): void {
  mkdirSync(rootOf(id), { recursive: true })
  writeJson(originPath(id), origin)
}

/** Whether the installed version is one the model changed here (so updates don't replace it silently). */
export function isEvolved(id: string, version: string): boolean {
  const origin = readJson<Origin | null>(originPath(id), null)
  return !!origin?.evolved && origin.version === version
}
