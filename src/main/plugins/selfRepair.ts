import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import type { Chat, ChatMessage, FailureSignature, PluginChange, PluginFix, PluginHealthEvent, PluginInfo, PluginRepairState, PluginUpgradeOffer } from '@shared/types'
import type { Registry } from './libraryUpgrade'
import { readJson, writeJson } from '../jsonFile'
import { userDataPath } from '../paths'
import { settings } from '../settings'
import { applyLineEdits, codeViews, isReadOnlyTool, type CodeView, type LineEdit } from './changeCheck'
import { FAILING_AFTER, healthOf, onFailure, reduceExceptionMessage, reduceMessage, signatureFromText, signatureKey } from './health'
import { pluginHost } from './host'
import { describeReach, type ReachEntry } from './reach'
import { asksAbout, ledgerOf, recordRemark, recordRequirement, recordSignal, shouldRegenerate } from './ledger'
import type { PluginManifest, Tunable } from './manifest'
import { numberLines, passingFailure, remarkAnswer, remarkCheckPrompt, remarkMark, REMARK_CHECK_SYSTEM, repairCacheKey, retryDue, windowOf, withinShown, WINDOW_FROM_CHARS, WINDOW_MAX_SHARE } from './repairCost'

/**
 * Llama Run repairs AI-built plugins by itself, in the open: a one-line note in chat with Undo,
 * and the plugin page's Changes and Fix lists.
 *
 * It changes a plugin's code on its own only when everything the model read to write the change
 * can be trusted: the plugin's code with comments, docstrings and long strings taken out, its
 * tests, the user's own typed words, and the failure cut down to its exception type, the frames
 * in the plugin's own files and a message of letters, digits and _ (at most 40). The change must
 * also pass the static check (changeCheck.ts). Anything else waits in the plugin's Fix list.
 *
 * A repair that applied is on probation: if the failure it was for comes back, the version
 * before it is put back.
 *
 * What it costs is kept down (repairCost.ts): failures of the network or a service get no model call,
 * long code is shown as the failing functions, the code comes first under one cache key per version, a
 * failure isn't tried again until something changed, and a small model says whether remarks ask for a
 * change before the user's model writes one. None of that skips a check.
 */

const DAY_MS = 24 * 60 * 60_000
const PROBATION_MS = 7 * DAY_MS
/** Repairs Llama Run starts on its own per day, across all plugins (the background budget). */
const MAX_REPAIRS_PER_DAY = 6
const MAX_REPAIRS_PER_PLUGIN_PER_DAY = 2
const MAX_CHANGES = 30
const MAX_FIXES = 10
const MAX_CODE_CHARS = 120_000
const SWEEP_DELAY_MS = 90_000
const TRIGGER_DELAY_MS = 5_000
const SKIP = new Set(['__pycache__', '.deps', '.git', '.venv', 'node_modules'])

export interface StoredFix extends PluginFix {
  files: Record<string, string>
  remove: string[]
  /** What applying it lets the changed version reach (the user's OK covers it). */
  allow?: ReachEntry[]
}

interface Probation {
  version: string
  previous: string
  keys: string[]
  at: number
}

interface StoredOffer extends PluginUpgradeOffer {
  /** The top-level module the failure was in. */
  module: string
}

interface RepairStore {
  enabled?: boolean
  /** "Keep this plugin on this computer": its repairs, changes and rebuilds run on a local model only. */
  local?: boolean
  /** When each autonomous setting was last moved (failures before that don't count again). */
  moved?: Record<string, number>
  changes: PluginChange[]
  fixes: StoredFix[]
  upgrades?: StoredOffer[]
  /** Signature keys (per version) and when they were tried: again only once the user asked for something since. */
  tried: Record<string, number>
  probation?: Probation
  /** Remarks the small model said ask for no change, so they aren't checked again while they count. */
  wordsChecked?: { mark: string; at: number }[]
}

interface Global {
  sweptAt?: number
  day?: { date: string; count: number; perPlugin: Record<string, number> }
}

/** How self-repair reaches chats (the chat service registers itself; nothing here imports it). */
export interface RepairChat {
  get(chatId: string): Chat | null
  /** A chat whose reply is being written right now (the user is there to be asked), if any. */
  runningChatId(): string | null
  postRepair(chatId: string | null, repair: NonNullable<ChatMessage['repair']>): void
  markRepairUndone(pluginId: string, version: string): void
}
let chats: RepairChat | null = null
export function registerRepairChat(c: RepairChat | null): void {
  chats = c
}
export function repairChat(): RepairChat | null {
  return chats
}

const safe = (id: string): string => id.replace(/[^A-Za-z0-9_.-]/g, '_')
const storePath = (id: string): string => userDataPath('PluginRepairs', `${safe(id)}.json`)
const globalPath = (): string => userDataPath('PluginRepairs', '_state.json')

function load(id: string): RepairStore {
  const s = readJson<Partial<RepairStore> | null>(storePath(id), null)
  return { changes: [], fixes: [], tried: {}, ...(s ?? {}) }
}

function save(id: string, store: RepairStore): void {
  store.changes = store.changes.slice(-MAX_CHANGES)
  store.fixes = store.fixes.slice(-MAX_FIXES)
  writeJson(storePath(id), store)
}

/** Loads, edits and saves in one step: with an await in between, what changed meanwhile would be undone. */
function update<T>(id: string, edit: (store: RepairStore) => T): T {
  const store = load(id)
  const result = edit(store)
  save(id, store)
  return result
}

function bundledIds(): Set<string> {
  return new Set(readJson<string[]>(userDataPath('bundled-plugins.json'), []))
}

/** AI-built plugins Llama Run may change: made by Plugin Creator, not bundled with the app, not linked for development. */
export function isEligible(p: Pick<PluginInfo, 'id' | 'author' | 'linked'>): boolean {
  return !p.linked && /plugin creator/i.test(p.author ?? '') && !bundledIds().has(p.id)
}

/** Settings Llama Run may move by itself (declared autonomous in plugin.json), for any plugin it may touch at all. */
function autonomousTunables(id: string): [string, Tunable][] {
  return Object.entries(pluginHost.manifestOf(id)?.tunables ?? {}).filter(([, t]) => t.autonomous)
}

export function repairState(p: PluginInfo): PluginRepairState {
  const s = load(p.id)
  // Code changes only for AI-built plugins; declared settings for any plugin that isn't linked.
  const eligible = isEligible(p) || (!p.linked && autonomousTunables(p.id).length > 0)
  return {
    enabled: eligible && s.enabled !== false,
    eligible,
    local: s.local === true,
    changes: [...s.changes].reverse(),
    fixes: [...s.fixes].reverse().map(({ files: _f, remove: _r, allow: _a, ...fix }) => fix),
    upgrades: (s.upgrades ?? []).map(({ module: _m, ...offer }) => offer)
  }
}

export function setRepairEnabled(id: string, enabled: boolean): void {
  update(id, (s) => (s.enabled = enabled))
}

export function setRepairLocal(id: string, local: boolean): void {
  update(id, (s) => {
    if (local) s.local = true
    else delete s.local
  })
}

/**
 * The model a repair of this plugin runs on: the selected one, or, with "Keep this plugin on this
 * computer" on and a cloud model selected, a local one (the chats' own first). Null when there's none.
 */
async function modelFor(id: string, chats: (string | undefined)[] = []): Promise<string | null> {
  const model = settings.get('selectedModel')
  if (!load(id).local || !model || !(await isCloud(model))) return model
  return (await localModel(chats)) ?? null
}

const KEPT_LOCAL = 'it is kept on this computer, and no local model is installed'

export function recordChange(id: string, change: PluginChange): void {
  update(id, (s) => {
    s.changes.push(change)
    // A fix written for an older version no longer applies.
    s.fixes = s.fixes.filter((f) => f.version === change.version || f.version === change.previous)
  })
}

export function addFix(id: string, fix: StoredFix): void {
  update(id, (s) => (s.fixes = [...s.fixes.filter((f) => f.what !== fix.what), fix]))
}

export function peekFix(id: string, fixId: string): StoredFix | undefined {
  return load(id).fixes.find((f) => f.id === fixId)
}

export function takeFix(id: string, fixId: string): StoredFix | undefined {
  return update(id, (s) => {
    const fix = s.fixes.find((f) => f.id === fixId)
    s.fixes = s.fixes.filter((f) => f.id !== fixId)
    return fix
  })
}

export function startProbation(id: string, version: string, previous: string, keys: string[], now = Date.now()): void {
  if (keys.length) update(id, (s) => (s.probation = { version, previous, keys, at: now }))
}

function markUndone(id: string, version: string, why: 'you' | 'recurred' | 'reach'): void {
  update(id, (s) => {
    const change = s.changes.findLast((c) => c.version === version && !c.undone)
    if (change) change.undone = why
    if (s.probation?.version === version) delete s.probation
  })
}

/** Undo from the chat line or the Changes list: the version before the change comes back. */
export async function undoChange(id: string, version: string): Promise<void> {
  const change = load(id).changes.findLast((c) => c.version === version && !c.undone && !c.note)
  if (!change) throw new Error(`No change to ${version} to undo`)
  const { setting } = change
  if (setting) {
    // A setting Llama Run moved goes back to what it was.
    await pluginHost.saveSettings(id, { [setting.key]: setting.from })
    update(id, (s) => {
      const moved = s.changes.find((c) => c.at === change.at && c.setting?.key === setting.key)
      if (moved) moved.undone = 'you'
    })
  } else {
    const { rollbackPlugin } = await import('./evolve')
    await rollbackPlugin(id, change.previous)
    markUndone(id, version, 'you')
  }
  chats?.markRepairUndone(id, version)
}

// ---------------------------------------------------------------- declared settings

const fmt = (v: number | boolean): string => (typeof v === 'number' ? String(Math.round(v * 100) / 100) : v ? 'on' : 'off')

/**
 * A failure an autonomous setting is declared for (its `raise_on`): once it has happened
 * FAILING_AFTER times since the setting last moved, the setting goes up a step (never past `max`),
 * with one line in chat and Undo. Returns true when a setting covers this failure, so no code repair
 * is started for it.
 */
export async function moveTunable(id: string, version: string, event: PluginHealthEvent, now = Date.now()): Promise<boolean> {
  const sig = event.signature
  if (!sig) return false
  const entry = autonomousTunables(id).find(([, t]) => t.raiseOn.includes(sig.type))
  if (!entry) return false
  const p = pluginHost.list.find((x) => x.id === id)
  const store = load(id)
  if (!p || p.linked || store.enabled === false) return true
  const [key, t] = entry
  const since = store.moved?.[key] ?? 0
  const matching = (healthOf(id)?.events ?? []).filter((e) => e.at > since && now - e.at < DAY_MS && e.signature && t.raiseOn.includes(e.signature.type)).length
  if (matching < FAILING_AFTER) return true
  const from = pluginHost.tunableValue(id, key)
  if (typeof from !== 'number' || from >= t.max!) return true
  const to = Math.min(t.max!, t.type === 'integer' ? Math.round(from + t.step!) : from + t.step!)
  // Marked before the wait: a second failure arriving meanwhile doesn't move it another step.
  update(id, (s) => (s.moved = { ...s.moved, [key]: now }))
  await pluginHost.saveSettings(id, { [key]: to })
  const what = `${t.label.replace(/^./, (c) => c.toLowerCase())}: ${fmt(from)} → ${fmt(to)}`
  recordChange(id, { at: now, version, previous: version, what, by: 'auto', setting: { key, from, to } })
  chats?.postRepair(null, { pluginId: id, plugin: p.name, version, previous: version, what, verb: 'changed' })
  return true
}

// ---------------------------------------------------------------- updates

/**
 * After an update or a bundled refresh: what Llama Run (or the user) changed in the old version.
 *
 * - Code changes Llama Run made don't come along. A change the user asked for in their own words is
 *   grown again from those words on the new version (if Llama Run may change it); the rest show as
 *   "not carried over".
 * - A setting whose new default is the user's value is "built in since <version>" (and follows the
 *   default from now on). Where the publisher changed a default the user had changed, the new default
 *   wins and the user's value goes dormant, unless their own words asked for it: then it comes back.
 */
export async function carryOver(id: string, before: PluginManifest, after: PluginManifest, now = Date.now()): Promise<void> {
  const { pluginSettings } = await import('./ui/settingsForms')
  const s = load(id)
  const p = pluginHost.list.find((x) => x.id === id)
  const regrow: { words: string; chat?: string }[] = []
  for (const c of s.changes) {
    if (c.undone || c.note || c.setting) continue
    c.undone = 'update'
    const asked = asksAbout(id, [c.what])
    if (asked.length && p && isEligible(p)) regrow.push({ words: asked[0].text, chat: asked[0].chatId })
  }
  const saved = pluginSettings.values(id)
  const unset: string[] = []
  for (const [key, t] of Object.entries(after.tunables)) {
    if (!(key in saved)) continue
    const value = saved[key]
    const oldDefault = before.tunables[key]?.default
    if (JSON.stringify(value) === JSON.stringify(t.default)) {
      unset.push(key)
      s.changes.push({ at: now, version: after.version, previous: before.version, what: `${t.label} ${fmt(t.default)} is built in since ${after.version}`, by: 'you', note: true })
    } else if (oldDefault !== undefined && JSON.stringify(oldDefault) !== JSON.stringify(t.default)) {
      // Their own words asked for this value (they name the setting and the value).
      const words = asksAbout(id, [key, t.label]).filter((a) => new RegExp(`(^|[^0-9.])${fmt(value as number | boolean).replace('.', '\\.')}([^0-9.]|$)`).test(a.text))
      if (words.length) {
        s.changes.push({ at: now, version: after.version, previous: before.version, what: `kept ${t.label.toLowerCase()} at ${fmt(value as number | boolean)}, as you asked`, by: 'you', note: true })
      } else {
        unset.push(key)
        s.changes.push({ at: now, version: after.version, previous: before.version, what: `${t.label} ${fmt(value as number | boolean)} not carried over: ${after.version} uses ${fmt(t.default)}`, by: 'you', note: true, undone: 'update' })
      }
    }
  }
  save(id, s)
  if (unset.length) await pluginHost.unsetSettings(id, unset)
  for (const { words, chat } of regrow) void improveFromWords(id, words, [chat]).catch(() => undefined)
}

// ---------------------------------------------------------------- what the repairer reads

/** Is everything in a chat something the user typed or Llama Run itself wrote (no pastes from files, web pages, voice or plugins)? */
export function chatIsClean(chat: Chat | null | undefined): boolean {
  if (!chat || chat.compaction) return false
  const ownTools = new Set(['plugin_source', 'plugin_evolve'])
  return chat.messages.every(
    (m) =>
      !m.attachments?.length &&
      !m.via &&
      !m.from &&
      !m.hook &&
      !m.skill &&
      (m.role !== 'user' || !m.prompt || m.prompt === m.content) &&
      (m.tools ?? []).every((t) => ownTools.has(t.name))
  )
}

/** Field names in a failure that the code itself uses (never data values or module names). */
export function fieldPaths(sig: FailureSignature | undefined, code: string): string[] {
  if (!sig || !/KeyError|AttributeError|IndexError|TypeError|ValidationError/.test(sig.type)) return []
  const words = sig.message.split('_').length > 1 ? [sig.message, ...sig.message.split('_')] : [sig.message]
  const used = new Set(code.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [])
  return [...new Set(words.filter((w) => w.length > 1 && used.has(w) && !/^(object|has|no|attribute|not|the|for|and|str|int|NoneType)$/.test(w)))].slice(0, 5)
}

function pythonFiles(folder: string): string[] {
  const out: string[] = []
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(entry.name)) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (entry.name.endsWith('.py')) out.push(full)
    }
  }
  if (existsSync(folder)) visit(folder)
  return out.sort()
}

export interface RepairContext {
  prompt: string
  /** Everything in it is something Llama Run may act on by itself. */
  clean: boolean
  views: Record<string, CodeView>
  /** Cut down to the failing functions: the lines a reply may change, per file (absent: any line). */
  editable?: Record<string, [number, number][]>
}

export const REPAIR_SYSTEM = `You repair a Python plugin for Llama Run, a desktop assistant. You see its code with comments removed; ⟦sN⟧ in quotes stands for a string you can't see. Keep every ⟦sN⟧ token exactly as it is when you rewrite lines that contain one.

Fix the failure with the smallest change that makes the failing part work: no new features, no new imports of modules that run programs, use the network, call native code or the registry, no new files or folders, and never hide the error with a broad except or an empty fallback.

Reply with only a JSON object:
{"what": "a few plain words on what the fix does, starting lowercase, e.g. reads the new reply format", "edits": [{"file": "path/as/shown.py", "from": 12, "to": 13, "code": "the new lines"}]}
"from" and "to" are the first and last line replaced (inclusive), numbered as shown. To insert before line N without replacing, use "from": N, "to": N-1. "code" replaces those lines exactly, with its indentation. If you can't tell how to fix it, reply {"what": "", "edits": []}.`

/**
 * The repair context: built only from trusted pieces (see the top of this file). The code comes first
 * and the failure or the user's words last, so repairs of the same version share a prefix the provider
 * can cache. Long code is cut down to the failing functions (windowOf) unless `full`.
 */
export async function buildRepairContext(
  p: PluginInfo,
  failure: { part?: string; signature?: FailureSignature },
  typed?: string,
  opts: { full?: boolean } = {}
): Promise<RepairContext> {
  const files = pythonFiles(p.folder)
  const views = await codeViews(files)
  const sig = failure.signature
  const relOf = (full: string): string => relative(p.folder, full).split(sep).join('/')
  const frameFiles = new Set((sig?.frames ?? []).map((f) => f.file.replace(/\\/g, '/')))
  const size = files.reduce((n, f) => n + (views[f]?.view.length ?? 0), 0)
  const windowed = !opts.full && files.some((f) => frameFiles.has(relOf(f))) && size >= WINDOW_FROM_CHARS
  let code = ''
  const blocks: string[] = []
  const editable: Record<string, [number, number][]> = {}
  let budget = MAX_CODE_CHARS
  for (const full of files) {
    const v = views[full]
    if (!v) continue
    const rel = relOf(full)
    const lines = v.view.split('\n')
    let shown = numberLines(lines)
    if (windowed) {
      const w = windowOf(lines, (sig?.frames ?? []).filter((f) => f.file.replace(/\\/g, '/') === rel).map((f) => f.line))
      if (!frameFiles.has(rel)) shown = w.text
      else if (w.text.length < shown.length * WINDOW_MAX_SHARE) {
        shown = w.text
        editable[full] = w.ranges
      } else editable[full] = [[1, lines.length]]
    }
    if (shown.length > budget) continue
    budget -= shown.length
    code += `\n${v.view}`
    blocks.push(`### ${rel}`, '```', shown, '```')
  }
  const lines: string[] = [`Plugin: ${reduceMessage(p.name)} (${p.id}) ${p.version}`, '']
  lines.push(
    windowed
      ? 'Files (line numbers are the real ones): the top of each file, the functions the failure passed through, and an outline of the rest, with ⋮ for lines not shown. Change only lines shown in full: outline lines are there for context.'
      : 'Files (line numbers are the real ones):',
    ...blocks
  )
  if (typed?.trim()) lines.push('', 'What the user asked for, in their words:', typed.trim().slice(0, 2000))
  if (sig || failure.part) {
    lines.push('', 'The failure:')
    if (failure.part) lines.push(`- in: ${failure.part}`)
    if (sig) {
      lines.push(`- exception: ${sig.type}${sig.message ? ` (message, letters and digits only: ${sig.message})` : ''}`)
      for (const f of sig.frames) lines.push(`- at ${f.file}:${f.line} in ${f.function}`)
    }
    const fields = fieldPaths(sig, code)
    if (fields.length) lines.push(`- field names involved: ${fields.join(', ')}`)
  }
  return { prompt: lines.join('\n'), clean: true, views, ...(windowed ? { editable } : {}) }
}

/** Every edit of the reply is on lines the context showed in full. */
export function editsWithinShown(context: RepairContext, folder: string, reply: RepairReply): boolean {
  return withinShown(context.editable, (file) => join(folder, ...file.replace(/\\/g, '/').replace(/^\.\//, '').split('/')), reply.edits)
}

export interface RepairReply {
  what: string
  edits: (LineEdit & { file: string })[]
}

export function parseRepairReply(reply: string): RepairReply | null {
  const start = reply.indexOf('{')
  const end = reply.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const raw = JSON.parse(reply.slice(start, end + 1)) as { what?: unknown; edits?: unknown }
    const what = String(raw.what ?? '')
      .replace(/[\r\n`*_#<>[\]]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 90)
    const edits = Array.isArray(raw.edits)
      ? (raw.edits as Record<string, unknown>[]).map((e) => ({ file: String(e.file ?? ''), from: Number(e.from), to: Number(e.to), code: String(e.code ?? '') }))
      : []
    return { what, edits }
  } catch {
    return null
  }
}

/** The new contents of each file the reply changes. Throws when an edit can't be placed exactly. */
export function filesFromReply(folder: string, views: Record<string, CodeView>, reply: RepairReply, read: (path: string) => string): Record<string, string> {
  const byFile = new Map<string, LineEdit[]>()
  for (const e of reply.edits) {
    const rel = e.file.replace(/\\/g, '/').replace(/^\.\//, '')
    byFile.set(rel, [...(byFile.get(rel) ?? []), e])
  }
  const out: Record<string, string> = {}
  for (const [rel, edits] of byFile) {
    const full = join(folder, ...rel.split('/'))
    const view = views[full]
    if (!view) throw new Error(`${rel} isn't one of the files shown`)
    out[rel] = applyLineEdits(read(full), view, edits)
  }
  return out
}

// ---------------------------------------------------------------- when it runs

let generateFn: ((prompt: string, model: string, system: string) => Promise<string>) | null = null
/** Tests: replaces the model. */
export function setRepairModel(fn: ((prompt: string, model: string, system: string) => Promise<string>) | null): void {
  generateFn = fn
}

async function writeRepair(prompt: string, model: string, system = REPAIR_SYSTEM, cacheKey?: string, thinking?: 'off'): Promise<string> {
  if (generateFn) return generateFn(prompt, model, system)
  const { generate } = await import('../llm')
  return generate(prompt, { model, system, source: 'plugin-repair', ...(cacheKey ? { cacheKey } : {}), ...(thinking ? { thinking } : {}) })
}

export const IMPROVE_SYSTEM = REPAIR_SYSTEM.replace(
  'Fix the failure with the smallest change that makes the failing part work: no new features,',
  'Make the change the user asked for, in their words, with the smallest change that does it: nothing they didn\'t ask for,'
)

/**
 * A change grown from the user's own typed words (a repeated ask, remarks that passed the threshold,
 * or an ask an update didn't carry over). The words and the stripped code are all the model reads, so
 * it applies by itself when the checks pass, as one line in chat with Undo.
 */
export async function improveFromWords(id: string, words: string, chats: (string | undefined)[] = [undefined]): Promise<RepairOutcome> {
  const p = pluginHost.list.find((x) => x.id === id)
  if (!p) return { status: 'skipped', detail: 'not installed' }
  if (!isEligible(p) || load(id).enabled === false) return { status: 'skipped', detail: 'not one Llama Run changes' }
  if (running.has(id)) return { status: 'skipped', detail: 'a repair is already running' }
  // Claimed before anything is awaited, so a second ask meanwhile can't start a second change.
  running.add(id)
  try {
    const kept = load(id).local ? await modelFor(id, chats) : undefined
    if (kept === null) return { status: 'skipped', detail: KEPT_LOCAL }
    const route = kept !== undefined ? { model: kept } : await modelForWords(chats)
    if (route === null) return { status: 'skipped', detail: 'the words are from a chat kept on this computer, and no local model answered it' }
    const { model, distill } = route
    if (!model && !generateFn) return { status: 'skipped', detail: 'no model' }
    if (!spend(id)) return { status: 'skipped', detail: 'daily limit' }
    // Words from a chat kept on this computer reach a cloud model only as the request its local model wrote from them.
    const asked = distill ? (await writeRepair(words, distill, DISTILL_SYSTEM)).trim().slice(0, 600) : words
    if (!asked) return { status: 'failed', detail: 'the local model wrote no request' }
    const context = await buildRepairContext(p, {}, asked)
    const reply = parseRepairReply(await writeRepair(context.prompt, model, IMPROVE_SYSTEM, repairCacheKey(p)))
    if (!reply?.edits.length || !reply.what) return { status: 'failed', detail: 'no change written' }
    const files = filesFromReply(p.folder, context.views, reply, (f) => readFileSync(f, 'utf8'))
    const { evolvePlugin } = await import('./evolve')
    const result = await evolvePlugin({ plugin: id, goal: reply.what, files, mode: 'auto', cleanContext: true, narrow: await isCloud(model), verb: 'changed' })
    return { status: result.startsWith('Applied') ? 'applied' : result.startsWith('Waiting') ? 'waiting' : 'failed', detail: result }
  } catch (err) {
    return { status: 'failed', detail: (err as Error).message }
  } finally {
    running.delete(id)
  }
}

let cloudTest: ((model: string) => boolean) | null = null
/** Tests: which model names count as cloud models (with setRepairModel, none do). */
export function setCloudModels(fn: ((model: string) => boolean) | null): void {
  cloudTest = fn
}

async function cloudCheck(): Promise<(model: string) => boolean> {
  if (cloudTest) return cloudTest
  if (generateFn) return () => false
  return (await import('../llm')).isCloudModel
}

async function isCloud(model: string): Promise<boolean> {
  return (await cloudCheck())(model)
}

/** How a local model turns words from a chat kept on this computer into a request a cloud model may read. */
export const DISTILL_SYSTEM = [
  'You turn what a user said about one of their plugins into a short change request for the developer who fixes it.',
  'Say only what the plugin should do differently.',
  'Leave out names, places, numbers, dates, file names, addresses, messages and anything else personal: describe them in general terms instead ("a contact name", "a file").',
  'Reply with the request alone, at most three sentences.'
].join(' ')

/** The same for a list of asks: one request per line. */
export const DISTILL_LIST_SYSTEM = DISTILL_SYSTEM.replace('Reply with the request alone, at most three sentences.', 'Reply with one line per change, starting with "- ", and nothing else.')

/**
 * The model that makes the change: always the selected one. When it's a cloud model and a chat the words
 * came from never left this computer (only local models answered it, or it's gone, or it isn't known),
 * that chat's own local model first writes the request from them (distill), so the cloud reads what to
 * change and never the words. Null when there's no local model to do that: the words stay here.
 */
async function modelForWords(chats: (string | undefined)[]): Promise<{ model: string; distill?: string } | null> {
  const model = settings.get('selectedModel')
  if (!model || !(await isCloud(model))) return { model }
  const [{ chatStore }, { chatWentToCloud }, isCloudModel] = await Promise.all([import('../chats/store'), import('@shared/chatSync'), cloudCheck()])
  const local = chats.map((id) => (id ? chatStore.get(id) : undefined)).filter((c) => !c || !chatWentToCloud(c, isCloudModel))
  if (!local.length) return { model }
  const own = local
    .flatMap((c) => (c ? [...c.messages].reverse() : []))
    .find((m) => m.role === 'assistant' && m.model && !isCloudModel(m.model))?.model
  return local.every((c) => c) && own ? { model, distill: own } : null
}

function today(): string {
  return new Date().toISOString().slice(0, 10)
}

function spend(id: string): boolean {
  const g = readJson<Global>(globalPath(), {})
  const day = g.day?.date === today() ? g.day : { date: today(), count: 0, perPlugin: {} }
  if (day.count >= MAX_REPAIRS_PER_DAY || (day.perPlugin[id] ?? 0) >= MAX_REPAIRS_PER_PLUGIN_PER_DAY) return false
  day.count++
  day.perPlugin[id] = (day.perPlugin[id] ?? 0) + 1
  writeJson(globalPath(), { ...g, day })
  return true
}

/** Plugins being repaired or changed: one at a time each, claimed before the first await and let go when it ends. */
const running = new Set<string>()

export interface RepairOutcome {
  status: 'applied' | 'waiting' | 'skipped' | 'failed'
  detail: string
}

/** One repair of one failure, with no one asked unless the change has to wait. */
export async function repairPlugin(id: string, failure: PluginHealthEvent): Promise<RepairOutcome> {
  const p = pluginHost.list.find((x) => x.id === id)
  if (!p) return { status: 'skipped', detail: 'not installed' }
  if (!isEligible(p) || load(id).enabled === false) return { status: 'skipped', detail: 'not one Llama Run changes' }
  const sig = failure.signature ?? signatureFromText(failure.message, p.folder) ?? { type: 'Error', frames: [], message: reduceExceptionMessage(failure.message) }
  const key = `${p.version}|${signatureKey(sig, failure.part)}`
  // Tried once per failure and version: again only when the user asked for something since.
  if (!retryDue(load(id).tried[key], ledgerOf(id).asks)) return { status: 'skipped', detail: 'already tried' }
  if (running.has(id)) return { status: 'skipped', detail: 'a repair is already running' }
  // The network or a service failed: no code change fixes that, so no model is asked.
  if (!sig.package && passingFailure(sig)) return { status: 'skipped', detail: 'the network or a service failed, not the code' }
  // Claimed before anything is awaited, and held through a rebuild: a second failure arriving
  // meanwhile doesn't start a second repair of the same plugin.
  running.add(id)
  try {
    // It failed inside a package the plugin installed: a newer release of that package, done by the host.
    if (sig.package) {
      update(id, (s) => (s.tried[key] = Date.now()))
      const upgraded = await upgradeLibrary(id, sig.package, failure)
      if (upgraded.status === 'applied' || upgraded.status === 'waiting') return upgraded
      update(id, (s) => delete s.tried[key])
    }
    const model = await modelFor(id)
    if (model === null) return { status: 'skipped', detail: KEPT_LOCAL }
    if (!model && !generateFn) return { status: 'skipped', detail: 'no model' }
    if (!spend(id)) return { status: 'skipped', detail: 'daily limit' }
    update(id, (s) => (s.tried[key] = Date.now()))
    // Patched too often (or a patch failed the checks twice): rebuild from the requirements instead.
    const why = shouldRegenerate(ledgerOf(id))
    if (why && pluginHost.offersService(CREATOR, 'regenerate')) {
      const rebuilt = await regenerate(p, why)
      // Plugin Creator declined (no llm permission, no model it may use): patch it as usual, on the same attempt.
      if (rebuilt.status !== 'skipped') return rebuilt
    }
    const failed = { part: failure.part, signature: sig }
    let context = await buildRepairContext(p, failed)
    let reply = parseRepairReply(await writeRepair(context.prompt, model, REPAIR_SYSTEM, repairCacheKey(p)))
    // Shown only the failing functions, it couldn't fix it there: once more with every file.
    if (context.editable && (!reply?.edits.length || !editsWithinShown(context, p.folder, reply))) {
      context = await buildRepairContext(p, failed, undefined, { full: true })
      reply = parseRepairReply(await writeRepair(context.prompt, model, REPAIR_SYSTEM, repairCacheKey(p)))
    }
    if (!reply?.edits.length || !reply.what) return { status: 'failed', detail: 'no fix written' }
    if (!editsWithinShown(context, p.folder, reply)) return { status: 'failed', detail: 'the fix changes lines it wasn’t shown' }
    const files = filesFromReply(p.folder, context.views, reply, (f) => readFileSync(f, 'utf8'))
    const tool = failure.part?.startsWith('tool ') ? failure.part.slice(5) : undefined
    const rerun = tool && failure.args && (await isReadOnlyTool(p.folder, tool)) ? { tool, args: failure.args, caller: failure.caller, allowed: failure.allowed } : undefined
    const { evolvePlugin } = await import('./evolve')
    const result = await evolvePlugin({
      plugin: id,
      goal: reply.what,
      files,
      mode: 'auto',
      cleanContext: context.clean,
      narrow: await isCloud(model),
      signatureKeys: [signatureKey(sig, failure.part)],
      rerun
    })
    const applied = result.startsWith('Applied')
    // The failure, restated as something the plugin must keep doing (from the clean signature only).
    if (applied) recordRequirement(id, `${failure.part ?? 'it'} works where it once failed with ${sig.type}${sig.message ? ` (${sig.message})` : ''}`, 'failure')
    return { status: applied ? 'applied' : result.startsWith('Waiting') ? 'waiting' : 'failed', detail: result }
  } catch (err) {
    return { status: 'failed', detail: (err as Error).message }
  } finally {
    running.delete(id)
  }
}

// ---------------------------------------------------------------- regenerating instead of patching

/** Plugin Creator's module: it offers `regenerate` (see docs/plugin-regeneration.md). */
export const CREATOR = 'plugin_creator'
const REGENERATE_TIMEOUT_MS = 10 * 60_000

export interface RegenerateRequest {
  plugin: { id: string; name: string; version: string; module: string; permissions: string[] }
  /** Why it's rebuilt rather than patched again. */
  reason: string
  prompt?: string
  asks: string[]
  requirements: string[]
  /** The mined tests, without the user's data. */
  tests: string[]
  /** The model that writes the new version: the selected one, cloud or local. */
  model?: string
}

/**
 * The user's words a rebuild sends. A local model as the rebuilder reads them as typed. For a cloud
 * model, a local model writes the requests from them first, as for any words from a chat kept on this
 * computer. With no local model to do that (or one that wrote nothing), the rebuild still goes ahead with
 * only what may reach the cloud as typed: the request Plugin Creator built it from, failures restated
 * (no user words), and words from chats that already went to the cloud. Words from a chat only local
 * models answered, a deleted chat or one not known stay here.
 */
async function wordsForRebuild(ledger: ReturnType<typeof ledgerOf>, model: string): Promise<Pick<RegenerateRequest, 'prompt' | 'asks' | 'requirements'>> {
  const typed = { prompt: ledger.prompt, asks: ledger.asks.map((a) => a.text), requirements: ledger.requirements.map((r) => r.text) }
  if (!model || !(await isCloud(model))) return typed
  const away = await chatsInCloud()
  const mayGo = {
    prompt: ledger.prompt,
    asks: ledger.asks.filter((a) => away(a.chatId)).map((a) => a.text),
    requirements: ledger.requirements.filter((r) => r.source === 'prompt' || r.source === 'failure' || r.chatIds?.some(away)).map((r) => r.text)
  }
  const local = await localModel([...ledger.asks.map((a) => a.chatId), ...ledger.requirements.flatMap((r) => r.chatIds ?? [])])
  if (!local) return mayGo
  const changes = [...typed.asks, ...typed.requirements]
  let prompt: string | undefined
  let listed: string
  try {
    prompt = typed.prompt ? (await writeRepair(typed.prompt, local, DISTILL_SYSTEM)).trim().slice(0, 1200) : undefined
    listed = changes.length ? await writeRepair(changes.map((c) => `- ${c}`).join('\n'), local, DISTILL_LIST_SYSTEM) : ''
  } catch {
    // The local model isn't running: rebuild with what may go rather than wait for it.
    return mayGo
  }
  const asks = listed.split(/\r?\n/).map((l) => l.replace(/^\s*[-*\d.)]+\s*/, '').trim()).filter(Boolean).slice(0, changes.length)
  if ((typed.prompt && !prompt) || (changes.length && !asks.length)) return mayGo
  return { prompt, asks, requirements: [] }
}

/** Whether a chat's words already went to the cloud: it's saved, and synced or answered (or reached) by a cloud model. */
async function chatsInCloud(): Promise<(chatId: string | undefined) => boolean> {
  const [{ chatStore }, { chatWentToCloud }, isCloudModel] = await Promise.all([import('../chats/store'), import('@shared/chatSync'), cloudCheck()])
  return (chatId) => {
    const chat = chatId ? chatStore.get(chatId) : undefined
    return !!chat && chatWentToCloud(chat, isCloudModel)
  }
}

/** A local model to write requests with: the newest one that answered these chats, else the first one installed. */
async function localModel(chats: (string | undefined)[]): Promise<string | undefined> {
  if (generateFn && !cloudTest) return undefined
  const [{ chatStore }, isCloudModel] = await Promise.all([import('../chats/store'), cloudCheck()])
  const own = chats
    .flatMap((id) => (id ? [...(chatStore.get(id)?.messages ?? [])].reverse() : []))
    .find((m) => m.role === 'assistant' && m.model && !isCloudModel(m.model))?.model
  if (own || generateFn) return own
  const { modelCatalog } = await import('../llm')
  const catalog = await modelCatalog().catch(() => null)
  return catalog?.groups.find((g) => g.provider === 'ollama')?.models[0]?.id
}

/**
 * Rebuilds a plugin from its ledger instead of patching it again: Plugin Creator's `regenerate`
 * service writes a whole new version from the original prompt, the user's asks, the requirements
 * and the mined tests (shapes and reach only, no data). It goes in with no prompt only when it passes
 * the static check, the live watch and every mined test; otherwise it waits in the Fix list.
 */
export async function regeneratePlugin(id: string, reason: string): Promise<RepairOutcome> {
  const p = pluginHost.list.find((x) => x.id === id)
  if (!p) return { status: 'skipped', detail: 'not installed' }
  if (!isEligible(p) || load(id).enabled === false) return { status: 'skipped', detail: 'not one Llama Run changes' }
  if (!pluginHost.offersService(CREATOR, 'regenerate')) return { status: 'skipped', detail: 'Plugin Creator has no regenerate service' }
  if (running.has(id)) return { status: 'skipped', detail: 'a repair is already running' }
  running.add(id)
  try {
    return await regenerate(p, reason)
  } finally {
    running.delete(id)
  }
}

/** The rebuild itself, under the plugin's repair claim (held by the caller until it's applied or not). */
async function regenerate(p: PluginInfo, reason: string): Promise<RepairOutcome> {
  const id = p.id
  try {
    const { minedTests, describeTests } = await import('./minedTests')
    const ledger = ledgerOf(id)
    const model = await modelFor(id, ledger.asks.map((a) => a.chatId))
    if (model === null) return { status: 'skipped', detail: KEPT_LOCAL }
    const words = await wordsForRebuild(ledger, model)
    const request: RegenerateRequest = {
      plugin: { id, name: p.name, version: p.version, module: p.module, permissions: p.permissions },
      reason,
      ...words,
      tests: describeTests([...(await import('./declaredCases')).declaredTests(p.folder), ...(await minedTests(id, p.folder))]),
      ...(model ? { model } : {})
    }
    let reply: { files?: Record<string, unknown> } | null
    try {
      reply = (await pluginHost.callPluginService(CREATOR, 'regenerate', { request }, REGENERATE_TIMEOUT_MS)) as typeof reply
    } catch (err) {
      // A decline, not a failed fix: the caller patches the plugin instead.
      return { status: 'skipped', detail: `Plugin Creator didn't rebuild it: ${(err as Error).message}` }
    }
    const files = Object.fromEntries(Object.entries(reply?.files ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string'))
    if (!Object.keys(files).length) return { status: 'failed', detail: 'Plugin Creator returned no files' }
    // Files of the old version that the new one doesn't have go.
    const old: string[] = []
    const visit = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (SKIP.has(e.name)) continue
        const full = join(dir, e.name)
        if (e.isDirectory()) visit(full)
        else old.push(relative(p.folder, full).split(sep).join('/'))
      }
    }
    visit(p.folder)
    const remove = old.filter((rel) => !(rel in files) && rel !== 'plugin.json')
    const { evolvePlugin } = await import('./evolve')
    const result = await evolvePlugin({ plugin: id, goal: `rebuilt from its requirements (${reason})`, files, remove, mode: 'auto', cleanContext: true, regenerate: true, verb: 'changed' })
    return { status: result.startsWith('Applied') ? 'applied' : result.startsWith('Waiting') ? 'waiting' : 'failed', detail: result }
  } catch (err) {
    return { status: 'failed', detail: (err as Error).message }
  }
}

// ---------------------------------------------------------------- the user's own words

/** Words that say something should be different. */
const CUES = /\b(too (small|big|large|slow|fast|long|short|loud|quiet|much|little)|should(n't| not)?|instead|every time|always|never|i wish|can you make|could you make|make it|doesn'?t|does not|don'?t|didn'?t|isn'?t|wrong|annoying|bigger|smaller|faster|slower|louder|quieter|stop)\b/i
const STOP = new Set(['the', 'and', 'for', 'this', 'that', 'with', 'you', 'can', 'could', 'make', 'it', 'its', 'please', 'should', 'would', 'just', 'too', 'very', 'not', 'are', 'was', 'have', 'from', 'when', 'what'])
const REMARK_WINDOW_MS = 14 * DAY_MS
const SIGNAL_WINDOW_MS = 7 * DAY_MS
/** Remarks that say the same thing before one becomes a requirement (or one remark plus this many regenerated/edited replies). */
export const SAME_REMARKS = 2
export const SIGNALS_WITH_A_REMARK = 2

const wordsOf = (text: string): Set<string> => new Set((text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length > 2 && !STOP.has(w)))
function similar(a: string, b: string): boolean {
  const x = wordsOf(a)
  const y = wordsOf(b)
  if (!x.size || !y.size) return false
  const shared = [...x].filter((w) => y.has(w)).length
  return shared / (x.size + y.size - shared) >= 0.34
}

function pluginsUsedIn(messages: ChatMessage[]): PluginInfo[] {
  const servers = new Set(messages.flatMap((m) => (m.tools ?? []).map((t) => t.server)))
  return pluginHost.list.filter((p) => servers.has(p.name))
}

/**
 * A message the user typed: when it names a plugin (or answers a reply that used one) and says
 * something should be different, it's kept as a remark in that plugin's ledger.
 */
export function noteUserWords(chat: Chat, message: ChatMessage, now = Date.now()): void {
  const text = message.content?.trim() ?? ''
  if (!text || text.length > 2000 || message.via || message.hook || message.skill || message.attachments?.length) return
  if (!CUES.test(text)) return
  const idx = chat.messages.indexOf(message)
  const before = chat.messages.slice(0, idx < 0 ? chat.messages.length : idx)
  const lastReply = [...before].reverse().find((m) => m.role === 'assistant')
  const used = new Set(pluginsUsedIn(lastReply ? [lastReply] : []).map((p) => p.id))
  for (const p of pluginHost.list) {
    if (!isEligible(p) || load(p.id).enabled === false) continue
    if (!used.has(p.id) && !text.toLowerCase().includes(p.name.toLowerCase())) continue
    recordRemark(p.id, text, chat.id, now)
    void evaluateWords(p.id, now)
  }
}

/** A reply that used a plugin was regenerated or its question edited: a sign the plugin didn't do what was wanted. */
export function noteReplySignal(chat: Chat, kind: 'retry' | 'edit', replies: ChatMessage[], now = Date.now()): void {
  for (const p of pluginsUsedIn(replies)) {
    if (!isEligible(p)) continue
    recordSignal(p.id, kind, chat.id, now)
    void evaluateWords(p.id, now)
  }
}

/**
 * Remarks become a requirement once the evidence is there: SAME_REMARKS remarks saying the same thing
 * within two weeks, or one remark and SIGNALS_WITH_A_REMARK regenerated or edited replies within a week.
 * The requirement is then made, from those words only, as one line in chat with Undo.
 */
export async function evaluateWords(id: string, now = Date.now()): Promise<RepairOutcome | null> {
  // One look at a plugin's remarks at a time: a remark or signal that comes in meanwhile is looked at
  // right after, instead of a second check of the same words running alongside.
  const busy = evaluating.get(id)
  if (busy) {
    busy.again = true
    return { status: 'skipped', detail: 'already looking at its remarks' }
  }
  const state = { again: false }
  evaluating.set(id, state)
  try {
    let outcome: RepairOutcome | null
    do {
      state.again = false
      outcome = await evaluateOnce(id, now)
    } while (state.again && (!outcome || outcome.status === 'skipped'))
    return outcome
  } finally {
    evaluating.delete(id)
  }
}

const evaluating = new Map<string, { again: boolean }>()

async function evaluateOnce(id: string, now: number): Promise<RepairOutcome | null> {
  const l = ledgerOf(id)
  const remarks = l.remarks.filter((r) => now - r.at < REMARK_WINDOW_MS)
  const signals = l.signals.filter((s) => now - s.at < SIGNAL_WINDOW_MS).length
  for (const r of [...remarks].reverse()) {
    const same = remarks.filter((x) => x === r || similar(x.text, r.text))
    if (same.length < SAME_REMARKS && !(signals >= SIGNALS_WITH_A_REMARK)) continue
    if (l.requirements.some((q) => q.source === 'words' && similar(q.text, r.text))) continue
    const words = [...new Set(same.map((x) => x.text))].join('\n')
    const chats = same.map((x) => x.chatId)
    // A small model says whether the words ask for a change before the user's model reads the code to write one.
    const asked = await asksForChange(id, words, chats, now)
    if (asked === 'no') continue
    if (asked !== 'yes') return { status: 'skipped', detail: asked }
    recordRequirement(id, r.text, 'words', now, chats)
    return improveFromWords(id, words, chats)
  }
  return null
}

/**
 * Whether the user's remarks ask for a change to the plugin (not a question, thanks, or a complaint about
 * something else), answered by a small fast model with yes or no. The words go only where a change of them
 * may: a plugin kept on this computer is checked by a local model; words from a chat kept on this computer
 * by that chat's local model; others by a small model of the selected one's provider. A no is remembered
 * while the remarks still count. Anything other than yes or no is the reason it can't tell.
 */
async function asksForChange(id: string, words: string, chats: (string | undefined)[], now: number): Promise<'yes' | 'no' | string> {
  const p = pluginHost.list.find((x) => x.id === id)
  if (!p || !isEligible(p) || load(id).enabled === false) return 'not one Llama Run changes'
  if (running.has(id)) return 'a repair is already running'
  const mark = remarkMark(words)
  const fresh = (load(id).wordsChecked ?? []).filter((w) => now - w.at < REMARK_WINDOW_MS)
  if (fresh.some((w) => w.mark === mark)) return 'no'
  const kept = load(id).local ? await modelFor(id, chats) : undefined
  if (kept === null) return KEPT_LOCAL
  const route = kept !== undefined ? { model: kept } : await modelForWords(chats)
  if (route === null) return 'the words are from a chat kept on this computer, and no local model answered it'
  const chosen = kept ?? route.distill ?? route.model
  if (!chosen && !generateFn) return 'no model'
  try {
    // A cloud model the words may go to: its provider's small one. A local model is used as it is.
    const model = generateFn || !(await isCloud(chosen)) ? chosen : await (await import('../chats/sideModel')).sideModel(chosen)
    const answer = remarkAnswer(await writeRepair(remarkCheckPrompt(reduceMessage(p.name), words), model, REMARK_CHECK_SYSTEM, undefined, 'off'))
    if (answer === 'unknown') return 'couldn’t tell whether the remarks ask for a change'
    if (answer === 'no') update(id, (s) => (s.wordsChecked = [...fresh, { mark, at: now }]))
    return answer
  } catch {
    return 'couldn’t tell whether the remarks ask for a change'
  }
}

// ---------------------------------------------------------------- library upgrades

let registry: Registry | null = null
/** Tests: replaces PyPI. */
export function setRegistry(r: Registry | null): void {
  registry = r
}

function addOffer(id: string, offer: StoredOffer): void {
  update(id, (s) => (s.upgrades = [...(s.upgrades ?? []).filter((o) => o.package !== offer.package), offer]))
}

function dropOffer(id: string, pkg: string): void {
  update(id, (s) => (s.upgrades = (s.upgrades ?? []).filter((o) => o.package !== pkg)))
}

/** "Update now" on the plugin page: the offered release, without waiting for it to age. */
export async function upgradeNow(id: string, pkg: string): Promise<RepairOutcome> {
  const offer = (load(id).upgrades ?? []).find((o) => o.package === pkg)
  if (!offer) throw new Error(`No update waiting for ${pkg}`)
  return upgradeLibrary(id, offer.module, undefined, true)
}

/**
 * A newer release of the package a failure happened in (libraryUpgrade.ts has the rules). It installs
 * by itself only when the release is old enough and the failed call can be tried again to prove it;
 * otherwise it's offered on the plugin page. `now` (the user's Update now) skips both waits.
 */
export async function upgradeLibrary(id: string, module: string, failure?: PluginHealthEvent, now = false): Promise<RepairOutcome> {
  const p = pluginHost.list.find((x) => x.id === id)
  if (!p) return { status: 'skipped', detail: 'not installed' }
  if (!isEligible(p) || (!now && load(id).enabled === false)) return { status: 'skipped', detail: 'not one Llama Run changes' }
  const lib = await import('./libraryUpgrade')
  const reg = registry ?? lib.pypi
  const deps = join(p.folder, '.deps')
  const reqPath = join(p.folder, 'requirements.txt')
  const requirements = existsSync(reqPath) ? readFileSync(reqPath, 'utf8') : ''
  let plan
  try {
    plan = await lib.planUpgrade(reg, deps, module, requirements)
  } catch (err) {
    return { status: 'failed', detail: `couldn't look for an update: ${(err as Error).message}` }
  }
  if (plan.status === 'none') return { status: 'skipped', detail: plan.reasons.join('; ') }
  if (plan.status === 'refuse') return { status: 'failed', detail: plan.reasons.join('; ') }
  const installed = plan.installed!
  const candidate = plan.candidate!
  const retry = failure ? await lib.canRetry(p, failure) : null
  if (!now && (plan.status === 'offer' || !retry)) {
    addOffer(id, { package: installed.name, module, from: installed.version, to: candidate.release.version, releasedAt: candidate.file.uploadedAt })
    return { status: 'waiting', detail: `${installed.name} ${candidate.release.version} is offered on the plugin page` }
  }
  let staged: { staging: string; reasons: string[] }
  try {
    staged = await lib.stageWheel(reg, deps, plan)
  } catch (err) {
    return { status: 'failed', detail: `couldn't install ${installed.name} ${candidate.release.version}: ${(err as Error).message}` }
  }
  try {
    if (staged.reasons.length) return { status: 'failed', detail: staged.reasons.join('; ') }
    const { bumpPatch, rollbackPlugin } = await import('./evolve')
    const { readManifest } = await import('./manifest')
    const { backupVersion, setOrigin } = await import('./versions')
    const { armVersion } = await import('./reach')
    const previous = readManifest(p.folder).version
    const version = bumpPatch(previous)
    await armVersion(id, version, previous, p.folder)
    let info = await pluginHost.swap(id, async () => {
      await backupVersion(id, p.folder)
      lib.replacePackage(deps, installed, staged.staging)
      if (requirements) writeFileSync(reqPath, lib.repin(requirements, installed.name, candidate.release.version))
      const manifestPath = join(p.folder, 'plugin.json')
      const raw = JSON.parse(readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>
      raw.version = version
      writeFileSync(manifestPath, `${JSON.stringify(raw, null, 2)}\n`)
    })
    const broken = (i: PluginInfo | undefined): boolean => !i || i.state === 'error' || i.state === 'crashed'
    if (!broken(info)) {
      await new Promise((r) => setTimeout(r, 1500))
      info = pluginHost.list.find((x) => x.id === id)
    }
    const works = !broken(info) && (!retry || (await pluginHost
      .callModelTool(retry.tool, retry.args, undefined, retry)
      .then((r) => !r.isError && (r.content as { type?: string; text?: string }[]).some((c) => c.type !== 'text' || (!!c.text?.trim() && !/^(null|None|\{\}|\[\]|""|'')$/.test(c.text.trim()))))
      .catch(() => false)))
    if (!works) {
      await rollbackPlugin(id, previous)
      return { status: 'failed', detail: `${installed.name} ${candidate.release.version} didn't fix it, so ${previous} is back` }
    }
    const what = `updated ${installed.name} ${installed.version} → ${candidate.release.version}`
    setOrigin(id, { version, evolved: { at: Date.now(), goal: what } })
    recordChange(id, { at: Date.now(), version, previous, what, by: now ? 'you' : 'auto' })
    dropOffer(id, installed.name)
    if (failure?.signature) startProbation(id, version, previous, [signatureKey(failure.signature, failure.part)])
    chats?.postRepair(null, { pluginId: id, plugin: p.name, version, previous, what, verb: 'fixed' })
    return { status: 'applied', detail: `Applied: ${what}` }
  } finally {
    rmSync(staged.staging, { recursive: true, force: true })
  }
}

/** The failure to repair: the most frequent signature among the version's recent failures. */
function worstFailure(id: string, version: string, now = Date.now()): PluginHealthEvent | null {
  const health = healthOf(id)
  if (!health || health.version !== version) return null
  const recent = health.events.filter((e) => now - e.at < DAY_MS && e.kind !== 'crash')
  const counts = new Map<string, { n: number; last: PluginHealthEvent }>()
  for (const e of recent) {
    const sig = e.signature ?? signatureFromText(e.message)
    const k = sig ? signatureKey(sig, e.part) : e.message
    const c = counts.get(k)
    // Prefer an event that kept the call's arguments.
    counts.set(k, { n: (c?.n ?? 0) + 1, last: e.args || !c ? e : c.last })
  }
  const best = [...counts.values()].sort((a, b) => b.n - a.n)[0]
  return best?.last ?? null
}

const pending = new Map<string, ReturnType<typeof setTimeout>>()

/** A failure was recorded: probation first, then a repair once the plugin keeps failing. */
export function handleFailure(id: string, version: string, event: PluginHealthEvent): void {
  // A failure a declared setting covers moves the setting instead of changing code.
  if (event.signature && autonomousTunables(id).some(([, t]) => t.raiseOn.includes(event.signature!.type))) {
    void moveTunable(id, version, event)
    return
  }
  // Probation: the failure a repair was for came back, so the version before it returns.
  const store = load(id)
  const sig = event.signature ?? signatureFromText(event.message)
  if (store.probation && store.probation.version === version && sig) {
    if (Date.now() - store.probation.at > PROBATION_MS) {
      update(id, (s) => delete s.probation)
    } else if (store.probation.keys.includes(signatureKey(sig, event.part))) {
      void putBack(id, store.probation)
      return
    }
  }
  const health = healthOf(id)
  const recent = (health?.events ?? []).filter((e) => Date.now() - e.at < DAY_MS).length
  if (recent < FAILING_AFTER || pending.has(id)) return
  pending.set(
    id,
    setTimeout(() => {
      pending.delete(id)
      const failure = worstFailure(id, version)
      if (failure) void repairPlugin(id, failure).then((o) => o.status !== 'skipped' && pluginHost.log('info', `repair: ${o.status}: ${o.detail.slice(0, 300)}`, id))
    }, TRIGGER_DELAY_MS)
  )
}

async function putBack(id: string, probation: Probation): Promise<void> {
  const p = pluginHost.list.find((x) => x.id === id)
  try {
    const { rollbackPlugin } = await import('./evolve')
    await rollbackPlugin(id, probation.previous)
    markUndone(id, probation.version, 'recurred')
    chats?.markRepairUndone(id, probation.version)
    chats?.postRepair(null, {
      pluginId: id,
      plugin: p?.name ?? id,
      version: probation.previous,
      previous: probation.version,
      what: `the fix didn't hold, so ${probation.previous} is back`,
      verb: 'put back',
      undone: true
    })
  } catch (err) {
    pluginHost.log('error', `couldn't put ${probation.previous} back: ${(err as Error).message}`, id)
  }
}

/** The files a change touched: new contents of what differs between two copies, and what it removed. */
function changedFiles(newDir: string, oldDir: string, read: (p: string) => string | null): { files: Record<string, string>; remove: string[] } {
  const list = (root: string): string[] => {
    const out: string[] = []
    const visit = (dir: string): void => {
      if (!existsSync(dir)) return
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (SKIP.has(entry.name)) continue
        const full = join(dir, entry.name)
        if (entry.isDirectory()) visit(full)
        else out.push(relative(root, full).split(sep).join('/'))
      }
    }
    visit(root)
    return out
  }
  const files: Record<string, string> = {}
  const before = new Set(list(oldDir))
  for (const rel of list(newDir)) {
    const now = read(join(newDir, rel))
    if (now !== null && now !== read(join(oldDir, rel))) files[rel] = now
    before.delete(rel)
  }
  return { files, remove: [...before].filter((rel) => rel !== 'plugin.json') }
}

const stopping = new Set<string>()

/**
 * An armed version reached somewhere new and the sandbox stopped it. The version before the change
 * comes back at once; then the one prompt ("Screen Vision wants to save files in Pictures. Allow?")
 * in the chat that's running, or, in the background, the change waits in the Fix list.
 */
export async function reachBlocked(id: string, version: string, entry: ReachEntry): Promise<'asked' | 'allowed' | 'waiting' | 'ignored'> {
  const key = `${id}@${version}`
  if (stopping.has(key)) return 'ignored'
  stopping.add(key)
  try {
    const p = pluginHost.list.find((x) => x.id === id)
    const change = [...load(id).changes].reverse().find((c) => c.version === version && !c.undone)
    if (!p || !change) return 'ignored'
    const { rollbackPlugin, unifiedDiff, evolvePlugin } = await import('./evolve')
    const { versionFolder } = await import('./versions')
    const read = (f: string): string | null => {
      try {
        return readFileSync(f, 'utf8')
      } catch {
        return null
      }
    }
    const { files, remove } = changedFiles(p.folder, versionFolder(id, change.previous), read)
    const diff = Object.entries(files)
      .map(([rel, text]) => `--- ${rel}\n${unifiedDiff(read(join(versionFolder(id, change.previous), ...rel.split('/'))) ?? '', text)}`)
      .join('\n')
      .slice(0, 60_000)
    await rollbackPlugin(id, change.previous)
    markUndone(id, version, 'reach')
    chats?.markRepairUndone(id, version)
    const wants = describeReach(entry)
    const chatId = chats?.runningChatId() ?? null
    if (chatId) {
      const { askApproval } = await import('../assistant/approval')
      const answer = await askApproval(chatId, {
        kind: 'change',
        title: `${p.name} wants to ${wants}. Allow?`,
        command: '',
        detail: `It started doing this after Llama Run changed it (${change.what}), so ${change.previous} is back for now. Allow puts the change back and lets it ${wants}.`,
        alwaysLabel: ''
      })
      if (answer !== 'deny') {
        await evolvePlugin({ plugin: id, goal: change.what, files, remove, mode: 'you', allow: [entry] })
        return 'allowed'
      }
      return 'asked'
    }
    addFix(id, { id: randomUUID(), at: Date.now(), version: change.previous, what: change.what, reasons: [`wants to ${wants}`], diff, files, remove, allow: [entry] })
    return 'waiting'
  } catch (err) {
    pluginHost.log('error', `couldn't put the version before back: ${(err as Error).message}`, id)
    return 'ignored'
  } finally {
    stopping.delete(key)
  }
}

/** First run: repairs what the health log already shows (once, after the plugins have started). */
export async function sweepBacklog(): Promise<RepairOutcome[]> {
  const g = readJson<Global>(globalPath(), {})
  if (g.sweptAt) return []
  writeJson(globalPath(), { ...g, sweptAt: Date.now() })
  const out: RepairOutcome[] = []
  for (const p of pluginHost.list) {
    const health = healthOf(p.id)
    if (!isEligible(p) || !health || health.version !== p.version) continue
    // The backlog: any version's failures, not only today's.
    const failure = worstFailure(p.id, p.version, health.events.at(-1)?.at ?? Date.now())
    if (failure) out.push(await repairPlugin(p.id, failure))
  }
  return out
}

let started = false
export function startSelfRepair(): void {
  if (started) return
  started = true
  onFailure((id, version, event) => handleFailure(id, version, event))
  setTimeout(() => void sweepBacklog().catch((err) => console.warn(`plugin backlog: ${(err as Error).message}`)), SWEEP_DELAY_MS)
}
