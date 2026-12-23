import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { cp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import type { SkillInfo } from '@shared/types'
import { writeJson } from '../jsonFile'
import { installRequirements, putInPlace } from '../plugins/install'
import { runProgram, runPython } from '../python'
import { parseFrontMatter } from './frontMatter'
import { describeSource, resolveSource, type SkillSource } from './source'
import { SKILL_META, skillsDir, skillStore, type SkillMeta } from './store'

const MAX_DOWNLOAD_BYTES = 80 * 1024 * 1024
const SKIP = new Set(['.git', 'node_modules', '__pycache__', '.venv'])

async function download(url: string, file: string, headers: Record<string, string> = {}): Promise<void> {
  const res = await fetch(url, { headers: { 'User-Agent': 'LlamaRun', ...headers }, redirect: 'follow' })
  if (res.status === 404) throw new Error(`Not found: ${url}. Is it public?`)
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}) for ${url}`)
  if (Number(res.headers.get('content-length') ?? 0) > MAX_DOWNLOAD_BYTES) throw new Error('That download is too large')
  const bytes = Buffer.from(await res.arrayBuffer())
  if (bytes.length > MAX_DOWNLOAD_BYTES) throw new Error('That download is too large')
  writeFileSync(file, bytes)
}

/** Unzips with the bundled Python, as plugin installs do. */
const unzip = (zip: string, out: string): Promise<string> => runPython(['-s', '-m', 'zipfile', '-e', zip, out])

/** Folders under `root` that hold a SKILL.md (a skill's own subfolders are not searched). */
export function findSkillFolders(root: string, depth = 0): string[] {
  if (existsSync(join(root, 'SKILL.md'))) return [root]
  if (depth > 6) return []
  return readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !SKIP.has(e.name))
    .flatMap((e) => findSkillFolders(join(root, e.name), depth + 1))
}

function skillIdFor(folder: string): string {
  const { data } = parseFrontMatter(readFileSync(join(folder, 'SKILL.md'), 'utf8'))
  const name = (data.name || basename(folder)).toLowerCase()
  return name.replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'skill'
}

/** Puts the source's files in `out` and returns the folder to search for skills. */
export async function fetchSource(source: SkillSource, tmp: string): Promise<string> {
  const out = join(tmp, 'src')
  mkdirSync(out, { recursive: true })
  switch (source.kind) {
    case 'folder':
      return resolve(source.path)
    case 'zip-file':
      await unzip(source.path, out)
      return out
    case 'zip-url': {
      const zip = join(tmp, 'skill.zip')
      await download(source.url, zip)
      await unzip(zip, out)
      return out
    }
    case 'skill-md': {
      const res = await fetch(source.url, { headers: { 'User-Agent': 'LlamaRun' } })
      if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}) for ${source.url}`)
      const dir = join(out, 'skill')
      mkdirSync(dir)
      writeFileSync(join(dir, 'SKILL.md'), await res.text())
      return out
    }
    case 'github': {
      const archive = join(tmp, 'repo.tar.gz')
      const ref = source.ref ? `/${encodeURIComponent(source.ref)}` : ''
      await download(`https://api.github.com/repos/${source.owner}/${source.repo}/tarball${ref}`, archive, {
        Accept: 'application/vnd.github+json'
      })
      // Loaded here, not at launch: only installing a skill from an archive needs it.
      const { x: extractTar } = await import('tar')
      await extractTar({ file: archive, cwd: out, strip: 1 })
      return join(out, source.path)
    }
    case 'git': {
      try {
        await runProgram('git', ['clone', '--depth', '1', ...(source.ref ? ['--branch', source.ref] : []), source.url, out], { env: { GIT_TERMINAL_PROMPT: '0' } })
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new Error('Installing from this site needs Git. Install Git for Windows, or use “Install with AI”.')
        }
        throw err
      }
      return join(out, source.path)
    }
  }
}

/**
 * Installs every skill found at `input` (a link, a .zip or a folder) into
 * Skills/<name>, replacing older copies. A skill's requirements.txt is
 * installed (prebuilt wheels only) into its .deps folder.
 */
export async function installSkills(input: string): Promise<SkillInfo[]> {
  const source = resolveSource(input, {
    isDir: (p) => existsSync(p) && statSync(p).isDirectory(),
    isFile: (p) => existsSync(p) && statSync(p).isFile()
  })
  const tmp = mkdtempSync(join(tmpdir(), 'llamarun-skill-'))
  try {
    const base = resolve(await fetchSource(source, tmp))
    if (!existsSync(base)) throw new Error('That folder is not in the download')
    const found = findSkillFolders(base)
    if (!found.length) {
      throw new Error('No SKILL.md found there. If its README explains how to set it up, use “Install with AI”.')
    }
    const installed: string[] = []
    mkdirSync(skillsDir(), { recursive: true })
    for (const folder of found) {
      const id = skillIdFor(folder)
      const dest = resolve(skillsDir(), id)
      if (!dest.startsWith(resolve(skillsDir()) + sep)) continue
      // Put together beside the installed skills, so a failed copy leaves the old version as it was
      // (and a skill can be installed again from its own folder).
      const staging = mkdtempSync(join(dirname(skillsDir()), '.llamarun-skill-'))
      try {
        const staged = join(staging, id)
        await cp(folder, staged, { recursive: true, filter: (p) => p === folder || !SKIP.has(basename(p)) })
        const meta: SkillMeta = { source: describeSource(source), installedAt: Date.now() }
        try {
          await installRequirements(staged)
        } catch (err) {
          meta.requirementsError = (err as Error).message
        }
        writeJson(join(staged, SKILL_META), meta)
        await putInPlace(staged, dest)
        installed.push(id)
      } finally {
        await rm(staging, { recursive: true, force: true })
      }
    }
    skillStore.changed()
    return skillStore.list().filter((s) => installed.includes(s.id))
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}
