import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pythonExecutable, sdkDir } from '../paths'

/**
 * The static check Llama Run runs before it changes an AI-built plugin on its own
 * (sdk/python/changecheck.py). It parses the old and new code with the bundled Python in
 * isolated mode and runs none of it. A flag means the change adds a new kind of power,
 * reaches somewhere new or touches what flows into a delete or a program, so it waits for you.
 */

const TIMEOUT_MS = 60_000

function python(args: string[]): Promise<string> {
  return new Promise((done, fail) => {
    // -I: no user site, no environment, no script folder; the working folder is a neutral one.
    const proc = spawn(pythonExecutable(), ['-I', '-B', join(sdkDir(), 'changecheck.py'), ...args], {
      cwd: tmpdir(),
      env: { SYSTEMROOT: process.env.SYSTEMROOT ?? '', PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      windowsHide: true
    })
    let out = ''
    let err = ''
    const timer = setTimeout(() => proc.kill(), TIMEOUT_MS)
    proc.stdout.on('data', (d) => (out += d))
    proc.stderr.on('data', (d) => (err += d))
    proc.on('error', (e) => {
      clearTimeout(timer)
      fail(e)
    })
    proc.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) done(out)
      else fail(new Error(`change check failed: ${err.trim().split('\n').pop() ?? code}`))
    })
  })
}

export interface CheckResult {
  /** Reasons the change has to wait for you; none means Llama Run may apply it. */
  flags: string[]
  notes: string[]
}

/**
 * Compares two copies of a plugin. `narrow` (a repair a cloud model wrote) also flags new calls and edits
 * near risky calls. `split` (the default) leaves where calls go to the live watch (reach.ts).
 */
export async function checkChange(oldDir: string, newDir: string, narrow = false, split = true): Promise<CheckResult> {
  try {
    const parsed = JSON.parse(await python(['check', oldDir, newDir, ...(narrow ? ['--narrow'] : []), ...(split ? ['--split'] : [])])) as CheckResult
    return { flags: parsed.flags ?? [], notes: parsed.notes ?? [] }
  } catch (err) {
    // A check that can't run never lets a change through on its own.
    return { flags: [`the check couldn't run (${(err as Error).message})`], notes: [] }
  }
}

export interface CodeView {
  /** The file with comments dropped and docstrings and long strings as ⟦sN⟧ tokens, line for line. */
  view: string
  /** token → [first line, last line, the original text]. */
  spans: Record<string, [number, number, string]>
}

/** What the repairer may read of each file (paths are absolute). Files that don't parse are left out. */
export async function codeViews(paths: string[]): Promise<Record<string, CodeView>> {
  if (!paths.length) return {}
  const parsed = JSON.parse(await python(['view', ...paths])) as Record<string, CodeView | { error: string }>
  const out: Record<string, CodeView> = {}
  for (const [path, v] of Object.entries(parsed)) if ('view' in v) out[path] = v
  return out
}

export interface StaticTargets {
  hosts: string[]
  paths: string[]
  programs: string[]
}

/** Where a plugin's code says it goes: websites, paths and programs written in it (the start of its baseline). */
export async function staticTargets(folder: string): Promise<StaticTargets> {
  try {
    return JSON.parse(await python(['targets', folder])) as StaticTargets
  } catch {
    return { hosts: [], paths: [], programs: [] }
  }
}

/** Capability imports (subprocess, socket, ctypes…) anywhere in a folder. */
export async function capabilityImports(folder: string): Promise<string[]> {
  return (JSON.parse(await python(['imports', folder])) as { imports: string[] }).imports
}

/** Whether a tool makes no risky call at all, so trying it again after a fix is safe. */
export async function isReadOnlyTool(folder: string, tool: string): Promise<boolean> {
  try {
    return (JSON.parse(await python(['readonly', folder, tool])) as { readonly: boolean }).readonly === true
  } catch {
    return false
  }
}

export interface LineEdit {
  /** First line replaced (1-based). */
  from: number
  /** Last line replaced; from - 1 inserts before `from`. */
  to: number
  code: string
}

/**
 * Applies the repairer's line edits (written against the view) to the real file. Hidden strings
 * come back where their ⟦sN⟧ token is; an edit that cuts a hidden string in half, or drops one it
 * covers, is refused.
 */
export function applyLineEdits(original: string, view: CodeView, edits: LineEdit[]): string {
  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  const lines = original.split(/\r?\n/)
  const sorted = [...edits].sort((a, b) => b.from - a.from)
  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i]
    if (!Number.isInteger(e.from) || !Number.isInteger(e.to) || e.from < 1 || e.to < e.from - 1 || e.to > lines.length || e.from > lines.length + 1)
      throw new Error(`lines ${e.from}-${e.to} aren't in the file`)
    if (i > 0 && e.to >= sorted[i - 1].from) throw new Error(`edits at line ${e.from} and ${sorted[i - 1].from} overlap`)
  }
  for (const e of sorted) {
    let code = String(e.code ?? '')
    for (const [token, [first, last, text]] of Object.entries(view.spans)) {
      const covers = first <= e.to && last >= e.from
      const quoted = new RegExp(`(['"])${token}\\1`, 'g')
      if (covers && (first < e.from || last > e.to)) throw new Error(`the edit at line ${e.from} cuts a string it can't see in half`)
      if (covers && !quoted.test(code)) throw new Error(`the edit at line ${e.from} drops a string it can't see (${token})`)
      code = code.replace(quoted, () => text)
    }
    if (code.includes('⟦s')) throw new Error('the edit names a hidden string that isn’t in the file')
    const replacement = code === '' ? [] : code.replace(/\r?\n$/, '').split(/\r?\n/)
    lines.splice(e.from - 1, e.to - e.from + 1, ...replacement)
  }
  return lines.join(eol)
}
