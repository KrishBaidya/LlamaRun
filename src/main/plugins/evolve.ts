import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, delimiter, dirname, extname, join, relative, resolve, sep } from 'node:path'
import type { PluginInfo } from '@shared/types'
import { isNewer } from '@shared/semver'
import { askApproval } from '../assistant/approval'
import { pythonExecutable, sdkDir, userDataPath } from '../paths'
import { clearHealth, describeHealth } from './health'
import { pluginHost } from './host'
import { installRequirements } from './install'
import { readManifest } from './manifest'
import { backupVersion, replaceFolder, setOrigin, versionFolder } from './versions'

/**
 * Plugins that improve themselves: the model reads a plugin's code and its health log
 * (plugin_source), then proposes a new version (plugin_evolve). Llama Run stages the
 * change in a copy, bumps the patch version, checks it compiles and passes its own tests,
 * and shows the user the diff. Nothing changes until they apply it; the version it
 * replaces is kept, and put back at once if the new one doesn't load.
 */

const SKIP = new Set(['__pycache__', '.deps', '.git', '.venv', 'node_modules'])
const TEXT = /\.(py|pyi|json|md|txt|toml|cfg|ini|ya?ml|tsx?|jsx?|css|html?)$/i
const MAX_SOURCE_CHARS = 150_000
const MAX_FILE_CHARS = 200_000
const MAX_FILES = 40
const MAX_DIFF_CHARS = 60_000
const CHECK_TIMEOUT_MS = 120_000
/** A new version that crashes this soon after starting counts as not loading. */
const SETTLE_MS = 1500

const safe = (s: string): string => s.replace(/[^A-Za-z0-9_.-]/g, '_')
const norm = (rel: string): string => rel.replace(/\\/g, '/').replace(/^\.\//, '')

export function findPlugin(name: string): PluginInfo {
  const key = name.trim().toLowerCase()
  const plugin = pluginHost.list.find((p) => p.id.toLowerCase() === key || p.name.toLowerCase() === key)
  if (!plugin) throw new Error(`No plugin called "${name}". Installed: ${pluginHost.list.map((p) => `${p.name} (${p.id})`).join(', ') || 'none'}`)
  return plugin
}

function walk(root: string): string[] {
  const out: string[] = []
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(entry.name)) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) visit(full)
      else out.push(relative(root, full).split(sep).join('/'))
    }
  }
  visit(root)
  return out.sort((a, b) => (a === 'plugin.json' ? -1 : b === 'plugin.json' ? 1 : a.localeCompare(b)))
}

/** The plugin as the model reads it before changing it: where it stands, its failures, and its files. */
export function pluginSource(name: string): string {
  const p = findPlugin(name)
  const lines = [
    `# Plugin: ${p.name} (${p.id}) ${p.version}`,
    `Folder: ${p.folder}`,
    `State: ${p.state}${p.error ? ` (${p.error})` : ''}`,
    `SDK: ${p.sdkVersion} · permissions asked: ${p.permissions.join(', ') || 'none'} · granted: ${p.granted.join(', ') || 'none'}`,
    p.linked ? 'Linked for development: plugin_evolve leaves it alone. Change its source folder instead.' : '',
    '',
    '## Recent failures (this version)',
    describeHealth(p.id, p.version),
    '',
    '## Files'
  ]
  let budget = MAX_SOURCE_CHARS
  const others: string[] = []
  for (const rel of walk(p.folder)) {
    const full = join(p.folder, rel)
    const size = statSync(full).size
    if (!TEXT.test(rel) || size > budget) {
      others.push(`${rel} (${size.toLocaleString()} bytes)`)
      continue
    }
    const text = readFileSync(full, 'utf8')
    budget -= text.length
    lines.push(`### ${rel}`, '```' + (extname(rel).slice(1) || 'text'), text.replace(/\s+$/, ''), '```')
  }
  if (others.length) lines.push('', 'Not shown (binary, or past the length limit):', ...others.map((o) => `- ${o}`))
  return lines.filter((l, i) => l !== '' || lines[i - 1] !== '').join('\n')
}

export function bumpPatch(version: string): string {
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(version.trim())
  return m ? `${m[1]}.${m[2]}.${Number(m[3] ?? 0) + 1}` : '0.0.1'
}

/** A unified diff of two texts, three lines of context around each change. */
export function unifiedDiff(before: string, after: string, context = 3): string {
  const a = before.split('\n')
  const b = after.split('\n')
  if (a.length * b.length > 2_500_000) return `@@ too long to compare line by line: ${a.length} → ${b.length} lines @@`
  // Longest common subsequence, then walk it into -, + and unchanged lines.
  const n = a.length
  const m = b.length
  const lcs = new Uint32Array((n + 1) * (m + 1))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i * (m + 1) + j] = a[i] === b[j] ? lcs[(i + 1) * (m + 1) + j + 1] + 1 : Math.max(lcs[(i + 1) * (m + 1) + j], lcs[i * (m + 1) + j + 1])
  const ops: { op: ' ' | '-' | '+'; text: string; ai: number; bi: number }[] = []
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) ops.push({ op: ' ', text: a[i], ai: i++, bi: j++ })
    else if (i < n && (j === m || lcs[(i + 1) * (m + 1) + j] >= lcs[i * (m + 1) + j + 1])) ops.push({ op: '-', text: a[i], ai: i++, bi: j })
    else ops.push({ op: '+', text: b[j], ai: i, bi: j++ })
  }
  const out: string[] = []
  let k = 0
  while (k < ops.length) {
    if (ops[k].op === ' ') {
      k++
      continue
    }
    // One hunk: from `context` lines before this change to `context` after the last change
    // that follows within 2×context unchanged lines.
    const start = Math.max(0, k - context)
    let last = k
    for (let j = k + 1; j < ops.length && j - last <= context * 2; j++) if (ops[j].op !== ' ') last = j
    const end = Math.min(ops.length, last + context + 1)
    const hunk = ops.slice(start, end)
    const aCount = hunk.filter((o) => o.op !== '+').length
    const bCount = hunk.filter((o) => o.op !== '-').length
    out.push(`@@ -${hunk[0].ai + 1},${aCount} +${hunk[0].bi + 1},${bCount} @@`, ...hunk.map((o) => `${o.op}${o.text}`))
    k = end
  }
  return out.join('\n')
}

function run(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null; output: string }> {
  return new Promise((done) => {
    const proc = spawn(pythonExecutable(), args, { cwd, env, windowsHide: true })
    let output = ''
    const timer = setTimeout(() => {
      output += `\n(stopped after ${CHECK_TIMEOUT_MS / 1000} s)`
      proc.kill()
    }, CHECK_TIMEOUT_MS)
    proc.stdout.on('data', (d) => (output += d))
    proc.stderr.on('data', (d) => (output += d))
    proc.on('error', (err) => {
      clearTimeout(timer)
      done({ code: -1, output: err.message })
    })
    proc.on('close', (code) => {
      clearTimeout(timer)
      done({ code, output: output.trim().slice(-6000) })
    })
  })
}

/** Compiles every Python file, then runs the plugin's own tests (tests/test_*.py) when it has some. */
async function checkStaged(staging: string, installed: string): Promise<{ ok: boolean; summary: string; output: string }> {
  const env = {
    ...process.env,
    PYTHONPATH: [staging, join(installed, '.deps'), sdkDir()].join(delimiter),
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    PYTHONNOUSERSITE: '1',
    PYTHONDONTWRITEBYTECODE: '1'
  }
  const compiled = await run(['-s', '-c', 'import ast,pathlib,sys\nfor f in pathlib.Path(".").rglob("*.py"):\n    ast.parse(f.read_text(encoding="utf-8"), str(f))'], staging, env)
  if (compiled.code !== 0) return { ok: false, summary: 'doesn’t compile', output: compiled.output }
  const tests = join(staging, 'tests')
  if (!existsSync(tests) || !readdirSync(tests).some((f) => /^test.*\.py$/.test(f))) return { ok: true, summary: 'Compiles. It has no tests of its own.', output: '' }
  const tested = await run(['-s', '-m', 'unittest', 'discover', '-s', 'tests', '-t', '.'], staging, env)
  if (tested.code !== 0) return { ok: false, summary: 'its tests fail', output: tested.output }
  const count = /Ran (\d+) tests?/.exec(tested.output)?.[1]
  return { ok: true, summary: `Compiles, and its ${count ? `${count} ` : ''}tests pass.`, output: tested.output }
}

export interface EvolveArgs {
  plugin: string
  goal: string
  /** Relative path -> the file's complete new contents. */
  files: Record<string, string>
  remove?: string[]
}

interface Change {
  rel: string
  before: string | null
  after: string | null
}

function review(p: PluginInfo, args: EvolveArgs, version: string, changes: Change[], added: string[], removed: string[], checks: string): string {
  const parts = [`**${args.goal.trim()}**`, '', `${p.name} ${p.version} → ${version}. ${checks}`]
  if (added.length) parts.push('', `It would ask for new permissions: **${added.join(', ')}**. They stay off until you turn them on in Settings › Plugins.`)
  if (removed.length) parts.push('', `It no longer asks for: ${removed.join(', ')}.`)
  let budget = MAX_DIFF_CHARS
  for (const c of changes) {
    const title = c.before === null ? `${c.rel} (new)` : c.after === null ? `${c.rel} (deleted)` : c.rel
    const diff = c.after === null ? `-${(c.before ?? '').split('\n').length} lines` : c.before === null ? c.after.split('\n').map((l) => `+${l}`).join('\n') : unifiedDiff(c.before, c.after)
    const shown = diff.length > budget ? `${diff.slice(0, Math.max(0, budget))}\n… (cut short)` : diff
    budget -= shown.length
    parts.push('', `#### ${title}`, '```diff', shown, '```')
  }
  return parts.join('\n')
}

const failed = (info: PluginInfo | undefined): boolean => !info || info.state === 'error' || info.state === 'crashed'

/** Stages, checks and (once the user applies it) installs a new version the model wrote. Returns what happened, for the model. */
export async function evolvePlugin(args: EvolveArgs, chatId?: string): Promise<string> {
  const p = findPlugin(args.plugin)
  if (p.linked) throw new Error(`${p.name} is linked for development from ${p.folder}: change its files there instead.`)
  if (!args.goal?.trim()) throw new Error('Say what the change is for (goal): the user sees it with the diff.')
  const entries = Object.entries(args.files ?? {})
  const remove = (args.remove ?? []).map(String)
  if (!entries.length && !remove.length) throw new Error('Give the new contents of at least one file (files), or files to delete (remove).')
  if (entries.length + remove.length > MAX_FILES) throw new Error(`Change at most ${MAX_FILES} files at a time.`)
  const before = readManifest(p.folder)

  mkdirSync(userDataPath('PluginStaging'), { recursive: true })
  const staging = mkdtempSync(join(userDataPath('PluginStaging'), `${safe(p.id)}-`))
  try {
    cpSync(p.folder, staging, { recursive: true, filter: (src) => !SKIP.has(basename(src)) })
    const inside = (rel: string): string => {
      const full = resolve(staging, rel)
      if (!full.startsWith(staging + sep) || rel.split(/[\\/]/).some((part) => SKIP.has(part) || part === '..')) throw new Error(`${rel} isn't a path inside the plugin`)
      return full
    }
    const changes: Change[] = []
    for (const [rel, content] of entries) {
      if (typeof content !== 'string') throw new Error(`files["${rel}"] must be the file's text`)
      if (content.length > MAX_FILE_CHARS) throw new Error(`${rel} is too long (${content.length.toLocaleString()} characters)`)
      const full = inside(rel)
      const old = existsSync(full) ? readFileSync(full, 'utf8') : null
      if (old === content) continue
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, content)
      changes.push({ rel: norm(rel), before: old, after: content })
    }
    for (const rel of remove) {
      const full = inside(rel)
      if (!existsSync(full) || norm(rel) === 'plugin.json') continue
      changes.push({ rel: norm(rel), before: readFileSync(full, 'utf8'), after: null })
      rmSync(full, { force: true })
    }
    if (!changes.length) return 'Nothing changed: those files already have that content.'

    // A new patch version, unless the model already chose a higher one.
    const manifestPath = join(staging, 'plugin.json')
    const raw = JSON.parse(readFileSync(manifestPath, 'utf8').replace(/^﻿/, '')) as Record<string, unknown>
    const proposed = typeof raw.version === 'string' ? raw.version : before.version
    const version = isNewer(proposed, before.version) ? proposed : bumpPatch(before.version)
    raw.version = version
    writeFileSync(manifestPath, `${JSON.stringify(raw, null, 2)}\n`)
    const after = readManifest(staging)
    if (after.module !== before.module) throw new Error(`Keep "entry.module" as "${before.module}": the plugin's saved data is filed under it.`)

    const checks = await checkStaged(staging, p.folder)
    if (!checks.ok) return `The new version ${checks.summary}, so nothing was changed. Fix it and call plugin_evolve again.\n\n${checks.output}`

    const added = after.permissions.filter((x) => !before.permissions.includes(x))
    const removed = before.permissions.filter((x) => !after.permissions.includes(x))
    const answer = await askApproval(chatId, {
      kind: 'change',
      title: `Update ${p.name} to ${version}?`,
      command: '',
      detail: review(p, args, version, changes, added, removed, checks.summary),
      alwaysLabel: ''
    })
    if (answer === 'deny') return 'The user chose not to apply this change, so the plugin is as it was. Ask them what they would like instead.'

    const requirementsChanged = changes.some((c) => c.rel === 'requirements.txt')
    const previous = before.version
    let info = await pluginHost.swap(p.id, async () => {
      backupVersion(p.id, p.folder)
      replaceFolder(p.folder, staging)
      if (requirementsChanged) await installRequirements(p.folder)
    })
    if (!failed(info)) {
      await new Promise((r) => setTimeout(r, SETTLE_MS))
      info = pluginHost.list.find((x) => x.id === p.id)
    }
    if (failed(info)) {
      const why = info?.error ?? info?.state ?? 'it disappeared'
      await pluginHost.swap(p.id, async () => {
        replaceFolder(p.folder, versionFolder(p.id, previous))
        if (requirementsChanged) await installRequirements(p.folder)
      })
      return `Version ${version} didn't load (${why}), so ${previous} was put back automatically. Read the error, fix it and call plugin_evolve again.`
    }
    setOrigin(p.id, { version, evolved: { at: Date.now(), goal: args.goal.trim() } })
    clearHealth(p.id)
    return [
      `Applied: ${p.name} is now ${version} (${info!.state}).`,
      added.length ? `It asks for ${added.join(', ')}, which stays off until the user turns it on in Settings > Plugins > ${p.name}.` : '',
      `Version ${previous} is kept: Settings > Plugins > ${p.name} > Earlier versions puts it back.`
    ]
      .filter(Boolean)
      .join(' ')
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

/** Puts a kept version back (Settings › Plugins › a plugin › Earlier versions). */
export async function rollbackPlugin(id: string, version: string): Promise<PluginInfo | undefined> {
  const p = findPlugin(id)
  if (p.linked) throw new Error(`${p.name} is linked for development: its source folder is the only copy.`)
  // A copy first: keeping the current version may prune the oldest kept one, which could be this.
  mkdirSync(userDataPath('PluginStaging'), { recursive: true })
  const staging = mkdtempSync(join(userDataPath('PluginStaging'), `${safe(p.id)}-`))
  try {
    cpSync(versionFolder(p.id, version), staging, { recursive: true })
    return await pluginHost.swap(p.id, async () => {
      backupVersion(p.id, p.folder)
      replaceFolder(p.folder, staging)
      await installRequirements(p.folder)
      setOrigin(p.id, { version })
    })
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}
