import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { cp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { PluginInspection, PluginPermission } from '@shared/types'
import { pluginDataKey, pluginsDir, userDataPath } from '../paths'
import { pipInstall, runPython } from '../python'
import { settings } from '../settings'
import { readManifest } from './manifest'
import { describePermissions, expandGrants } from './permissions'
import { backupVersion } from './versions'
import { copyPackages, PACKAGES_LIMIT } from './panelPackages'
import { forgetStorePlugin, markFromStore } from './storeOrigin'

// Matched case-blind: Windows folder names are, so "Node_Modules" is node_modules too.
const SKIP = new Set(['__pycache__', '.deps', '.git', '.venv', 'node_modules'])

/** The most a plugin .zip may unpack to: its packages' limit, plus room for its own files. */
const UNPACKED_LIMIT = PACKAGES_LIMIT + 100 * 1024 * 1024
const ENTRIES_LIMIT = 100_000
/**
 * Unpacks a .zip unless it holds more than allowed, and prints what it holds either way. The sizes are from the
 * archive's directory, which Python's zipfile holds each file to when extracting.
 */
const UNZIP = `import sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
entries, size = len(z.infolist()), sum(x.file_size for x in z.infolist())
if entries <= ${ENTRIES_LIMIT} and size <= ${UNPACKED_LIMIT}: z.extractall(sys.argv[2])
print(entries, size)`

/** Moves a folder, copying when a rename can't (another drive). */
async function moveFolder(from: string, to: string): Promise<void> {
  try {
    renameSync(from, to)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
    await cp(from, to, { recursive: true })
    await rm(from, { recursive: true, force: true })
  }
}

/**
 * Puts a folder that was prepared elsewhere where `dest` is (the swap itself waits for nothing). What was there
 * is only moved aside until the new one is in, and comes back if that fails.
 */
export async function putInPlace(staged: string, dest: string): Promise<void> {
  mkdirSync(dirname(dest), { recursive: true })
  const old = existsSync(dest) ? `${staged}.old` : null
  if (old) renameSync(dest, old)
  try {
    await moveFolder(staged, dest)
  } catch (err) {
    if (old) {
      await rm(dest, { recursive: true, force: true })
      renameSync(old, dest)
    }
    throw err
  }
  // The new one is in: a file of the old one still in use elsewhere doesn't undo that.
  if (old) await rm(old, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
}

/**
 * A requirements file may name packages (with versions, markers and hashes) and nothing else: an option
 * line (`--index-url`, `--find-links`, `--no-binary`, `-r`, `-e`…) or a direct URL would change where
 * pip downloads from or let it build from source, overriding the rules below.
 */
export function checkRequirements(text: string): void {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, '').trim()
    if (!line) continue
    // Hashes pin a package to exact files: the one per-package option that's welcome.
    const spec = line.replace(/\s+--hash[= ]\S+/g, '').trim()
    if (spec.startsWith('-') || /:\/\/|@|^[./\\]|^[A-Za-z]:[\\/]/.test(spec) || /\s--?[A-Za-z]/.test(spec))
      throw new Error(`requirements.txt may only list packages from the package index, not "${line}".`)
  }
}

/**
 * Installs pip requirements into <plugin>/.deps, which the plugin host adds to sys.path.
 * Only prebuilt wheels from the package index are accepted (see pipInstall).
 */
export async function installRequirements(folder: string): Promise<void> {
  const req = join(folder, 'requirements.txt')
  if (!existsSync(req)) return
  checkRequirements(readFileSync(req, 'utf8'))
  try {
    await pipInstall(join(folder, '.deps'), ['-r', req])
  } catch (err) {
    const message = (err as Error).message
    throw new Error(
      /no matching distribution|could not find a version/i.test(message)
        ? `A requirement has no prebuilt wheel for Python 3.13 on this platform (source builds are disabled for safety):\n${message.split('\n').slice(-3).join('\n')}`
        : message
    )
  }
}

/** Extracts a .zip (using the bundled Python's zipfile module) and returns the plugin root inside it. */
async function extract(zipPath: string): Promise<{ tmp: string; root: string }> {
  const tmp = mkdtempSync(join(tmpdir(), 'llamarun-plugin-'))
  try {
    // Checked before anything is written: a small download can unpack to far more.
    const [entries, size] = (await runPython(['-I', '-c', UNZIP, zipPath, tmp])).trim().split(/\s+/).map(Number)
    if (!(entries <= ENTRIES_LIMIT && size <= UNPACKED_LIMIT)) {
      throw new Error(`This plugin unpacks to ${Math.round(size / 1024 / 1024)} MB in ${entries} files, more than plugins may (${UNPACKED_LIMIT / 1024 / 1024} MB, ${ENTRIES_LIMIT} files).`)
    }
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true })
    throw err
  }
  let root = tmp
  if (!existsSync(join(tmp, 'plugin.json'))) {
    const dirs = readdirSync(tmp).filter((d) => statSync(join(tmp, d)).isDirectory())
    if (dirs.length === 1) root = join(tmp, dirs[0])
  }
  return { tmp, root }
}

function idFor(kind: PluginInspection['kind'], source: string, root: string, tmp?: string): string {
  const raw = kind === 'zip' && root === tmp ? basename(source).replace(/\.zip$/i, '') : basename(root)
  return raw.replace(/[^A-Za-z0-9_.-]/g, '_')
}

/** The ids of the installed plugins: their folders, and the dev links that still point somewhere. */
function installedIds(): string[] {
  const folders = existsSync(pluginsDir())
    ? readdirSync(pluginsDir(), { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => e.name)
    : []
  const links = Object.entries(settings.get('pluginLinks'))
    .filter(([, folder]) => existsSync(folder))
    .map(([id]) => id)
  return [...folders, ...links]
}

/**
 * Refuses an id that would share a data folder, and the browser storage of its panels, with an
 * installed plugin's: ids that differ only in capitals or punctuation (Notes and notes, notes.pro and
 * notes_pro), as Claude Code refuses a plugin that "would share its folder". The same id is an update.
 */
export function checkPluginId(id: string): void {
  if (!/[A-Za-z0-9]/.test(id)) throw new Error(`"${id}" can't be a plugin's id: it needs a letter or a digit. Rename the plugin's folder or .zip.`)
  const other = installedIds().find((installed) => installed !== id && pluginDataKey(installed) === pluginDataKey(id))
  if (other)
    throw new Error(
      `This plugin's id "${id}" would share its data folder with the installed plugin "${other}" (ids that differ only in capitals or punctuation share one). Uninstall "${other}" first, or rename the plugin's folder or .zip.`
    )
}

/** Sources the user picked and reviewed; only these can be installed. */
const inspected = new Map<string, PluginInspection>()
/** Downloads whose bytes were checked (checksum and signature): these bytes install, not the file on disk. */
const verified = new Map<string, Checked>()

interface Checked {
  bytes: Uint8Array
  signed: boolean
  /** Runs once it has installed (remembers the publisher's key and floor). */
  onInstalled?: () => void
  /**
   * Checked again right before the installed version is replaced: a review left open while another
   * version installed can't put back a build its publisher's key or minimum version no longer allows.
   */
  recheck?: () => void
  /** The download's own temp folder, removed once it installs or the review is dismissed. */
  temp?: string
}

/** The user dismissed the review (or it failed): nothing of the download is kept, in memory or on disk. */
export function discardReview(source: string, kind: PluginInspection['kind']): void {
  inspected.delete(`${kind}:${source}`)
  const checked = verified.get(source)
  verified.delete(source)
  if (checked?.temp) rmSync(checked.temp, { recursive: true, force: true })
}

/** A private copy of checked bytes to extract (its folder is new, so nothing else wrote to it). */
function privateZip(bytes: Uint8Array): string {
  const file = join(mkdtempSync(join(tmpdir(), 'llamarun-verified-')), 'plugin.zip')
  writeFileSync(file, bytes)
  return file
}

/** Extracts a .zip, from its checked bytes when it was downloaded, and cleans the private copy up. */
async function extractChecked(source: string): Promise<{ tmp: string; root: string }> {
  const bytes = verified.get(source)?.bytes
  if (!bytes) return extract(source)
  const copy = privateZip(bytes)
  try {
    return await extract(copy)
  } finally {
    rmSync(dirname(copy), { recursive: true, force: true })
  }
}

/** Reads a plugin folder or .zip without installing it, for the permission prompt. */
export async function inspectPlugin(source: string, kind: PluginInspection['kind'], checked?: Checked): Promise<PluginInspection> {
  let tmp: string | undefined
  let root = source
  if (checked && kind === 'zip') verified.set(source, checked)
  try {
    if (kind === 'zip') ({ tmp, root } = await extractChecked(source))
    const manifest = readManifest(root)
    const id = idFor(kind, source, root, tmp)
    // Before anyone is asked for permissions.
    checkPluginId(id)
    const grants = settings.get('pluginGrants')[id]
    const installedFolder = kind === 'link' ? settings.get('pluginLinks')[id] : join(pluginsDir(), id)
    let existing: PluginInspection['existing']
    if (grants && installedFolder && existsSync(installedFolder)) {
      try {
        existing = { version: readManifest(installedFolder).version, granted: expandGrants(grants) }
      } catch {
        existing = { version: '', granted: expandGrants(grants) }
      }
    }
    const inspection: PluginInspection = {
      source,
      kind,
      id,
      name: manifest.name,
      version: manifest.version,
      author: manifest.author,
      description: manifest.description,
      sdkVersion: manifest.sdkVersion,
      permissions: describePermissions(manifest.permissions),
      existing,
      hasRequirements: existsSync(join(root, 'requirements.txt')),
      ...(Object.keys(manifest.contributes).length ? { contributes: manifest.contributes } : {}),
      ...(manifest.app ? { app: { name: manifest.app.name ?? manifest.name, permissions: manifest.app.permissions } } : {}),
      ...(checked ? { signed: checked.signed } : {})
    }
    inspected.set(`${kind}:${source}`, inspection)
    return inspection
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true })
  }
}

export interface InstallOptions {
  /**
   * Installed without anyone here having reviewed it (a store plugin synced from the user's other
   * computer): no permissions are recorded, so it waits in Settings › Plugins for approval, and its
   * packages are installed only once it's approved (PluginHost.setGrants).
   */
  awaitConsent?: boolean
  /**
   * What's remembered about the install (the publisher's key and floor, the grants, that it came from
   * the store) is handed to this instead of being saved, so the caller saves it only once the new
   * version has loaded and nothing of a version that was rolled back stays behind.
   */
  deferRecord?: (save: () => void) => void
}

/**
 * Installs (copies, extracts or links) a plugin the user reviewed, with the
 * permissions they approved. Returns the plugin id.
 */
export async function installPlugin(source: string, kind: PluginInspection['kind'], approved: PluginPermission[], options: InstallOptions = {}): Promise<string> {
  const inspection = inspected.get(`${kind}:${source}`)
  if (!inspection) throw new Error('Review the plugin before installing it')
  inspected.delete(`${kind}:${source}`)

  let id: string
  /** The store version, when these are the bytes the marketplace listed. */
  let fromStore: string | null = null
  let publisher: (() => void) | undefined
  if (kind === 'link') {
    const manifest = readManifest(source)
    id = inspection.id
    // Again: another plugin may have been installed while this one was being reviewed.
    checkPluginId(id)
    if (!options.awaitConsent) await installRequirements(source)
    settings.set({ pluginLinks: { ...settings.get('pluginLinks'), [id]: source } })
    approved = approved.filter((p) => manifest.permissions.includes(p))
  } else {
    let tmp: string | undefined
    let root = source
    const checked = verified.get(source)
    try {
      if (kind === 'zip') ({ tmp, root } = await extractChecked(source))
      verified.delete(source)
      const manifest = readManifest(root)
      id = kind === 'zip' && root === tmp ? inspection.id : idFor(kind, source, root, tmp)
      checkPluginId(id)
      const dest = join(pluginsDir(), id)
      // The new version is put together beside the plugins first, packages and all; only a complete one
      // replaces the installed folder, so a failed copy or pip install leaves the old version as it was.
      mkdirSync(userDataPath('PluginStaging'), { recursive: true })
      const staged = mkdtempSync(join(userDataPath('PluginStaging'), `install-${id.replace(/[^A-Za-z0-9_-]/g, '_')}-`))
      try {
        await cp(root, staged, { recursive: true, filter: (src) => !SKIP.has(basename(src).toLowerCase()) })
        // The npm packages its panels bundle, if it ships any (never installed here).
        await copyPackages(root, staged)
        if (options.awaitConsent) checkRequirements(existsSync(join(staged, 'requirements.txt')) ? readFileSync(join(staged, 'requirements.txt'), 'utf8') : '')
        else await installRequirements(staged)
        // The version being replaced stays available to go back to.
        await backupVersion(id, dest)
        // Nothing awaited from here to the swap, so what this checks still holds when the folder is replaced.
        checked?.recheck?.()
        await putInPlace(staged, dest)
      } finally {
        rmSync(staged, { recursive: true, force: true })
      }
      approved = approved.filter((p) => manifest.permissions.includes(p))
      if (checked) fromStore = manifest.version
      publisher = checked?.onInstalled
    } finally {
      if (tmp) rmSync(tmp, { recursive: true, force: true })
      if (checked?.temp) rmSync(checked.temp, { recursive: true, force: true })
    }
  }
  const pluginId = id
  const record = (): void => {
    publisher?.()
    const grants = { ...settings.get('pluginGrants') }
    if (options.awaitConsent) delete grants[pluginId]
    else grants[pluginId] = approved
    settings.set({ pluginGrants: grants })
    if (fromStore) markFromStore(pluginId, fromStore)
    else forgetStorePlugin(pluginId)
  }
  if (options.deferRecord) options.deferRecord(record)
  else record()
  return id
}

/** Deletes the plugin folder. Its data folder in PluginData (storage, settings, logs) is kept. */
export function removePluginFolder(id: string): void {
  if (!id || id.includes('/') || id.includes('\\') || id === '..' || id === '.') {
    throw new Error(`Invalid plugin id: ${id}`)
  }
  rmSync(join(pluginsDir(), id), { recursive: true, force: true })
}
