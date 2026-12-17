import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { logsDir } from './paths'

type CrashReporter = (kind: string, err: unknown) => void

let reporter: CrashReporter | null = null

/** Also send each crash on (analytics), once the rest of the app has loaded. */
export function reportCrashesTo(report: CrashReporter): void {
  reporter = report
}

/** Writes an error to logs/crash.log and the console. Light enough to use before the app is ready. */
export function logCrash(kind: string, err: unknown): void {
  try {
    mkdirSync(logsDir(), { recursive: true })
    const detail = err instanceof Error ? `${err.message}\n${err.stack}` : String(err)
    appendFileSync(join(logsDir(), 'crash.log'), `${new Date().toISOString()} [${kind}] ${detail}\n\n`)
  } catch {
    // nothing else we can do
  }
  console.error(`[${kind}]`, err)
  reporter?.(kind, err)
}
