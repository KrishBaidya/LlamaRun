import { app } from 'electron'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

/** Names Windows opens as devices in any folder, with or without an extension. */
const DEVICES = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$|clock\$)$/i

/**
 * Why Windows might take a path somewhere other than it reads, or null for a plain one: network (UNC) paths,
 * \\?\ and \\.\ paths, a part ending in a dot or space (Windows drops them), an alternate data stream (x.txt:s)
 * or a device name (CON, NUL, COM1…). Checked on the text alone: looking up a network path can send the user's
 * Windows sign-in to that computer.
 */
export function oddPath(path: string): string | null {
  if (process.platform !== 'win32') return null
  if (/^[\\/]{2}[?.][\\/]/.test(path)) return 'it is a \\\\?\\ or \\\\.\\ path'
  if (/^[\\/]{2}/.test(path)) return 'it is a network path'
  const full = resolve(path)
  if (/^[\\/]{2}/.test(full)) return 'it is a network path'
  if (!/^[a-z]:\\/i.test(full)) return 'it is not a plain path on a drive'
  for (const part of full.slice(3).split(/[\\/]/).filter(Boolean)) {
    if (/[. ]$/.test(part)) return 'part of it ends in a dot or space'
    if (part.includes(':')) return 'it names a stream inside a file'
    if (DEVICES.test(part.split('.')[0].trim())) return 'it names a device'
  }
  return null
}

/**
 * Where a path really leads: its deepest existing folder resolved by Windows (8.3 short names expanded, junctions
 * and symbolic links followed), then the parts that don't exist yet. Null when it can't be resolved or is odd
 * (oddPath): treat it as protected. A path on a mapped network drive resolves to the share (\\server\share\…);
 * callers compare resolved forms on both sides (isInside), so a chat folder on Z: works.
 */
export function realPath(path: string): string | null {
  if (oddPath(path)) return null
  let base = resolve(path)
  const rest: string[] = []
  try {
    while (!lstatSync(base, { throwIfNoEntry: false })) {
      const up = dirname(base)
      if (up === base) return null
      rest.unshift(basename(base))
      base = up
    }
    const real = join(realpathSync.native(base), ...rest)
    if (!oddPath(real)) return real
    // A mapped network drive (Z:\ -> \\server\share) is a connection the user already made: a path written on it
    // that stays inside the drive's own share counts as local. One that leads to another share or computer (a link)
    // still asks.
    const drive = /^[a-z]:/i.exec(resolve(path))?.[0]
    if (drive && /^[\\/]{2}[^?.\\/]/.test(real)) {
      const root = realpathSync.native(`${drive}\\`)
      if (/^[\\/]{2}[^?.\\/]/.test(root) && within(real, root)) return real
    }
    return null
  } catch {
    // Not readable, or a link to nowhere.
    return null
  }
}

/** True when `path` is `folder` or anywhere under it, as written (no resolving). */
export function within(path: string, folder: string): boolean {
  const rel = relative(folder, path)
  return !rel.startsWith('..') && !isAbsolute(rel)
}

/** True when `path` is `folder` or anywhere under it, where both really lead (realPath); false when either can't be resolved. */
export function isInside(path: string, folder: string): boolean {
  const p = realPath(path)
  const f = realPath(folder)
  return !!p && !!f && within(p, f)
}

/** Directory holding bundled, non-asar resources (python/, sdk/, icons). */
export function resourcesDir(): string {
  return app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources')
}

export function iconPath(name = 'icon.png'): string {
  return join(resourcesDir(), name)
}

export function sdkDir(): string {
  return app.isPackaged ? join(process.resourcesPath, 'sdk') : join(app.getAppPath(), 'sdk', 'python')
}

function pythonPlatformDir(): string {
  const os = ({ win32: 'win', darwin: 'mac' } as Record<string, string>)[process.platform] ?? process.platform
  return `${os}-${process.arch}`
}

/**
 * Path to the bundled interpreter. Falls back to LLAMARUN_PYTHON for
 * developers who have not run `npm run fetch-python` yet.
 */
export function pythonExecutable(): string {
  const root = join(resourcesDir(), 'python', pythonPlatformDir())
  const candidate =
    process.platform === 'win32' ? join(root, 'python.exe') : join(root, 'bin', 'python3')
  if (existsSync(candidate)) return candidate
  return process.env.LLAMARUN_PYTHON ?? candidate
}

export const userDataPath = (...parts: string[]): string => join(app.getPath('userData'), ...parts)
export const pluginsDir = (): string => userDataPath('Plugins')
export const pluginDataDir = (): string => userDataPath('PluginData')
/**
 * The name of a plugin's data folder: its id in lowercase, with anything but letters and digits as
 * "-" (Claude Code names plugin data folders after the plugin's id the same way). Never its module,
 * which a plugin installed later could reuse. Ids that give the same name can't be installed together.
 */
export const pluginDataKey = (id: string): string => id.toLowerCase().replace(/[^a-z0-9]/g, '-')
/** A plugin's own data folder (storage, settings, logs), which survives updates. */
export const pluginDataPath = (id: string): string => join(pluginDataDir(), pluginDataKey(id))
export const mcpConfigPath = (): string => userDataPath('mcp.json')
export const logsDir = (): string => userDataPath('logs')
