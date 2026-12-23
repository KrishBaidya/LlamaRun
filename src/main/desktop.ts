import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { pythonExecutable, sdkDir } from './paths'

/**
 * Llama Run's own Windows calls: open windows, the clipboard, pasting, emptying the Recycle Bin and shell
 * icons, made by sdk/python/desktop.py with the bundled Python. That helper is the app's, started here and
 * fed only what coreActions decided may happen; plugins never reach it except through those checks.
 */

export type DesktopMethod =
  | 'list_windows'
  | 'focus_window'
  | 'clipboard_sequence'
  | 'clipboard_read'
  | 'clipboard_write'
  | 'send_paste'
  | 'empty_recycle_bin'
  | 'shell_icon'

let helper: { proc: ChildProcessWithoutNullStreams; pending: Map<number, { done: (v: unknown) => void; fail: (e: Error) => void }> } | null = null
let nextId = 1

function start(): NonNullable<typeof helper> {
  const proc = spawn(pythonExecutable(), ['-I', '-B', join(sdkDir(), 'desktop.py')], { windowsHide: true })
  const pending = new Map<number, { done: (v: unknown) => void; fail: (e: Error) => void }>()
  const me = { proc, pending }
  createInterface({ input: proc.stdout }).on('line', (line) => {
    let reply: { id?: number; result?: unknown; error?: string }
    try {
      reply = JSON.parse(line)
    } catch {
      return
    }
    const waiting = pending.get(Number(reply.id))
    if (!waiting) return
    pending.delete(Number(reply.id))
    if (reply.error) waiting.fail(new Error(reply.error))
    else waiting.done(reply.result ?? null)
  })
  proc.stderr.resume()
  const gone = (why: string): void => {
    if (helper === me) helper = null
    for (const w of pending.values()) w.fail(new Error(`Llama Run's Windows helper stopped (${why})`))
    pending.clear()
  }
  proc.on('error', (err) => gone(err.message))
  // Writing to a helper that just stopped: `exit` fails the calls that wait for it.
  proc.stdin.on('error', () => undefined)
  proc.on('exit', (code) => gone(`exit ${code}`))
  return me
}

/** Has the helper make one call; it is started on first use and again after it stops. */
export function desktopCall(method: DesktopMethod, params: Record<string, unknown> = {}): Promise<unknown> {
  if (process.platform !== 'win32') return Promise.reject(new Error('Only on Windows'))
  if (!helper) helper = start()
  const { proc, pending } = helper
  const id = nextId++
  return new Promise((done, fail) => {
    pending.set(id, { done, fail })
    proc.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
  })
}
