import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import type { PluginHealthEvent, PluginInfo } from '@shared/types'
import { pythonExecutable } from '../paths'
import { capabilityImports, isReadOnlyTool } from './changeCheck'

/**
 * Library upgrades, done by the host and never by the model: when a plugin fails inside a package it
 * installed (yt-dlp after YouTube changed, say), Llama Run installs a newer release of that same
 * package when all of these hold:
 *
 * - it's the same distribution, from PyPI (installed from there, no other index in requirements.txt);
 * - the release isn't yanked or a pre-release, and has a wheel for this Python;
 * - it's been out 48 hours if PyPI's attestation (PEP 740) names the same publisher workflow as the
 *   installed release, or 7 days otherwise;
 * - the packages it pulls in (pip's dry-run report) are the same as before;
 * - the new wheel adds no native files, .pth files, entry points or capability imports;
 * - the failed call works again afterwards, with the live watch armed.
 *
 * A younger release shows on the plugin page as "A fix for <plugin> is N days old · Update now".
 * Everything else is left as it is.
 */

const HOUR = 60 * 60_000
export const SAME_PUBLISHER_AGE = 48 * HOUR
export const OTHER_PUBLISHER_AGE = 7 * 24 * HOUR
const NATIVE = /\.(pyd|dll|so|dylib|exe)$/i

export interface WheelFile {
  filename: string
  url: string
  sha256: string
  uploadedAt: number
  yanked: boolean
}

export interface Release {
  version: string
  files: WheelFile[]
}

export interface Publisher {
  kind: string
  repository: string
  workflow: string
}

/** PyPI, or a stand-in in tests. */
export interface Registry {
  releases(project: string): Promise<Release[]>
  /** Who published a file, by PyPI's PEP 740 attestation; null when it has none. */
  publisher(project: string, version: string, filename: string): Promise<Publisher | null>
  /** Every distribution pip would install for project==version (itself included), names normalised. */
  closure(project: string, version: string): Promise<string[]>
  /** Installs exactly that wheel (no dependencies, hash required) into `target`. */
  installWheel(project: string, version: string, file: WheelFile, target: string): Promise<void>
  /**
   * What project==version requires that the packages already in `deps` don't satisfy ("idna>=3.7 (has 3.4)").
   * The wheel goes in without its dependencies, so a release that needs newer ones can't be put in alone.
   */
  unmet(project: string, version: string, deps: string): Promise<string[]>
}

export interface Installed {
  name: string
  version: string
  distInfo: string
  topLevel: string[]
  /** Files the installed release put in .deps (its RECORD), relative to .deps. */
  files: string[]
  entryPoints: string[]
  /** Installed by pip from an index (not a URL, a folder or a VCS checkout). */
  fromIndex: boolean
}

export const normalise = (name: string): string => name.toLowerCase().replace(/[-_.]+/g, '-')

function entryPointsOf(text: string): string[] {
  const out: string[] = []
  let section = ''
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const s = /^\[(.+)\]$/.exec(line)
    if (s) section = s[1].trim()
    else out.push(`${section}:${line.split('=')[0].trim()}`)
  }
  return out
}

/** The installed distribution a top-level module belongs to (by its dist-info's top_level.txt or RECORD). */
export function findInstalled(deps: string, module: string): Installed | null {
  if (!existsSync(deps)) return null
  for (const entry of readdirSync(deps)) {
    if (!entry.endsWith('.dist-info')) continue
    const info = join(deps, entry)
    const read = (f: string): string => (existsSync(join(info, f)) ? readFileSync(join(info, f), 'utf8') : '')
    const record = read('RECORD')
      .split(/\r?\n/)
      .map((l) => l.split(',')[0])
      .filter(Boolean)
    const topLevel = read('top_level.txt').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    const roots = topLevel.length ? topLevel : [...new Set(record.map((f) => f.split('/')[0].replace(/\.py$/, '')).filter((f) => !f.endsWith('.dist-info') && f !== '..'))]
    if (!roots.includes(module)) continue
    const meta = read('METADATA')
    const name = /^Name:\s*(.+)$/m.exec(meta)?.[1].trim()
    const version = /^Version:\s*(.+)$/m.exec(meta)?.[1].trim()
    if (!name || !version) return null
    return { name, version, distInfo: entry, topLevel: roots, files: record, entryPoints: entryPointsOf(read('entry_points.txt')), fromIndex: !existsSync(join(info, 'direct_url.json')) }
  }
  return null
}

/** Release numbers compared one by one (PEP 440's release segment); pre-releases are filtered out first. */
export function newer(a: string, b: string): boolean {
  const pa = a.split(/[.+-]/).map((x) => parseInt(x, 10))
  const pb = b.split(/[.+-]/).map((x) => parseInt(x, 10))
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = Number.isNaN(pa[i]) ? 0 : (pa[i] ?? 0)
    const y = Number.isNaN(pb[i]) ? 0 : (pb[i] ?? 0)
    if (x !== y) return x > y
  }
  return false
}

export const isPreRelease = (version: string): boolean => /(a|b|rc|alpha|beta|pre|preview|c|dev)\d*/i.test(version.replace(/^\d+(\.\d+)*/, '').replace(/\.post\d+$/i, ''))

/** A wheel this Python can install: pure Python, or CPython 3.13 / abi3 for this platform. */
export function compatibleWheel(filename: string, platform = process.platform === 'win32' ? (process.arch === 'arm64' ? 'win_arm64' : 'win_amd64') : 'any'): boolean {
  const m = /^(.+?)-(.+?)(?:-\d[^-]*)?-([^-]+)-([^-]+)-([^-]+)\.whl$/.exec(filename)
  if (!m) return false
  const [, , , py, abi, plat] = m
  const plats = plat.split('.')
  const pys = py.split('.')
  const okPlat = plats.includes('any') || plats.includes(platform)
  const okPy = pys.includes('py3') || pys.includes('cp313') || (abi === 'abi3' && pys.some((t) => /^cp3\d+$/.test(t) && Number(t.slice(3)) <= 13))
  const okAbi = ['none', 'abi3', 'cp313'].includes(abi)
  return okPlat && okPy && okAbi
}

/** The newest release after `installed` that isn't yanked or a pre-release and has a wheel for this Python. */
export function pickCandidate(releases: Release[], installed: string): { release: Release; file: WheelFile } | null {
  const sorted = [...releases].filter((r) => newer(r.version, installed) && !isPreRelease(r.version)).sort((a, b) => (newer(a.version, b.version) ? -1 : 1))
  for (const release of sorted) {
    if (release.files.some((f) => f.yanked) && release.files.every((f) => f.yanked)) continue
    const file = release.files.find((f) => !f.yanked && f.filename.endsWith('.whl') && compatibleWheel(f.filename))
    if (file) return { release, file }
  }
  return null
}

const samePublisher = (a: Publisher | null, b: Publisher | null): boolean =>
  !!a && !!b && a.kind === b.kind && a.repository.toLowerCase() === b.repository.toLowerCase() && a.workflow === b.workflow

/** How long a release must have been out before Llama Run installs it by itself. */
export function requiredAge(installedPublisher: Publisher | null, candidatePublisher: Publisher | null): number {
  return samePublisher(installedPublisher, candidatePublisher) ? SAME_PUBLISHER_AGE : OTHER_PUBLISHER_AGE
}

/** Package indexes or direct links in requirements.txt mean packages may not come from PyPI. */
export function otherSources(requirements: string): string | null {
  for (const raw of requirements.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim()
    if (/^(-i|--index-url|--extra-index-url|-f|--find-links|--trusted-host)\b/.test(line)) return line.split(/\s+/)[0]
    if (/(^|\s)(git\+|hg\+|svn\+|https?:\/\/|file:)/.test(line) || /\s@\s/.test(line)) return 'a direct link'
  }
  return null
}

/** What a new wheel adds over the installed release: native files, .pth files, entry points, capability imports. */
export function wheelDiff(
  old: { files: string[]; entryPoints: string[]; imports: string[] },
  next: { files: string[]; entryPoints: string[]; imports: string[] }
): string[] {
  const reasons: string[] = []
  const before = new Set(old.files.map((f) => f.toLowerCase()))
  const oldNative = new Set(old.files.filter((f) => NATIVE.test(f)).map((f) => f.split('/').pop()!.toLowerCase().replace(/\.cp\d+[^.]*/, '')))
  for (const f of next.files) {
    const lower = f.toLowerCase()
    if (lower.endsWith('.pth') && !before.has(lower)) reasons.push(`adds a .pth file (${f})`)
    else if (NATIVE.test(f) && !before.has(lower) && !oldNative.has(lower.split('/').pop()!.replace(/\.cp\d+[^.]*/, ''))) reasons.push(`adds native code (${f})`)
  }
  for (const e of next.entryPoints) if (!old.entryPoints.includes(e)) reasons.push(`adds an entry point (${e})`)
  for (const i of next.imports) if (!old.imports.includes(i)) reasons.push(`imports ${i}, which the installed release doesn't`)
  return reasons
}

export interface UpgradePlan {
  status: 'install' | 'offer' | 'refuse' | 'none'
  reasons: string[]
  installed?: Installed
  candidate?: { release: Release; file: WheelFile }
  /** When it may install by itself. */
  readyAt?: number
}

/** Everything that can be decided before installing anything: which release, whether it's allowed, whether it's old enough. */
export async function planUpgrade(
  registry: Registry,
  deps: string,
  module: string,
  requirements: string,
  now = Date.now()
): Promise<UpgradePlan> {
  const installed = findInstalled(deps, module)
  if (!installed) return { status: 'none', reasons: [`no installed package provides ${module}`] }
  if (!installed.fromIndex) return { status: 'refuse', installed, reasons: [`${installed.name} wasn't installed from a package index`] }
  const other = otherSources(requirements)
  if (other) return { status: 'refuse', installed, reasons: [`requirements.txt uses ${other}, so packages may not come from PyPI`] }
  if (!new RegExp(`^\\s*${installed.name.replace(/[-_.]+/g, '[-_.]+')}\\b`, 'im').test(requirements))
    return { status: 'refuse', installed, reasons: [`${installed.name} isn't listed in requirements.txt`] }
  const releases = await registry.releases(installed.name)
  const candidate = pickCandidate(releases, installed.version)
  if (!candidate) return { status: 'none', installed, reasons: ['no newer release with a wheel for this Python'] }
  const oldRelease = releases.find((r) => r.version === installed.version)
  const oldFile = oldRelease?.files.find((f) => f.filename.endsWith('.whl') && compatibleWheel(f.filename)) ?? oldRelease?.files[0]
  const [oldPublisher, newPublisher] = await Promise.all([
    oldFile ? registry.publisher(installed.name, installed.version, oldFile.filename) : Promise.resolve(null),
    registry.publisher(installed.name, candidate.release.version, candidate.file.filename)
  ])
  const [oldClosure, newClosure] = await Promise.all([registry.closure(installed.name, installed.version), registry.closure(installed.name, candidate.release.version)])
  const a = new Set(oldClosure.map(normalise))
  const b = new Set(newClosure.map(normalise))
  const added = [...b].filter((x) => !a.has(x))
  const dropped = [...a].filter((x) => !b.has(x))
  if (added.length || dropped.length)
    return { status: 'refuse', installed, candidate, reasons: [`it changes the packages it needs (${[...added.map((x) => `+${x}`), ...dropped.map((x) => `-${x}`)].join(', ')})`] }
  const unmet = await registry.unmet(installed.name, candidate.release.version, deps)
  if (unmet.length) return { status: 'refuse', installed, candidate, reasons: [`it needs newer versions of packages it uses (${unmet.join(', ')})`] }
  const readyAt = candidate.file.uploadedAt + requiredAge(oldPublisher, newPublisher)
  if (now < readyAt) return { status: 'offer', installed, candidate, readyAt, reasons: [`${candidate.release.version} is too new to install by itself`] }
  return { status: 'install', installed, candidate, readyAt, reasons: [] }
}

function walk(root: string): string[] {
  const out: string[] = []
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '__pycache__') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) visit(full)
      else out.push(relative(root, full).split(sep).join('/'))
    }
  }
  if (existsSync(root)) visit(root)
  return out
}

/** Capability imports in the given top-level packages/modules of a folder. */
async function importsIn(root: string, tops: string[]): Promise<string[]> {
  const found = new Set<string>()
  for (const top of tops) {
    const dir = join(root, top)
    if (existsSync(dir) && statSync(dir).isDirectory()) for (const i of await capabilityImports(dir)) found.add(i)
    else if (existsSync(`${dir}.py`)) {
      const tmp = mkdtempSync(join(tmpdir(), 'llamarun-imports-'))
      try {
        cpSync(`${dir}.py`, join(tmp, `${top}.py`))
        for (const i of await capabilityImports(tmp)) found.add(i)
      } finally {
        rmSync(tmp, { recursive: true, force: true })
      }
    }
  }
  return [...found]
}

/**
 * Installs the candidate into a staging folder and compares it with the installed release.
 * Returns the staging folder (to copy into .deps) or the reasons it's refused.
 */
export async function stageWheel(registry: Registry, deps: string, plan: UpgradePlan): Promise<{ staging: string; reasons: string[] }> {
  const { installed, candidate } = plan
  if (!installed || !candidate) throw new Error('nothing to stage')
  const staging = mkdtempSync(join(tmpdir(), 'llamarun-wheel-'))
  try {
    return { staging, reasons: await stageInto(staging, registry, deps, installed, candidate) }
  } catch (err) {
    rmSync(staging, { recursive: true, force: true })
    throw err
  }
}

/** Installs the candidate into `staging`; returns why it can't replace the installed release, if anything. */
async function stageInto(staging: string, registry: Registry, deps: string, installed: Installed, candidate: NonNullable<UpgradePlan['candidate']>): Promise<string[]> {
  await registry.installWheel(installed.name, candidate.release.version, candidate.file, staging)
  const files = walk(staging)
  const distInfo = files.map((f) => f.split('/')[0]).find((d) => d.endsWith('.dist-info'))
  const read = (f: string): string => (distInfo && existsSync(join(staging, distInfo, f)) ? readFileSync(join(staging, distInfo, f), 'utf8') : '')
  const top = read('top_level.txt').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const newTops = top.length ? top : [...new Set(files.map((f) => f.split('/')[0].replace(/\.py$/, '')).filter((f) => !f.endsWith('.dist-info')))]
  const name = /^Name:\s*(.+)$/m.exec(read('METADATA'))?.[1].trim()
  const reasons: string[] = []
  if (!name || normalise(name) !== normalise(installed.name)) reasons.push(`the wheel is a different distribution (${name ?? 'unnamed'})`)
  reasons.push(
    ...wheelDiff(
      { files: installed.files, entryPoints: installed.entryPoints, imports: await importsIn(deps, installed.topLevel) },
      { files, entryPoints: entryPointsOf(read('entry_points.txt')), imports: await importsIn(staging, newTops) }
    )
  )
  return reasons
}

/** Swaps the installed release's files in .deps for the staged ones (the caller has backed the folder up). */
export function replacePackage(deps: string, installed: Installed, staging: string): void {
  const root = resolve(deps)
  for (const rel of installed.files) {
    const full = resolve(root, rel)
    if (full.startsWith(root + sep)) rmSync(full, { force: true })
  }
  rmSync(join(root, installed.distInfo), { recursive: true, force: true })
  for (const top of installed.topLevel) {
    const dir = join(root, top)
    if (existsSync(dir) && statSync(dir).isDirectory() && !walk(dir).some((f) => !f.endsWith('.pyc'))) rmSync(dir, { recursive: true, force: true })
  }
  cpSync(staging, root, { recursive: true })
}

/** Points a pinned requirement at the new release (name==old → name==new); other lines stay. */
export function repin(requirements: string, name: string, version: string): string {
  const pattern = new RegExp(`^(\\s*${name.replace(/[-_.]+/g, '[-_.]+')}\\s*==\\s*)[^\\s;#]+`, 'im')
  return requirements.replace(pattern, `$1${version}`)
}

/** Whether the failure can be tried again to prove an upgrade (a read-only tool with its arguments kept). */
export async function canRetry(
  p: Pick<PluginInfo, 'folder'>,
  failure: Pick<PluginHealthEvent, 'part' | 'args' | 'caller' | 'allowed'>
): Promise<{ tool: string; args: Record<string, unknown>; caller?: 'user' | 'model'; allowed?: string[] } | null> {
  const tool = failure.part?.startsWith('tool ') ? failure.part.slice(5) : null
  if (!tool || !failure.args) return null
  // Tried again as the call it was: the model's (or the user's), with what the user allowed for it.
  return (await isReadOnlyTool(p.folder, tool)) ? { tool, args: failure.args, caller: failure.caller, allowed: failure.allowed } : null
}

// ---------------------------------------------------------------- PyPI

function pip(args: string[], cwd: string): Promise<string> {
  return new Promise((done, fail) => {
    // --isolated: no pip.ini or PIP_* variables, so the index is PyPI's and nothing else.
    const proc = spawn(pythonExecutable(), ['-I', '-m', 'pip', '--isolated', '--disable-pip-version-check', '--no-input', ...args], { cwd, windowsHide: true })
    let out = ''
    let err = ''
    proc.stdout.on('data', (d) => (out += d))
    proc.stderr.on('data', (d) => (err += d))
    proc.on('error', fail)
    proc.on('close', (code) => (code === 0 ? done(out) : fail(new Error(err.trim().split('\n').slice(-3).join('\n') || `pip exited with ${code}`))))
  })
}

const PYPI = 'https://pypi.org'

/** Reads pip's dry-run report and says which of the candidate's requirements the packages in a folder don't meet: a wrong version, or missing altogether. */
export const UNMET_SCRIPT = String.raw`
import json, re, sys
from importlib.metadata import distributions
from pip._vendor.packaging.requirements import Requirement
norm = lambda n: re.sub(r"[-_.]+", "-", n).lower()
report, deps, project = sys.argv[1], sys.argv[2], norm(sys.argv[3])
have = {norm(d.metadata["Name"]): d.version for d in distributions(path=[deps]) if d.metadata["Name"]}
items = json.load(open(report, encoding="utf-8"))["install"]
cand = next((i for i in items if norm(i["metadata"]["name"]) == project), None)
out = []
for text in (cand or {}).get("metadata", {}).get("requires_dist") or []:
    req = Requirement(text)
    if req.marker is not None and not req.marker.evaluate({"extra": ""}):
        continue
    version = have.get(norm(req.name))
    if version is None:
        out.append(f"{req.name}{req.specifier} (missing)")
    elif req.specifier and not req.specifier.contains(version, prereleases=True):
        out.append(f"{req.name}{req.specifier} (has {version})")
print(json.dumps(out))
`

export const pypi: Registry = {
  async releases(project) {
    const res = await fetch(`${PYPI}/pypi/${encodeURIComponent(project)}/json`)
    if (!res.ok) throw new Error(`PyPI: ${res.status}`)
    const data = (await res.json()) as { releases: Record<string, { filename: string; url: string; digests: { sha256: string }; upload_time_iso_8601: string; yanked: boolean }[]> }
    return Object.entries(data.releases).map(([version, files]) => ({
      version,
      files: files.map((f) => ({ filename: f.filename, url: f.url, sha256: f.digests.sha256, uploadedAt: Date.parse(f.upload_time_iso_8601), yanked: !!f.yanked }))
    }))
  },
  async publisher(project, version, filename) {
    const res = await fetch(`${PYPI}/integrity/${encodeURIComponent(project)}/${encodeURIComponent(version)}/${encodeURIComponent(filename)}/provenance`, {
      headers: { Accept: 'application/vnd.pypi.integrity.v1+json' }
    })
    if (!res.ok) return null
    const data = (await res.json()) as { attestation_bundles?: { publisher?: { kind?: string; repository?: string; workflow?: string } }[] }
    const p = data.attestation_bundles?.[0]?.publisher
    return p?.kind && p.repository ? { kind: p.kind, repository: p.repository, workflow: p.workflow ?? '' } : null
  },
  async closure(project, version) {
    const tmp = mkdtempSync(join(tmpdir(), 'llamarun-closure-'))
    try {
      const report = join(tmp, 'report.json')
      await pip(['install', '--dry-run', '--quiet', '--ignore-installed', '--only-binary', ':all:', '--index-url', `${PYPI}/simple`, '--target', join(tmp, 't'), '--report', report, `${project}==${version}`], tmp)
      const data = JSON.parse(readFileSync(report, 'utf8')) as { install: { metadata: { name: string } }[] }
      return data.install.map((i) => normalise(i.metadata.name))
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  },
  async unmet(project, version, deps) {
    const tmp = mkdtempSync(join(tmpdir(), 'llamarun-unmet-'))
    try {
      const report = join(tmp, 'report.json')
      await pip(['install', '--dry-run', '--quiet', '--ignore-installed', '--no-deps', '--only-binary', ':all:', '--index-url', `${PYPI}/simple`, '--target', join(tmp, 't'), '--report', report, `${project}==${version}`], tmp)
      const script = join(tmp, 'unmet.py')
      writeFileSync(script, UNMET_SCRIPT)
      const out = await new Promise<string>((done, fail) => {
        const proc = spawn(pythonExecutable(), ['-I', script, report, deps, project], { cwd: tmp, windowsHide: true })
        let text = ''
        let err = ''
        proc.stdout.on('data', (d) => (text += d))
        proc.stderr.on('data', (d) => (err += d))
        proc.on('error', fail)
        proc.on('close', (code) => (code === 0 ? done(text) : fail(new Error(err.trim().split('\n').slice(-2).join('\n') || `exit ${code}`))))
      })
      return JSON.parse(out) as string[]
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  },
  async installWheel(project, version, file, target) {
    const tmp = mkdtempSync(join(tmpdir(), 'llamarun-req-'))
    try {
      const req = join(tmp, 'requirements.txt')
      writeFileSync(req, `${project}==${version} --hash=sha256:${file.sha256}\n`)
      mkdirSync(target, { recursive: true })
      await pip(['install', '--only-binary', ':all:', '--no-deps', '--require-hashes', '--index-url', `${PYPI}/simple`, '--target', target, '-r', req], tmp)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
}
