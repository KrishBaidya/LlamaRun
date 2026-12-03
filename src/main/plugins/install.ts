import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { PluginInspection, PluginPermission } from '@shared/types'
import { pluginsDir, pythonExecutable, userDataPath } from '../paths'
import { settings } from '../settings'
import { readManifest } from './manifest'
import { describePermissions } from './permissions'
import { backupVersion } from './versions'
import { forgetStorePlugin, markFromStore } from './storeOrigin'

const SKIP = new Set(['__pycache__', '.deps', '.git', '.venv', 'node_modules'])

/** Moves a folder, copying when a rename can't (another drive). */
function moveFolder(from: string, to: string): void {
  try {
    renameSync(from, to)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
    cpSync(from, to, { recursive: true })
    rmSync(from, { recursive: true, force: true })
  }
}

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { windowsHide: true, env: { ...process.env, PYTHONNOUSERSITE: '1' } })
    let out = ''
    proc.stdout.on('data', (d) => (out += d))
    proc.stderr.on('data', (d) => (out += d))
    proc.on('error', reject)
    proc.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(out.trim() || `exit code ${code}`))))
  })
}

/**
 * Installs pip requirements into <plugin>/.deps with the bundled interpreter,
 * which the plugin host adds to sys.path. Only prebuilt wheels are accepted,
 * so installing a plugin never runs a package's build scripts.
 */
export async function installRequirements(folder: string): Promise<void> {
  const req = join(folder, 'requirements.txt')
  if (!existsSync(req)) return
  try {
    await run(pythonExecutable(), [
      '-s',
      '-m',
      'pip',
      'install',
      '--disable-pip-version-check',
      '--no-input',
      '--upgrade',
      '--only-binary=:all:',
      '--target',
      join(folder, '.deps'),
      '-r',
      req
    ])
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
  await run(pythonExecutable(), ['-s', '-m', 'zipfile', '-e', zipPath, tmp])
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

/** Sources the user picked and reviewed; only these can be installed. */
const inspected = new Map<string, PluginInspection>()
/** Downloads whose bytes were checked (checksum and signature): these bytes install, not the file on disk. */
const verified = new Map<string, Checked>()

interface Checked {
  bytes: Uint8Array
  signed: boolean
  /** Runs once it has installed (remembers the publisher's key and floor). */
  onInstalled?: () => void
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
    const grants = settings.get('pluginGrants')[id]
    const installedFolder = kind === 'link' ? settings.get('pluginLinks')[id] : join(pluginsDir(), id)
    let existing: PluginInspection['existing']
    if (grants && installedFolder && existsSync(installedFolder)) {
      try {
        existing = { version: readManifest(installedFolder).version, granted: grants }
      } catch {
        existing = { version: '', granted: grants }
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
      ...(checked ? { signed: checked.signed } : {})
    }
    inspected.set(`${kind}:${source}`, inspection)
    return inspection
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true })
  }
}

/**
 * Installs (copies, extracts or links) a plugin the user reviewed, with the
 * permissions they approved. Returns the plugin id.
 */
export async function installPlugin(source: string, kind: PluginInspection['kind'], approved: PluginPermission[]): Promise<string> {
  const inspection = inspected.get(`${kind}:${source}`)
  if (!inspection) throw new Error('Review the plugin before installing it')
  inspected.delete(`${kind}:${source}`)

  let id: string
  /** The store version, when these are the bytes the marketplace listed. */
  let fromStore: string | null = null
  if (kind === 'link') {
    const manifest = readManifest(source)
    id = inspection.id
    await installRequirements(source)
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
      const dest = join(pluginsDir(), id)
      // The new version is put together beside the plugins first, packages and all; only a complete one
      // replaces the installed folder, so a failed copy or pip install leaves the old version as it was.
      mkdirSync(userDataPath('PluginStaging'), { recursive: true })
      const staged = mkdtempSync(join(userDataPath('PluginStaging'), `install-${id.replace(/[^A-Za-z0-9_-]/g, '_')}-`))
      try {
        cpSync(root, staged, { recursive: true, filter: (src) => !SKIP.has(basename(src)) })
        await installRequirements(staged)
        // The version being replaced stays available to go back to.
        backupVersion(id, dest)
        mkdirSync(dirname(dest), { recursive: true })
        const old = existsSync(dest) ? `${staged}.old` : null
        if (old) renameSync(dest, old)
        try {
          moveFolder(staged, dest)
        } catch (err) {
          if (old) renameSync(old, dest)
          throw err
        }
        if (old) rmSync(old, { recursive: true, force: true })
      } finally {
        rmSync(staged, { recursive: true, force: true })
      }
      approved = approved.filter((p) => manifest.permissions.includes(p))
      if (checked) fromStore = manifest.version
      checked?.onInstalled?.()
    } finally {
      if (tmp) rmSync(tmp, { recursive: true, force: true })
      if (checked?.temp) rmSync(checked.temp, { recursive: true, force: true })
    }
  }
  settings.set({ pluginGrants: { ...settings.get('pluginGrants'), [id]: approved } })
  if (fromStore) markFromStore(id, fromStore)
  else forgetStorePlugin(id)
  return id
}

/** Deletes the plugin folder. PluginData/<module> (storage, settings, logs) is kept. */
export function removePluginFolder(id: string): void {
  if (!id || id.includes('/') || id.includes('\\') || id === '..' || id === '.') {
    throw new Error(`Invalid plugin id: ${id}`)
  }
  rmSync(join(pluginsDir(), id), { recursive: true, force: true })
}
