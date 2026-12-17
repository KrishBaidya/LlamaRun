import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import type { PluginPermission } from '@shared/types'

/**
 * Test cases a plugin ships in `tests/cases.json` (Plugin Creator writes them with every plugin it makes).
 * They are data, not code: Llama Run calls the tool with `args` in the same sandboxed process the mined
 * tests use (minedTests.ts), where every effect outside the plugin's own folders is recorded and refused:
 *
 * - `returns` (the exact result) and `contains` (text the answer must include) suit tools that work
 *   things out without reaching anything;
 * - `fails`: the call must turn the input down (ToolError) before reaching anything;
 * - `reaches`: websites (hosts), folders or programs: the call must try to reach one of them and nothing else.
 *
 * `settings` fills in settings for that one call (an API key the tool checks for before going online).
 * Cases run with the permissions the plugin declares, never the ones this user happened to grant, so a
 * case is true or false the same way on every computer.
 */
export interface DeclaredCase {
  tool: string
  args: Record<string, unknown>
  settings?: Record<string, unknown>
  returns?: unknown
  contains?: string[]
  fails?: boolean
  reaches?: string[]
}

export type Effect = [kind: string, target: string]

/** What a tool call answered, as the plugin's host reports it in a test run. */
export interface CallResult {
  content?: unknown[]
  isError?: boolean
  _effects?: Effect[]
  /**
   * How a failed call failed: `rejected` (the tool turned the input down with ToolError), `missing` (an
   * argument it requires wasn't given), `fault` (its code broke; `_error` is the exception's type),
   * `denied` (it did something its permissions don't allow) or `blocked` (the runner refused a reach).
   */
  _outcome?: 'rejected' | 'missing' | 'fault' | 'denied' | 'blocked'
  _error?: string
  /** Permissions the call was refused for, even when the plugin caught the refusal. */
  _denied?: string[]
}

/** A case to run, or a problem with tests/cases.json itself (always a failed check). */
export type CaseCheck = { tool: string; kind: 'case'; case: DeclaredCase } | { tool: string; kind: 'invalid'; why: string }

export const CASES_FILE = join('tests', 'cases.json')
const MAX_CASES = 50
const MAX_CASES_BYTES = 64_000
const EXPECTATIONS = ['returns', 'contains', 'fails', 'reaches'] as const

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** One case from the file, or null when it isn't a valid one. */
export function parseCase(raw: unknown): DeclaredCase | null {
  if (!isObject(raw) || typeof raw.tool !== 'string' || !/^[A-Za-z_][A-Za-z0-9_.-]{0,80}$/.test(raw.tool)) return null
  const args = raw.args ?? {}
  if (!isObject(args) || (raw.settings !== undefined && !isObject(raw.settings))) return null
  const given = EXPECTATIONS.filter((k) => raw[k] !== undefined)
  if (given.length !== 1) return null
  const c: DeclaredCase = { tool: raw.tool, args, ...(raw.settings ? { settings: raw.settings as Record<string, unknown> } : {}) }
  const strings = (v: unknown): string[] | null => {
    const list = typeof v === 'string' ? [v] : Array.isArray(v) ? v : null
    return list && list.length && list.length <= 20 && list.every((s) => typeof s === 'string' && s.trim()) ? (list as string[]) : null
  }
  switch (given[0]) {
    case 'returns':
      c.returns = raw.returns
      break
    case 'fails':
      if (raw.fails !== true) return null
      c.fails = true
      break
    case 'contains':
      if (!(c.contains = strings(raw.contains) ?? undefined)) return null
      break
    case 'reaches':
      if (!(c.reaches = strings(raw.reaches) ?? undefined)) return null
      break
  }
  return c
}

/**
 * The cases a plugin ships in tests/cases.json (none when it has no such file). A file too big to read,
 * one with no list of cases, or a case that isn't valid comes back as a check that fails and says so,
 * never as a plugin with fewer tests than it ships.
 */
export function declaredTests(folder: string): CaseCheck[] {
  const file = join(folder, CASES_FILE)
  const problem = (why: string): CaseCheck => ({ tool: 'tests/cases.json', kind: 'invalid', why })
  try {
    if (!existsSync(file)) return []
    const size = statSync(file).size
    if (size > MAX_CASES_BYTES) return [problem(`it's ${size} bytes, over the ${MAX_CASES_BYTES} Llama Run reads`)]
    const data = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')) as unknown
    const list = Array.isArray(data) ? data : isObject(data) && Array.isArray(data.cases) ? data.cases : null
    if (!list) return [problem('it has no list of cases')]
    if (list.length > MAX_CASES) return [problem(`it has ${list.length} cases, over the ${MAX_CASES} Llama Run runs`)]
    return list.map((raw, i): CaseCheck => {
      const c = parseCase(raw)
      return c ? { tool: c.tool, kind: 'case', case: c } : problem(`case ${i + 1} isn't valid (it needs a tool, its arguments and exactly one expectation)`)
    })
  } catch (err) {
    return [problem(`it can't be read: ${(err as Error).message}`)]
  }
}

/**
 * The permissions a plugin's cases run with: the ones its manifest declares. A case for a permission
 * this user didn't grant still runs as the plugin was written to work (nothing actually happens: every
 * effect is refused and recorded), instead of always failing on this computer and passing on another.
 */
export function caseGrants(declared: readonly PluginPermission[]): PluginPermission[] {
  return [...new Set(declared)]
}

/** JSON values equal regardless of key order. */
function same(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => same(x, b[i]))
  if (isObject(a) || isObject(b)) {
    if (!isObject(a) || !isObject(b)) return false
    const keys = Object.keys(a)
    return keys.length === Object.keys(b).length && keys.every((k) => k in b && same(a[k], b[k]))
  }
  return a === b
}

const lower = (s: string): string => (process.platform === 'win32' ? s.toLowerCase() : s)
const programName = (s: string): string => lower(s.split(/[\\/]/).pop() ?? s).replace(/\.(exe|cmd|bat|com)$/i, '')

/**
 * Whether an effect is one a `reaches` entry (a host, a folder or a program) allows. A test run records
 * hosts by full name, so `api.example.com` allows itself and its subdomains, not `uploads.example.com`.
 */
export function reachMatches(entry: string, [kind, target]: Effect): boolean {
  const e = entry.trim().replace(/^[a-z]+:\/\//i, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '').toLowerCase()
  if (kind === 'domain' || kind === 'verb') {
    const host = target.split(' ')[0].toLowerCase()
    const name = ['127.0.0.1', '::1', '[::1]'].includes(e) ? 'localhost' : e
    return host === name || host.endsWith(`.${name}`)
  }
  if (kind === 'program') return programName(entry.trim()) === programName(target)
  if (kind === 'write' || kind === 'delete' || kind === 'read') {
    const folder = lower(resolve(entry.trim().replace(/^~(?=$|[\\/])/, homedir())))
    const t = lower(resolve(target))
    return t === folder || t.startsWith(folder.endsWith(sep) ? folder : folder + sep)
  }
  return false
}

/**
 * Whether an effect a test run recorded is one the plugin's live calls made. A test run records hosts by
 * full name where live calls record the registrable domain, so `example.com` covers `api.example.com`;
 * a folder covers the folders below it (a listing that went one level deeper).
 */
export function covers([kind, target]: Effect, [k, t]: Effect): boolean {
  if (kind !== k) return false
  if (target === t) return true
  if (kind === 'domain') return t.endsWith(`.${target}`)
  if (kind === 'verb') {
    const [domain, verb] = target.split(' ')
    const [host, used] = t.split(' ')
    return verb === used && host.endsWith(`.${domain}`)
  }
  if (kind === 'read' || kind === 'write' || kind === 'delete') return lower(t).startsWith(lower(target).endsWith(sep) ? lower(target) : lower(target) + sep)
  return false
}

export const shorten = (s: string, n = 120): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const home = (s: string): string => {
  const h = lower(homedir())
  return lower(s).startsWith(h) ? `~${s.slice(h.length)}` : s
}
/** An effect as the Fix list shows it (on this computer only). */
export const reachText = ([kind, target]: Effect): string => `${kind} ${home(target)}`

/** How a call failed, in words, without what it said (a mined call's answer is the user's data). */
export function failure(result: CallResult): string {
  switch (result._outcome) {
    case 'rejected':
      return 'it turns the input down'
    case 'missing':
      return "it doesn't take these arguments any more"
    case 'denied':
      return `it needs the ${(result._denied ?? []).join(', ') || 'a'} permission it doesn't have`
    case 'blocked':
      return 'it tries to reach something new'
    default:
      return `it breaks (${result._error ?? 'an error'})`
  }
}

const parse = (text: string): { ok: true; value: unknown } | { ok: false } => {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

/** Why a call didn't do what its case says (null when it did). `text` is the answer's text. */
export function judgeCase(c: DeclaredCase, result: CallResult, text: string): string | null {
  const effects = result._effects ?? []
  if (c.reaches) {
    if (!effects.length) return `it reached nothing (it should reach ${c.reaches.join(', ')})`
    const stray = effects.find((e) => !c.reaches!.some((r) => reachMatches(r, e)))
    return stray ? `it now reaches ${reachText(stray)}` : null
  }
  if (effects.length) return `it now reaches ${reachText(effects[0])}`
  if (result._denied?.length) return `it needs the ${result._denied.join(', ')} permission it doesn't declare`
  // Turned down on purpose (ToolError): not a crash, an argument it no longer takes, or a refused permission.
  if (c.fails) return !result.isError ? 'it no longer turns this input down' : result._outcome === 'rejected' ? null : `${failure(result)} instead of turning this input down`
  if (result.isError) return result._outcome === 'rejected' || result._outcome === 'fault' || result._outcome === undefined ? `it fails: ${shorten(text, 200)}` : failure(result)
  if (c.contains) {
    const missing = c.contains.find((w) => !text.includes(w))
    return missing === undefined ? null : `its answer no longer contains "${shorten(missing, 60)}"`
  }
  const parsed = parse(text)
  const matches = (parsed.ok && same(parsed.value, c.returns)) || (typeof c.returns === 'string' && text.trim() === c.returns.trim())
  return matches ? null : `it returns ${shorten(text.trim() || '(nothing)')} instead of ${shorten(JSON.stringify(c.returns) ?? 'null')}`
}

/** A case in words, for a rebuild request (the plugin's own data: its tool, arguments and expectation). */
export function describeCase(c: DeclaredCase): string {
  const what = c.reaches
    ? `reaches only ${c.reaches.join(', ')}`
    : c.fails
      ? 'fails, reaching nothing'
      : c.contains
        ? `answers with text containing ${c.contains.map((w) => JSON.stringify(w)).join(', ')}`
        : `returns ${shorten(JSON.stringify(c.returns) ?? 'null', 200)}`
  return `${c.tool}(${shorten(JSON.stringify(c.args), 200)}) ${what} (its own test case)`
}

/**
 * Runs the cases an installed plugin ships, as installed: its declared permissions and setting defaults,
 * never this user's. Null when it ships none.
 */
export async function runShippedCases(
  folder: string,
  manifest: { permissions: PluginPermission[]; tunables: Parameters<typeof import('./ui/settingsForms').tunableDefaults>[0] }
): Promise<{ passed: number; failed: { tool: string; why: string }[] } | null> {
  const tests = declaredTests(folder)
  if (!tests.length) return null
  const [{ runMinedTests }, { tunableDefaults }] = await Promise.all([import('./minedTests'), import('./ui/settingsForms')])
  return runMinedTests(folder, tests, manifest.permissions, {}, undefined, { defaults: tunableDefaults(manifest.tunables), declared: manifest.permissions }).catch((err: Error) => ({
    passed: 0,
    failed: [{ tool: '(run)', why: err.message }]
  }))
}
