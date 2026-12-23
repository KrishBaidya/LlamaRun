import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PluginPermission } from '@shared/types'
import { readJson, writeJson } from '../jsonFile'
import { pythonExecutable, sdkDir, userDataPath } from '../paths'
import { isReadOnlyTool } from './changeCheck'
import { caseGrants, covers, describeCase, failure, judgeCase, reachText, type CallResult, type CaseCheck, type Effect } from './declaredCases'
import { pluginEnv } from './process'
import { JsonRpcPeer } from './rpc'

/**
 * Tests mined from a plugin's own successful tool calls, which a repair (or a regeneration) has to
 * pass before it goes in.
 *
 * - Read-only tools (no risky call anywhere in them): the shape of what they return. Keys and types
 *   present in every successful result must still be there, with the same types.
 * - Tools with effects: what they reach. Every effect the new version attempts for a recorded call
 *   must be one the plugin made on earlier successful calls (the same kind, the same folder, website
 *   or program).
 *
 * A tool needs MIN_SAMPLES successful calls before it gets a test. Tests run in a separate plugin
 * process whose sandbox records each effect and refuses it, so nothing outside the plugin's data
 * folder actually happens: no write, delete, program, website or program on this computer (a
 * loopback connection), whatever the plugin's permissions. It reads files outside its own folders
 * only in folders its live calls read. The recorded arguments and results are the user's data: they
 * stay on this machine and are never given to a model (only shapes are, and no folder's path, see
 * describeTests), and a mined test that fails says how, never what it returned.
 */

export const MIN_SAMPLES = 5
const KEEP = 20
const MAX_TEXT = 4000
const RUN_TIMEOUT_MS = 90_000
const CALL_TIMEOUT_MS = 20_000

export type { Effect }

interface Sample {
  at: number
  args: Record<string, unknown>
  text: string
  effects: Effect[]
  /** Recorded with the files it read outside its folders among its effects (older samples aren't mined). */
  r?: 1
  /** The chat the call was made in, so deleting that chat deletes the sample. */
  chatId?: string
}

interface Store {
  tools: Record<string, Sample[]>
}

const safe = (id: string): string => id.replace(/[^A-Za-z0-9_.-]/g, '_')
const pathOf = (id: string): string => userDataPath('PluginTests', `${safe(id)}.json`)
const read = (path: string): Store => ({ tools: {}, ...readJson<Partial<Store>>(path, {}) })

/** Each plugin's samples as they are now; the ones in `unsaved` are written a moment after their last call. */
const stores = new Map<string, Store>()
const unsaved = new Set<string>()
let saveTimer: ReturnType<typeof setTimeout> | undefined

function load(id: string): Store {
  let store = stores.get(id)
  if (!store) stores.set(id, (store = read(pathOf(id))))
  return store
}

/** Writes the samples recorded since the last write (also on quit). */
export function flushSamples(): void {
  clearTimeout(saveTimer)
  saveTimer = undefined
  for (const id of unsaved) writeJson(pathOf(id), load(id))
  unsaved.clear()
}

function textOf(content: unknown[]): string {
  return content
    .map((c) => (c && typeof c === 'object' && (c as { type?: string }).type === 'text' ? String((c as { text?: unknown }).text ?? '') : ''))
    .join('\n')
    .slice(0, MAX_TEXT)
}

/** A successful tool call (not an error): kept as a sample for that tool. */
export function recordCall(id: string, tool: string, args: Record<string, unknown>, content: unknown[], effects: Effect[] = [], now = Date.now(), chatId?: string): void {
  const argsText = JSON.stringify(args ?? {})
  if (argsText.length > MAX_TEXT) return
  const s = load(id)
  const sample: Sample = { at: now, args: JSON.parse(argsText), text: textOf(content), effects: effects.slice(0, 50), r: 1 as const, ...(chatId ? { chatId } : {}) }
  s.tools[tool] = [...(s.tools[tool] ?? []), sample].slice(-KEEP)
  unsaved.add(id)
  saveTimer ??= setTimeout(flushSamples, 1000)
  saveTimer.unref?.()
}

/** A chat was deleted: every plugin's samples from it go too. */
export function forgetChatSamples(chatId: string): void {
  flushSamples()
  stores.clear()
  const dir = userDataPath('PluginTests')
  let files: string[]
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.json'))
  } catch {
    return
  }
  for (const file of files) {
    const path = join(dir, file)
    const s = read(path)
    let changed = false
    for (const [tool, samples] of Object.entries(s.tools)) {
      const kept = samples.filter((x) => x.chatId !== chatId)
      if (kept.length !== samples.length) (s.tools[tool] = kept), (changed = true)
    }
    if (changed) writeJson(path, s)
  }
}

// ---------------------------------------------------------------- shapes

export type Shape = 'string' | 'number' | 'boolean' | 'null' | 'any' | { array: Shape } | { object: Record<string, Shape> }

export function shapeOf(v: unknown): Shape {
  if (v === null) return 'null'
  if (Array.isArray(v)) return { array: v.length ? v.map(shapeOf).reduce(mergeShape) : 'any' }
  if (typeof v === 'object') return { object: Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, shapeOf(x)])) }
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return typeof v as Shape
  return 'any'
}

/** What two shapes share: keys in both, types that agree ('any' where they don't). */
export function mergeShape(a: Shape, b: Shape): Shape {
  if (a === 'any' || b === 'any') return 'any'
  if (typeof a === 'string' || typeof b === 'string') return a === b ? a : 'any'
  if ('array' in a && 'array' in b) return { array: a.array === 'any' ? b.array : b.array === 'any' ? a.array : mergeShape(a.array, b.array) }
  if ('object' in a && 'object' in b) {
    const keys = Object.keys(a.object).filter((k) => k in b.object)
    return { object: Object.fromEntries(keys.map((k) => [k, mergeShape(a.object[k], b.object[k])])) }
  }
  return 'any'
}

/** Why a value doesn't have the shape (null when it does): extra keys are fine, missing or retyped ones aren't. */
export function misfit(v: unknown, shape: Shape, path = 'result'): string | null {
  if (shape === 'any') return null
  const actual = shapeOf(v)
  if (typeof shape === 'string') return actual === shape ? null : `${path} is ${typeof actual === 'string' ? actual : 'array' in actual ? 'a list' : 'an object'}, not ${shape}`
  if ('array' in shape) {
    if (!Array.isArray(v)) return `${path} isn't a list any more`
    for (const [i, x] of v.entries()) {
      const why = misfit(x, shape.array, `${path}[${i}]`)
      if (why) return why
    }
    return null
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return `${path} isn't an object any more`
  for (const [k, s] of Object.entries(shape.object)) {
    if (!(k in (v as Record<string, unknown>))) return `${path}.${k} is missing`
    const why = misfit((v as Record<string, unknown>)[k], s, `${path}.${k}`)
    if (why) return why
  }
  return null
}

const parse = (text: string): { ok: true; value: unknown } | { ok: false } => {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

// ---------------------------------------------------------------- the tests

export type MinedTest =
  | { tool: string; kind: 'shape'; shape: Shape | 'text'; samples: Record<string, unknown>[]; allowed?: Effect[] }
  | CaseCheck
  | {
      tool: string
      kind: 'effects'
      allowed: Effect[]
      samples: Record<string, unknown>[]
      /** What each sample reached when it ran for real: the new version has to at least try one of them. */
      expected?: Effect[][]
    }

/** The tests a plugin has earned so far (tools with MIN_SAMPLES successful calls). */
export async function minedTests(id: string, folder: string): Promise<MinedTest[]> {
  const out: MinedTest[] = []
  for (const [tool, all] of Object.entries(load(id).tools)) {
    // Only calls recorded with the files they read: a test of an older one would refuse reads its calls made.
    const samples = all.filter((s) => s.r === 1)
    if (samples.length < MIN_SAMPLES) continue
    const recent = samples.slice(-MIN_SAMPLES).map((s) => s.args)
    const seen = new Map<string, Effect>()
    for (const s of samples) for (const e of s.effects) seen.set(e.join('\u0000'), e)
    const allowed = [...seen.values()]
    if (await isReadOnlyTool(folder, tool)) {
      const parsed = samples.map((s) => parse(s.text))
      const shape = parsed.every((p) => p.ok) ? parsed.map((p) => shapeOf((p as { value: unknown }).value)).reduce(mergeShape) : 'text'
      // A read-only tool reaches nothing but the files its calls read.
      out.push({ tool, kind: 'shape', shape, samples: recent, allowed: allowed.filter(([k]) => k === 'read') })
    } else {
      out.push({ tool, kind: 'effects', allowed, samples: recent, expected: samples.slice(-MIN_SAMPLES).map((s) => s.effects) })
    }
  }
  return out
}

/**
 * The tests without the user's data, for the ledger a regeneration is written from. Websites and programs
 * are named; a folder never is (its path says whose computer it is and what's in it): a test says only
 * how many of the user's folders the tool writes, deletes in or reads, which is what a rebuild has to keep.
 */
export function describeTests(tests: MinedTest[]): string[] {
  return tests.map((t) =>
    t.kind === 'shape'
      ? `${t.tool} keeps returning ${t.shape === 'text' ? 'non-empty text' : `JSON shaped like ${JSON.stringify(t.shape)}`}`
      : t.kind === 'effects'
        ? `${t.tool} reaches only: ${describeReach(t.allowed) || 'nothing outside its own folder'}`
        : t.kind === 'case'
          ? describeCase(t.case)
          : `${t.tool}: ${t.why}`
  )
}

const FOLDER_KINDS = new Set(['write', 'delete', 'read'])

/** What a tool reaches, without any folder's path: "domain example.com, write 2 of the user's folders". */
export function describeReach(effects: Effect[]): string {
  const named = [...new Set(effects.filter(([k]) => !FOLDER_KINDS.has(k)).map(([k, target]) => `${k} ${target}`))]
  const folders = [...FOLDER_KINDS].flatMap((kind) => {
    const n = new Set(effects.filter(([k]) => k === kind).map(([, f]) => f.toLowerCase())).size
    return n ? [`${kind} ${n === 1 ? 'a folder' : `${n} folders`} of the user's`] : []
  })
  return [...named, ...folders].join(', ')
}

export interface TestRun {
  passed: number
  failed: { tool: string; why: string }[]
}

/** Settings and permissions for the cases a plugin ships: never this user's. */
export interface CaseSetup {
  /** The declared defaults of its settings (a case's own `settings` go on top). */
  defaults?: Record<string, unknown>
  /** The permissions its manifest declares: cases run with these, not with what this user granted. */
  declared?: PluginPermission[]
}

/**
 * Runs the tests against a copy of a plugin (a staged change, a regenerated plugin) in its own process,
 * with every effect refused and recorded, whatever the plugin's permissions: writes, deletes, programs,
 * websites and programs on this computer (loopback connections). The process gets a fresh data folder.
 *
 * Mined tests run with `grants` and `settings` (the user's, as the calls they came from did) and may read
 * files only in folders those calls read. The cases a plugin ships never see those: each set of case
 * settings gets its own process, loaded with the declared defaults and that case's own settings and the
 * permissions the plugin declares, with a bare environment, started in the plugin's folder and reading no
 * file outside it. A problem with tests/cases.json itself is a failed check. `deps` is a folder of
 * installed packages the plugin may import (the installed plugin's .deps, for a staged copy).
 */
export async function runMinedTests(
  folder: string,
  tests: MinedTest[],
  grants: PluginPermission[],
  settings: Record<string, unknown> = {},
  deps?: string,
  cases: CaseSetup = {}
): Promise<TestRun> {
  const run: TestRun = { passed: 0, failed: [] }
  const groups = new Map<string, { values: Record<string, unknown>; tests: MinedTest[]; cases: boolean }>()
  for (const t of tests) {
    if (t.kind === 'invalid') {
      run.failed.push({ tool: t.tool, why: t.why })
      continue
    }
    const key = t.kind === 'case' ? `case ${JSON.stringify(t.case.settings ?? {})}` : 'mined'
    const group = groups.get(key) ?? { values: t.kind === 'case' ? { ...(cases.defaults ?? {}), ...(t.case.settings ?? {}) } : settings, tests: [], cases: t.kind === 'case' }
    group.tests.push(t)
    groups.set(key, group)
  }
  for (const group of groups.values()) {
    // The folders the live calls read, which the mined tests may read again (a case reads none).
    const reads = group.cases ? [] : [...new Set(group.tests.flatMap((t) => (t.kind === 'shape' || t.kind === 'effects' ? (t.allowed ?? []) : [])).filter(([k]) => k === 'read').map(([, f]) => f))]
    const granted = group.cases ? caseGrants(cases.declared ?? grants) : grants
    const part = await runInProcess(folder, group.tests, granted, group.values, { cases: group.cases, reads, deps })
    run.passed += part.passed
    // A plugin that doesn't load (or a run that breaks) is said once, not once per process.
    for (const f of part.failed) if (!(f.tool.startsWith('(') && run.failed.some((x) => x.tool === f.tool && x.why === f.why))) run.failed.push(f)
  }
  return run
}

/**
 * One process: the plugin loads with `values` as its settings and each test runs in turn. Cases get a bare
 * environment and start in the plugin's folder; mined tests get the plugin's usual environment and may read
 * the folders in `reads`.
 */
async function runInProcess(
  folder: string,
  tests: MinedTest[],
  grants: PluginPermission[],
  values: Record<string, unknown>,
  where: { cases: boolean; reads: string[]; deps?: string }
): Promise<TestRun> {
  const run: TestRun = { passed: 0, failed: [] }
  const data = mkdtempSync(join(tmpdir(), 'llamarun-mined-'))
  const watchFile = join(data, 'watch.json')
  writeFileSync(watchFile, JSON.stringify({ abort: true, home: homedir(), reads: where.reads }))
  const extra = where.deps && existsSync(where.deps) ? ['--deps', where.deps] : []
  // A case's environment is a bare one: no user variables, a home folder inside `data`.
  const env = pluginEnv(where.cases ? grants.filter((g) => g !== 'filesystem' && g !== 'unrestricted') : grants, join(data, 'd'))
  const proc = spawn(
    pythonExecutable(),
    ['-I', '-X', 'utf8', '-B', '-u', join(sdkDir(), 'plugin_host.py'), '--plugin', folder, '--data', join(data, 'd'), '--grants', grants.join(','), '--watch', watchFile, ...extra],
    // Its prints go nowhere: a pipe nobody reads fills up, and the plugin would stop on its next print.
    { env, cwd: where.cases ? folder : data, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }
  )
  // The plugin may ask the app for things while it loads or runs: its settings (these values); everything else gets an empty answer.
  const answers: Record<string, () => unknown> = { 'settings.register': () => values, 'settings.values': () => values }
  const handlers = new Proxy({} as Record<string, (p: Record<string, unknown>) => unknown>, { get: (_t, method) => answers[String(method)] ?? (() => null) })
  let ready: () => void = () => undefined
  const started = new Promise<void>((r) => (ready = r))
  const peer = new JsonRpcPeer(proc.stdout, proc.stdin, handlers, (method) => method === 'host.ready' && ready())
  const timer = setTimeout(() => proc.kill(), RUN_TIMEOUT_MS)
  const withTimeout = <T>(p: Promise<T>): Promise<T> => Promise.race([p, new Promise<T>((_r, reject) => setTimeout(() => reject(new Error('timed out')), CALL_TIMEOUT_MS))])
  try {
    await withTimeout(started)
    const info = await withTimeout(peer.request<{ loaded: boolean; error?: string }>('plugin.load'))
    if (!info.loaded) return { passed: 0, failed: [{ tool: '(load)', why: `it doesn't load: ${info.error ?? 'unknown error'}` }] }
    const call = (tool: string, args: Record<string, unknown>): Promise<CallResult> =>
      withTimeout(peer.request<CallResult>('tools.call', { name: tool, arguments: args })).catch((err: Error) => ({
        content: [{ type: 'text', text: err.message }],
        isError: true,
        _effects: [] as Effect[]
      }))
    for (const t of tests) {
      let why: string | null = null
      if (t.kind === 'case') {
        const result = await call(t.tool, t.case.args)
        why = judgeCase(t.case, result, textOf(result.content ?? []))
      } else if (t.kind === 'shape' || t.kind === 'effects') {
        for (const [i, args] of t.samples.entries()) {
          const result = await call(t.tool, args)
          const effects = result._effects ?? []
          // The new version reaches nothing its calls didn't and needs no permission it lacks. What it
          // answered is the user's data: a failure says how, never what (its error text is the plugin's own).
          const stray = effects.find((e) => !(t.allowed ?? []).some((a) => covers(a, e)))
          if (stray) why = `it now reaches ${reachText(stray)}`
          else if (result._denied?.length || result._outcome === 'denied') why = failure({ ...result, _outcome: 'denied' })
          else if (t.kind === 'shape') {
            if (result.isError) why = result._outcome && result._outcome !== 'fault' ? failure(result) : `it fails: ${textOf(result.content ?? []).slice(0, 200)}`
            else if (t.shape === 'text') why = textOf(result.content ?? []).trim() ? null : 'it returns nothing'
            else {
              const p = parse(textOf(result.content ?? []))
              why = p.ok ? misfit(p.value, t.shape) : 'it no longer returns JSON'
            }
          } else {
            // Refused effects end the call with an error, so an error with an attempt recorded is the sandbox's;
            // one with none is the tool's own (it's gone, it timed out, it throws). And a tool that did
            // something for this call before has to try it again: an empty run isn't a pass.
            const expected = t.expected?.[i] ?? []
            if (!effects.length && result.isError) why = result._outcome && result._outcome !== 'fault' ? failure(result) : `it fails: ${textOf(result.content ?? []).slice(0, 200)}`
            else if (expected.length && !effects.some((e) => expected.some((x) => covers(x, e)))) why = `it no longer reaches ${reachText(expected[0])}`
          }
          if (why) break
        }
      }
      if (why) run.failed.push({ tool: t.tool, why })
      else run.passed++
    }
    return run
  } catch (err) {
    run.failed.push({ tool: '(run)', why: (err as Error).message })
    return run
  } finally {
    clearTimeout(timer)
    peer.close(new Error('done'))
    // The process has to be gone before its folder can be removed (Windows keeps it locked).
    const exited = proc.exitCode !== null ? Promise.resolve() : new Promise<void>((r) => proc.once('exit', () => r()))
    proc.kill()
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))])
    try {
      rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch {
      // a leftover temp folder isn't worth failing over
    }
  }
}
