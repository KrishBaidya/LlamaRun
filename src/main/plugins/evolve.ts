import { spawn } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import type { PluginInfo } from '@shared/types'
import { isNewer } from '@shared/semver'
import { askApproval } from '../assistant/approval'
import { isCloudModel } from '../llm/models'
import { pythonExecutable, userDataPath } from '../paths'
import { randomUUID } from 'node:crypto'
import { checkChange } from './changeCheck'
import { armVersion, type ReachEntry } from './reach'
import { clearHealth, describeHealth } from './health'
import { pluginHost } from './host'
import { installRequirements } from './install'
import { readManifest } from './manifest'
import { backupVersion, hasDeps, replaceFolder, setOrigin, versionFolder } from './versions'

/**
 * Plugins that improve themselves: the model reads a plugin's code and its health log
 * (plugin_source), then proposes a new version (plugin_evolve), or Llama Run writes a repair
 * on its own (selfRepair.ts). Llama Run stages the change in a copy, bumps the patch version,
 * checks it parses and runs the static change check (running none of it). A change that
 * passes the check and was written from a clean context applies at once, with one line in
 * chat and Undo; anything else asks (in chat) or waits in the plugin's Fix list (in the
 * background). The version it replaces is kept, and put back at once if the new one doesn't load.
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
      // Links (and junctions) are skipped: what they point at isn't the plugin's, and mustn't be read for the model.
      if (SKIP.has(entry.name) || entry.isSymbolicLink()) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (entry.isFile()) out.push(relative(root, full).split(sep).join('/'))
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
  // Too big to compare quickly on the main process: every old line out and every new one in, so nothing is hidden.
  if (a.length * b.length > 1_000_000) return [`@@ -1,${a.length} +1,${b.length} @@`, ...a.map((l) => `-${l}`), ...b.map((l) => `+${l}`)].join('\n')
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

/**
 * Checks every Python file parses. Nothing the model wrote runs before the user approves it:
 * parsing doesn't execute code, and isolated mode (-I) keeps a planted ast.py or pathlib.py in
 * the staged folder (the working directory) from being imported instead of the standard library.
 * Once applied, the plugin runs in its sandbox with only the permissions it was granted.
 */
async function checkStaged(staging: string): Promise<{ ok: boolean; summary: string; output: string }> {
  const env = { SYSTEMROOT: process.env.SYSTEMROOT ?? '', PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' }
  const compiled = await run(['-I', '-c', 'import ast,pathlib\nfor f in pathlib.Path(".").rglob("*.py"):\n    ast.parse(f.read_text(encoding="utf-8"), str(f))'], staging, env)
  if (compiled.code !== 0) return { ok: false, summary: 'doesn’t compile', output: compiled.output }
  return { ok: true, summary: 'It compiles. Nothing it does has run yet: it runs in its sandbox once you apply it.', output: '' }
}

export interface EvolveArgs {
  plugin: string
  goal: string
  /** Relative path -> the file's complete new contents. */
  files: Record<string, string>
  remove?: string[]
  /**
   * chat: the chat's model asked (the default); auto: Llama Run's own repair, which never shows a
   * card; you: the user started it from the plugin's Fix list.
   */
  mode?: 'chat' | 'auto' | 'you'
  /** auto: everything the repair was written from can be trusted. */
  cleanContext?: boolean
  /** auto: written by a cloud model, so only narrow edits apply on their own. */
  narrow?: boolean
  /** auto: the failures it repairs, watched after it applies (probation). */
  signatureKeys?: string[]
  /** auto: a read-only tool call that failed, tried again once the fix is in. */
  rerun?: { tool: string; args: Record<string, unknown>; caller?: 'user' | 'model'; allowed?: string[] }
  /** you: what the user's OK lets the new version reach (from the Fix list or the one prompt). */
  allow?: ReachEntry[]
  /** How the chat line says it: "fixed" (a failure) or "changed" (an improvement). */
  verb?: 'fixed' | 'changed'
  /** auto: a whole new version Plugin Creator rebuilt from the plugin's requirements. */
  regenerate?: boolean
  /** The version the files were written against (a fix waiting in the plugin's Fix list): another version isn't overwritten with them. */
  baseVersion?: string
}

/** The plugin changed (an update, another fix) between reading it and replacing it: nothing was replaced. */
class MovedOn extends Error {}

interface Change {
  rel: string
  before: string | null
  after: string | null
}

/**
 * The card the user approves: every line that changes. Null when that is more than the card shows
 * (MAX_DIFF_CHARS): the user is never asked to approve code they can't see, so such a change has to
 * come in smaller pieces. Diffs stop being computed as soon as the card is full.
 */
function review(p: PluginInfo, args: EvolveArgs, version: string, changes: Change[], added: string[], removed: string[], checks: string): string | null {
  const parts = [`**${args.goal.trim()}**`, '', `${p.name} ${p.version} → ${version}. ${checks}`]
  if (added.length) parts.push('', `It would ask for new permissions: **${added.join(', ')}**. They stay off until you turn them on in Settings › Plugins.`)
  if (removed.length) parts.push('', `It no longer asks for: ${removed.join(', ')}.`)
  let budget = MAX_DIFF_CHARS
  for (const c of changes) {
    const title = c.before === null ? `${c.rel} (new)` : c.after === null ? `${c.rel} (deleted)` : c.rel
    const diff = changeDiff(c)
    if (diff.length > budget) return null
    budget -= diff.length
    parts.push('', `#### ${title}`, '```diff', diff, '```')
  }
  return parts.join('\n')
}

function changeDiff(c: Change): string {
  return c.after === null ? `-${(c.before ?? '').split('\n').length} lines` : c.before === null ? c.after.split('\n').map((l) => `+${l}`).join('\n') : unifiedDiff(c.before, c.after)
}

/** The diff of every changed file, for the Fix list: all of it, since Apply installs all of it. */
function diffOf(changes: Change[]): string {
  return changes.map((c) => `--- ${c.rel}\n` + (c.after === null ? `(deleted)` : changeDiff(c))).join('\n')
}

/** A tool's text reply that is a real result, not nothing. */
const isResult = (text: string | undefined): boolean => !!text?.trim() && !/^(null|None|\{\}|\[\]|""|'')$/.test(text.trim())

const failed = (info: PluginInfo | undefined): boolean => !info || info.state === 'error' || info.state === 'crashed'

/** Stages, checks and (once the user applies it) installs a new version the model wrote. Returns what happened, for the model. */
export async function evolvePlugin(args: EvolveArgs, chatId?: string, signal?: AbortSignal): Promise<string> {
  const p = findPlugin(args.plugin)
  if (p.linked) throw new Error(`${p.name} is linked for development from ${p.folder}: change its files there instead.`)
  if (!args.goal?.trim()) throw new Error('Say what the change is for (goal): the user sees it with the diff.')
  const entries = Object.entries(args.files ?? {})
  const remove = (args.remove ?? []).map(String)
  if (!entries.length && !remove.length) throw new Error('Give the new contents of at least one file (files), or files to delete (remove).')
  if (entries.length + remove.length > MAX_FILES) throw new Error(`Change at most ${MAX_FILES} files at a time.`)
  const before = readManifest(p.folder)
  if (args.baseVersion && before.version !== args.baseVersion) {
    throw new Error(`This change was written for ${p.name} ${args.baseVersion}, and it's ${before.version} now, so it wasn't applied: its files would replace the newer code. Dismiss it; Llama Run writes a new one if it's still needed.`)
  }

  mkdirSync(userDataPath('PluginStaging'), { recursive: true })
  const staging = mkdtempSync(join(userDataPath('PluginStaging'), `${safe(p.id)}-`))
  try {
    // No links in the copy: writing through one would change a file outside the plugin.
    cpSync(p.folder, staging, { recursive: true, filter: (src) => !SKIP.has(basename(src)) && !lstatSync(src).isSymbolicLink() })
    const realStaging = realpathSync(staging)
    const inside = (rel: string): string => {
      const full = resolve(staging, rel)
      if (!full.startsWith(staging + sep) || rel.split(/[\\/]/).some((part) => SKIP.has(part) || part === '..')) throw new Error(`${rel} isn't a path inside the plugin`)
      // What's already there must really be inside the copy too, and the file itself not a link.
      let at = dirname(full)
      while (!existsSync(at)) at = dirname(at)
      if (!(realpathSync(at) + sep).startsWith(realStaging + sep) || (existsSync(full) && lstatSync(full).isSymbolicLink())) throw new Error(`${rel} isn't a path inside the plugin`)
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

    const checks = await checkStaged(staging)
    if (!checks.ok) return `The new version ${checks.summary}, so nothing was changed. Fix it and call plugin_evolve again.\n\n${checks.output}`

    const added = after.permissions.filter((x) => !before.permissions.includes(x))
    const removed = before.permissions.filter((x) => !after.permissions.includes(x))
    const mode = args.mode ?? 'chat'
    const { chatIsClean, isEligible, addFix, repairChat } = await import('./selfRepair')
    // What the change would add: a new kind of power, somewhere new to reach, a new permission.
    // Code a cloud model wrote goes in by itself only when the edit is narrow, whether Llama Run asked for it (auto) or a chat did.
    const chat = mode === 'chat' && chatId ? repairChat()?.get(chatId) : null
    const narrow = mode === 'auto' ? args.narrow === true : mode === 'chat' && !!chat && isCloudModel(chat.model)
    const flags = mode === 'you' ? [] : (await checkChange(p.folder, staging, narrow)).flags
    if (added.length) flags.push(`asks for new permissions: ${added.join(', ')}`)
    const clean = mode === 'auto' ? args.cleanContext === true : mode === 'chat' && chatIsClean(chat ?? null)
    let onItsOwn = mode === 'you' || (isEligible(p) && clean && !flags.length)
    if (!onItsOwn && mode === 'auto') {
      addFix(p.id, {
        id: randomUUID(),
        at: Date.now(),
        version: before.version,
        what: args.goal.trim(),
        reasons: flags.length ? flags : ['it was written from something Llama Run can’t vouch for'],
        diff: diffOf(changes),
        files: Object.fromEntries(entries),
        remove
      })
      return `Waiting in ${p.name}'s Fix list for the user: ${flags.join('; ') || 'context not clean'}.`
    }
    // A change that goes in without anyone reviewing it (Llama Run's own, or a clean chat's) must pass the
    // test cases the plugin ships (the installed version's, so a change can't weaken them) and the tests
    // mined from its own successful calls, run with the installed plugin's packages.
    if (onItsOwn && mode !== 'you') {
      const { minedTests, runMinedTests } = await import('./minedTests')
      const { declaredTests } = await import('./declaredCases')
      const tests = [...declaredTests(p.folder), ...(await minedTests(p.id, p.folder))]
      const { pluginSettings, tunableDefaults } = await import('./ui/settingsForms')
      const run = tests.length
        ? await runMinedTests(staging, tests, p.granted, { ...pluginSettings.values(p.id), ...pluginSettings.effective(p.id, after.tunables) }, join(p.folder, '.deps'), {
            defaults: tunableDefaults(after.tunables),
            declared: before.permissions
          })
        : { passed: 0, failed: [] }
      if (run.failed.length) {
        const { recordGateFailure } = await import('./ledger')
        recordGateFailure(p.id, args.signatureKeys?.[0] ?? args.goal.trim())
        const reasons = run.failed.map((f) => `${f.tool}: ${f.why}`)
        if (mode === 'auto') {
          addFix(p.id, { id: randomUUID(), at: Date.now(), version: before.version, what: args.goal.trim(), reasons, diff: diffOf(changes), files: Object.fromEntries(entries), remove })
          return `Waiting in ${p.name}'s Fix list for the user: it fails ${run.failed.length} of ${tests.length} checks (${reasons.join('; ')}).`
        }
        // In a chat: the user sees the change and why it didn't go in by itself.
        onItsOwn = false
        flags.push(`it fails ${run.failed.length} of ${tests.length} checks (${reasons.join('; ')})`)
      }
    }
    if (!onItsOwn) {
      const card = review(p, args, version, changes, added, removed, checks.summary)
      if (card === null) return `This change is too big to show the user in full, so nothing was changed. Split it into smaller plugin_evolve calls (a few files, or a part of a file, at a time).`
      const why = flags.length && isEligible(p) ? `\n\nWhy you're asked: ${flags.join('; ')}.` : ''
      const answer = await askApproval(chatId, {
        kind: 'change',
        title: `Update ${p.name} to ${version}?`,
        command: '',
        detail: card + why,
        alwaysLabel: ''
      }, signal)
      if (answer === 'deny') return 'The user chose not to apply this change, so the plugin is as it was. Ask them what they would like instead.'
    }

    const requirementsChanged = changes.some((c) => c.rel === 'requirements.txt')
    const previous = before.version
    // The new version is watched for its whole life: the first time it reaches past what the old one could, it's stopped.
    await armVersion(p.id, version, previous, p.folder, args.allow ?? [])
    const putBack = (): Promise<PluginInfo | undefined> =>
      pluginHost.swap(p.id, async () => {
        await replaceFolder(p.folder, versionFolder(p.id, previous))
        if (requirementsChanged) await installRequirements(p.folder)
      })
    let info: PluginInfo | undefined
    let installError: string | undefined
    let kept = false
    try {
      info = await pluginHost.swap(p.id, async () => {
        // Still the version the copy was made from: an update that landed meanwhile isn't overwritten.
        if (readManifest(p.folder).version !== before.version) throw new MovedOn(`${p.name} changed to ${readManifest(p.folder).version} while this change was being checked, so it wasn't applied.`)
        await backupVersion(p.id, p.folder)
        kept = true
        await replaceFolder(p.folder, staging)
        if (requirementsChanged) await installRequirements(p.folder)
      })
    } catch (err) {
      if (err instanceof MovedOn) throw err
      if (!kept) throw new Error(`${p.name} ${previous} couldn't be saved to go back to (${(err as Error).message}), so nothing was changed.`)
      // Its packages didn't install (say): the version it replaced comes back below.
      installError = (err as Error).message
    }
    if (!installError && !failed(info)) {
      await new Promise((r) => setTimeout(r, SETTLE_MS))
      info = pluginHost.list.find((x) => x.id === p.id)
    }
    if (installError || failed(info)) {
      const why = installError ?? info?.error ?? info?.state ?? 'it disappeared'
      await putBack()
      return `Version ${version} didn't load (${why}), so ${previous} was put back automatically. Read the error, fix it and call plugin_evolve again.`
    }
    setOrigin(p.id, { version, evolved: { at: Date.now(), goal: args.goal.trim() } })
    if (args.rerun) {
      // The call that failed, again: it has to work now and return something.
      const ok = await pluginHost
        .callModelTool(args.rerun.tool, args.rerun.args, undefined, { caller: args.rerun.caller, allowed: args.rerun.allowed })
        .then((r) => !r.isError && (r.content as { type?: string; text?: string }[]).some((c) => c.type !== 'text' || isResult(c.text)))
        .catch(() => false)
      if (!ok) {
        await putBack()
        setOrigin(p.id, { version: previous })
        return `Version ${version} loaded but ${args.rerun.tool} still didn't return a result, so ${previous} was put back.`
      }
    }
    clearHealth(p.id)
    const { recordChange, startProbation } = await import('./selfRepair')
    const what = args.goal.trim()
    recordChange(p.id, { at: Date.now(), version, previous, what, by: mode })
    // The ledger: the user's own words for a change they asked for in chat, and how much the plugin has been patched.
    const { recordAsk, recordPatch, recordRegenerated } = await import('./ledger')
    if (mode === 'chat' && chatId) {
      const lastTyped = [...(repairChat()?.get(chatId)?.messages ?? [])].reverse().find((m) => m.role === 'user' && !m.via && !m.hook && !m.skill && !m.attachments?.length)
      if (lastTyped) recordAsk(p.id, lastTyped.content, chatId)
    }
    if (args.regenerate) recordRegenerated(p.id, changes.reduce((n, c) => n + (c.after ?? '').split('\n').length, 0))
    const changedLines = changes.reduce((n, c) => n + (c.before === null || c.after === null ? (c.before ?? c.after ?? '').split('\n').length : unifiedDiff(c.before, c.after).split('\n').filter((l) => /^[+-]/.test(l)).length), 0)
    const totalLines = changes.reduce((n, c) => n + (c.before ?? '').split('\n').length, 0)
    if (!args.regenerate) recordPatch(p.id, changedLines, totalLines)
    if (args.signatureKeys?.length) startProbation(p.id, version, previous, args.signatureKeys)
    if (onItsOwn) repairChat()?.postRepair(mode === 'chat' ? (chatId ?? null) : null, { pluginId: p.id, plugin: p.name, version, previous, what, verb: args.verb ?? (mode === 'auto' ? 'fixed' : 'changed') })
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
      await backupVersion(p.id, p.folder)
      await replaceFolder(p.folder, staging)
      // A kept copy with its packages brings them back as they were; otherwise they're installed again.
      if (!hasDeps(staging)) await installRequirements(p.folder)
      setOrigin(p.id, { version })
      // A store plugin put back to an earlier store release syncs as that release, not the one it replaced.
      const { markFromStore, storePlugins } = await import('./storeOrigin')
      if (storePlugins()[p.id]) markFromStore(p.id, version)
    })
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}
