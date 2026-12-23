import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { userDataPath } from '../paths'
import { settings } from '../settings'

/**
 * Commands in a sandbox, like Codex's workspace-write mode and Claude Code's
 * bash sandbox, built on Windows' integrity levels with no native code:
 * Windows starts a program at low integrity when its file is labelled low, and
 * everything it starts inherits that. So commands run through a low-labelled
 * copy of cmd.exe, and a low-integrity process can write only where the label
 * is low too: the skills workspace, the chat's project folder (labelled when
 * the sandbox first uses it) and the sandbox's own temp folder. It can still
 * read files and use the network; it can't change the rest of the user's files,
 * the registry outside its own corner, or processes at the normal level.
 * (Spike: a copy of cmd.exe labelled with `icacls /setintegritylevel low`
 * starts PowerShell at low integrity; writes outside low-labelled folders are
 * "Access denied"; bundled Python, TEMP and the network work.)
 */

export const sandboxOn = (): boolean => process.platform === 'win32' && settings.get('commandSandbox') === true

const dir = (): string => userDataPath('sandbox')
const launcher = (): string => join(dir(), 'cmd-low.exe')
const sandboxTemp = (): string => join(dir(), 'tmp')

const run = promisify(execFile)

/** What was labelled low this run, so each file or folder is labelled once. */
const labelled = new Map<string, Promise<unknown>>()

/** Labels a file, or a folder with everything in it, as low integrity (which takes a while for a big project). */
function label(path: string, folder: boolean): Promise<unknown> {
  let done = labelled.get(path)
  if (!done) {
    done = run('icacls', [path, '/setintegritylevel', folder ? '(OI)(CI)low' : 'low'], { windowsHide: true })
    done.catch(() => labelled.delete(path)) // tried again next time
    labelled.set(path, done)
  }
  return done
}

/** Before a sandboxed command starts: makes the low-integrity launcher and temp folder on first use, and lets such commands write in `writable`. */
export async function prepareSandbox(writable: string[]): Promise<void> {
  mkdirSync(sandboxTemp(), { recursive: true })
  if (!existsSync(launcher())) copyFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'), launcher())
  await Promise.all([label(launcher(), false), label(sandboxTemp(), true), ...writable.filter((folder) => existsSync(folder)).map((folder) => label(folder, true))])
}

/** PowerShell's -EncodedCommand: the command as base64 UTF-16LE, so nothing in it needs escaping through cmd. */
export const encodeCommand = (command: string): string => Buffer.from(command, 'utf16le').toString('base64')

/**
 * Starts a PowerShell command at low integrity (after prepareSandbox, which says
 * where it may write); its TEMP is the sandbox's own.
 */
export function spawnSandboxed(command: string, cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  const temp = sandboxTemp()
  const args = ['/d', '/s', '/c', `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encodeCommand(command)}`]
  return spawn(launcher(), args, { cwd, windowsHide: true, windowsVerbatimArguments: true, env: { ...env, TEMP: temp, TMP: temp, LLAMARUN_SANDBOX: '1' } })
}

/** A line for approval cards and results: what the sandbox lets this command change. */
export const sandboxNote = (writable: string[]): string => `Sandboxed: it can change files only in ${writable.join(' and ')}.`
