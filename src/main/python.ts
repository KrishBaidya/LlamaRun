import { spawn } from 'node:child_process'
import { killTree } from './assistant/processes'
import { pythonExecutable } from './paths'

interface RunOptions {
  cwd?: string
  /** Added to Llama Run's own environment. */
  env?: NodeJS.ProcessEnv
  /** Stopping the reply that started it ends the program too, with everything it started. */
  signal?: AbortSignal
}

/** Runs a program to its end and returns what it printed (its errors too); when it fails, that is the error's message. */
export function runProgram(command: string, args: string[], { cwd, env, signal }: RunOptions = {}): Promise<string> {
  if (signal?.aborted) return Promise.reject(new Error('Stopped'))
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, { cwd, windowsHide: true, env: { ...process.env, ...env } })
    const stop = (): void => killTree(proc)
    signal?.addEventListener('abort', stop, { once: true })
    let out = ''
    for (const stream of [proc.stdout, proc.stderr]) stream.setEncoding('utf8').on('data', (text: string) => (out += text))
    proc.on('error', reject)
    // "close", not "exit": the last of the output can come after the exit.
    proc.on('close', (code) => {
      signal?.removeEventListener('abort', stop)
      if (code === 0) resolve(out)
      else reject(new Error(signal?.aborted ? 'Stopped' : out.trim() || `${command} exited with ${code}`))
    })
  })
}

/** Runs the bundled Python to its end (see runProgram), without the user's own site-packages. */
export const runPython = (args: string[], options: RunOptions = {}): Promise<string> =>
  runProgram(pythonExecutable(), args, { ...options, env: { PYTHONNOUSERSITE: '1', ...options.env } })

/**
 * Installs packages into `target` with the bundled Python's pip. Only prebuilt wheels are accepted, with pip's
 * own config files and environment ignored, so installing never runs a package's build scripts.
 */
export const pipInstall = (target: string, packages: string[], signal?: AbortSignal): Promise<string> =>
  runPython(
    ['-s', '-m', 'pip', 'install', '--isolated', '--disable-pip-version-check', '--no-input', '--upgrade', '--only-binary=:all:', '--target', target, ...packages],
    { signal }
  )
