import { existsSync } from 'node:fs'
import { posix, win32 } from 'node:path'

/** The program the chat's terminal runs. */
export interface Shell {
  /** Its full path. */
  file: string
  args: string[]
  /** What the terminal's header calls it. */
  name: string
}

/**
 * PowerShell: PowerShell 7 when it's installed (on PATH, else where its installer puts it), else
 * the Windows PowerShell every Windows has. Elsewhere, the user's own login shell.
 */
export function defaultShell(env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = existsSync, platform: NodeJS.Platform = process.platform): Shell {
  if (platform === 'win32') {
    const path = env.PATH ?? env.Path ?? ''
    const programFiles = [env.ProgramFiles, env.ProgramW6432].filter((d): d is string => !!d)
    const pwsh = [
      ...path.split(';').filter(Boolean).map((dir) => win32.join(dir, 'pwsh.exe')),
      ...programFiles.map((dir) => win32.join(dir, 'PowerShell', '7', 'pwsh.exe'))
    ].find((file) => exists(file))
    if (pwsh) return { file: pwsh, args: ['-NoLogo'], name: 'PowerShell' }
    const windows = env.SystemRoot ?? env.windir ?? 'C:\\Windows'
    return { file: win32.join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), args: ['-NoLogo'], name: 'Windows PowerShell' }
  }
  const own = env.SHELL && posix.isAbsolute(env.SHELL) && exists(env.SHELL) ? env.SHELL : undefined
  const file = own ?? (platform === 'darwin' ? '/bin/zsh' : '/bin/bash')
  return { file, args: ['-l'], name: posix.basename(file) }
}

/** Variables Electron, npm (in development) and Llama Run itself set for their own use. */
const OWN = /^(ELECTRON_|LLAMARUN_|CHROME_CRASHPAD_|npm_)/
const OWN_NAMES = new Set(['INIT_CWD', 'ESBUILD_BINARY_PATH', 'ORIGINAL_XDG_CURRENT_DESKTOP'])

/**
 * The user's environment, as their shell would get it from Windows: without what Electron, npm
 * and Llama Run add for themselves, and with full color.
 */
export function shellEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !OWN.test(key) && !OWN_NAMES.has(key.toUpperCase())) out[key] = value
  }
  // Electron on Linux changes it for itself and keeps the user's here.
  if (env.ORIGINAL_XDG_CURRENT_DESKTOP) out.XDG_CURRENT_DESKTOP = env.ORIGINAL_XDG_CURRENT_DESKTOP
  out.COLORTERM = 'truecolor'
  out.TERM_PROGRAM = 'LlamaRun'
  return out
}
