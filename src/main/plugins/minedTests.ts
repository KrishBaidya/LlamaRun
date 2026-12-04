import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { PluginPermission } from '@shared/types'
import { readJson, writeJson } from '../jsonFile'
import { pythonExecutable, sdkDir, userDataPath } from '../paths'
import { isReadOnlyTool } from './changeCheck'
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
 * folder actually happens. The recorded arguments and results are the user's data: they stay on
 * this machine and are never given to a model (only shapes are, see describeTests).
 */

export const MIN_SAMPLES = 5
const KEEP = 20
const MAX_TEXT = 4000
const RUN_TIMEOUT_MS = 90_000
const CALL_TIMEOUT_MS = 20_000

export type Effect = [kind: string, target: string]

interface Sample {
  at: number
  args: Record<string, unknown>
  text: string
  effects: Effect[]
}

interface Store {
  tools: Record<string, Sample[]>
}

const safe = (id: string): string => id.replace(/[^A-Za-z0-9_.-]/g, '_')
const pathOf = (id: string): string => userDataPath('PluginTests', `${safe(id)}.json`)
const load = (id: string): Store => ({ tools: {}, ...readJson<Partial<Store>>(pathOf(id), {}) })

function textOf(content: unknown[]): string {
  return content
    .map((c) => (c && typeof c === 'object' && (c as { type?: string }).type === 'text' ? String((c as { text?: unknown }).text ?? '') : ''))
    .join('\n')
    .slice(0, MAX_TEXT)
}

/** A successful tool call (not an error): kept as a sample for that tool. */
export function recordCall(id: string, tool: string, args: Record<string, unknown>, content: unknown[], effects: Effect[] = [], now = Date.now()): void {
  const argsText = JSON.stringify(args ?? {})
  if (argsText.length > MAX_TEXT) return
  const s = load(id)
  s.tools[tool] = [...(s.tools[tool] ?? []), { at: now, args: JSON.parse(argsText), text: textOf(content), effects: effects.slice(0, 50) }].slice(-KEEP)
  mkdirSync(dirname(pathOf(id)), { recursive: true })
  writeJson(pathOf(id), s)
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
  | { tool: string; kind: 'shape'; shape: Shape | 'text'; samples: Record<string, unknown>[] }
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
  for (const [tool, samples] of Object.entries(load(id).tools)) {
    if (samples.length < MIN_SAMPLES) continue
    const recent = samples.slice(-MIN_SAMPLES).map((s) => s.args)
    if (await isReadOnlyTool(folder, tool)) {
      const parsed = samples.map((s) => parse(s.text))
      const shape = parsed.every((p) => p.ok) ? parsed.map((p) => shapeOf((p as { value: unknown }).value)).reduce(mergeShape) : 'text'
      out.push({ tool, kind: 'shape', shape, samples: recent })
    } else {
      const allowed = new Map<string, Effect>()
      for (const s of samples) for (const e of s.effects) allowed.set(e.join('\u0000'), e)
      out.push({ tool, kind: 'effects', allowed: [...allowed.values()], samples: recent, expected: samples.slice(-MIN_SAMPLES).map((s) => s.effects) })
    }
  }
  return out
}

/** The tests without the user's data, for the ledger a regeneration is written from. */
export function describeTests(tests: MinedTest[]): string[] {
  return tests.map((t) =>
    t.kind === 'shape'
      ? `${t.tool} keeps returning ${t.shape === 'text' ? 'non-empty text' : `JSON shaped like ${JSON.stringify(t.shape)}`}`
      : `${t.tool} reaches only: ${t.allowed.map(([k, target]) => `${k} ${target.replace(homedir(), '~')}`).join(', ') || 'nothing outside its own folder'}`
  )
}

export interface TestRun {
  passed: number
  failed: { tool: string; why: string }[]
}

/**
 * Runs the tests against a copy of a plugin (a staged change, a regenerated plugin) in its own process,
 * with every effect refused and recorded. The process gets a fresh data folder.
 */
/**
 * `deps`: the installed plugin's packages (.deps), for a staged copy that has none of its own, so a change
 * that imports a library the plugin already uses loads the way it will once installed.
 */
export async function runMinedTests(folder: string, tests: MinedTest[], grants: PluginPermission[], settings: Record<string, unknown> = {}, deps?: string): Promise<TestRun> {
  const run: TestRun = { passed: 0, failed: [] }
  if (!tests.length) return run
  const data = mkdtempSync(join(tmpdir(), 'llamarun-mined-'))
  const watchFile = join(data, 'watch.json')
  writeFileSync(watchFile, JSON.stringify({ abort: true, home: homedir() }))
  const proc = spawn(
    pythonExecutable(),
    ['-I', '-X', 'utf8', '-B', '-u', join(sdkDir(), 'plugin_host.py'), '--plugin', folder, '--data', join(data, 'd'), '--grants', grants.join(','), '--watch', watchFile, ...(deps && existsSync(deps) ? ['--deps', deps] : [])],
    { env: pluginEnv(grants, join(data, 'd')), cwd: data, windowsHide: true }
  )
  // The plugin may ask the app for things while it loads or runs: its saved settings, as in a normal run; everything else gets an empty answer.
  const answers: Record<string, () => unknown> = { 'settings.register': () => settings, 'settings.values': () => settings }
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
    for (const t of tests) {
      let why: string | null = null
      for (const [i, args] of t.samples.entries()) {
        const result = await withTimeout(peer.request<{ content?: unknown[]; isError?: boolean; _effects?: Effect[] }>('tools.call', { name: t.tool, arguments: args })).catch((err: Error) => ({
          content: [{ type: 'text', text: err.message }],
          isError: true,
          _effects: [] as Effect[]
        }))
        const effects = result._effects ?? []
        if (t.kind === 'shape') {
          if (effects.length) why = `it now reaches ${effects[0].join(' ')}`
          else if (result.isError) why = `it fails: ${textOf(result.content ?? []).slice(0, 200)}`
          else if (t.shape === 'text') why = textOf(result.content ?? []).trim() ? null : 'it returns nothing'
          else {
            const p = parse(textOf(result.content ?? []))
            why = p.ok ? misfit(p.value, t.shape) : 'it no longer returns JSON'
          }
        } else {
          const allowed = new Set(t.allowed.map((e) => e.join('\u0000')))
          const stray = effects.find((e) => !allowed.has(e.join('\u0000')))
          // Refused effects end the call with an error, so an error with an attempt recorded is the sandbox's;
          // one with none is the tool's own (it's gone, it timed out, it throws). And a tool that did
          // something for this call before has to try it again: an empty run isn't a pass.
          const expected = t.expected?.[i] ?? []
          const wanted = new Set(expected.map((e) => e.join('\u0000')))
          if (stray) why = `it now reaches ${stray.join(' ')}`
          else if (!effects.length && result.isError) why = `it fails: ${textOf(result.content ?? []).slice(0, 200)}`
          else if (expected.length && !effects.some((e) => wanted.has(e.join('\u0000')))) why = `it no longer reaches ${expected[0].join(' ')}`
        }
        if (why) break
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
