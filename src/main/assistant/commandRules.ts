import { isAbsolute, resolve } from 'node:path'
import type { CommandRule } from '@shared/types'

/**
 * Which commands run without asking, the way OpenCode decides: rules with
 * wildcards that the user made ("Always allow `python *`"), checked against
 * every command in a command line, as PowerShell's own parser reads it
 * (shellParse.ts). Nothing here judges a command on its own: without a
 * matching rule, the user is asked. It fails closed: a line the checker can't
 * fully read asks, even when a rule matches part of it.
 */

/** One command in a command line. */
export interface ShellCommand {
  /** Its name as written, without quotes: Get-ChildItem, git, C:\Tools\x.exe. Null when it's worked out as it runs (`& $tool`). */
  name: string | null
  /** The command an alias stands for: ls -> Get-ChildItem. */
  alias?: string
  /** The command as written. */
  text: string
  /** Everything after the name. */
  args: string
  /** The first argument when it's a plain word (git's "status"). */
  sub?: string
}

/** What a command line runs. */
export type ShellParse =
  | {
      ok: true
      /** Every command, nested ones included: in { }, ( ) and $( ). */
      commands: ShellCommand[]
      /** .NET methods it calls: "[System.IO.File]::WriteAllText()", ".Delete()". */
      methods: string[]
      /** Files it redirects output into (> out.txt), as written; "" when the name is worked out as it runs. */
      writes: string[]
      /** It runs something no rule can name: a command named by a variable (& $x), a drive variable (${C:\x.txt}), `using module`. */
      opaque: boolean
      /** Why it is opaque, for the card: "sets $env:PATH, …", "defines a function, …". */
      reasons?: string[]
    }
  /** PowerShell can't read it, so running it would only fail with this. */
  | { ok: false; error: string }

/** Programs whose second word picks what they do, so a rule names both ("git status *", not "git *"). */
const SUBCOMMAND_PROGRAMS = new Set(['git', 'npm', 'npx', 'pnpm', 'yarn', 'pip', 'pip3', 'uv', 'docker', 'winget', 'choco', 'scoop', 'dotnet', 'cargo', 'gh', 'kubectl', 'conda'])

/** Commands that change the folder later relative paths start from. */
const MOVES = new Set(['set-location', 'push-location', 'pop-location'])

/** Any prefix of -Recurse PowerShell accepts: -r, -Rec, -Recurse. */
const RECURSE = String.raw`\s-r(e(c(u(r(s(e)?)?)?)?)?)?\b`

/** A drive, the Windows, Program Files or Users folder, or a home folder, however it's written: C:\, C:/, C:\*, C:\Users\me, ~\*, $env:USERPROFILE. */
const WHOLE = String.raw`["']?([a-z]:([\\/]+(windows|programdata|program files( \(x86\))?|users([\\/]+[^\\/\s"'*]+)?))?|~|\$home|\$\{?env:(userprofile|systemdrive|systemroot)\}?|%(userprofile|systemdrive|systemroot)%)[\\/]*(\*(\.\*)?)?["']?(?=[\s;,|&)]|$)`

/** One of Windows' own programs, by name or by its full path, with or without .exe. */
const systemProgram = (name: string, then = ''): RegExp => new RegExp(String.raw`(^|[\s;&|(]|(system32|syswow64)[\\/]+)${name}(\.exe|\.com)?(?![\w.-])["']?${then}`, 'i')

/**
 * Commands that are never run without asking, whatever the rules say: they can
 * wipe a disk, the system, or a whole folder tree (Hermes keeps a list like this).
 */
const HARDLINE: { pattern: RegExp; why: string }[] = [
  { pattern: systemProgram('format', String.raw`\s+[a-z]:`), why: 'formats a drive' },
  { pattern: systemProgram('diskpart'), why: 'partitions disks' },
  { pattern: systemProgram('(shutdown|stop-computer|restart-computer)'), why: 'shuts down or restarts the computer' },
  { pattern: systemProgram('reg', String.raw`\s+delete\s+["']?(hklm|hkey_local_machine)`), why: 'deletes system registry keys' },
  { pattern: systemProgram('bcdedit'), why: 'changes boot settings or wipes data' },
  { pattern: systemProgram('vssadmin', String.raw`\s+delete`), why: 'changes boot settings or wipes data' },
  { pattern: systemProgram('cipher', String.raw`\s+\/w`), why: 'changes boot settings or wipes data' },
  { pattern: new RegExp(String.raw`(^|[\s;&|])rm\s+-[a-z]*r[a-z]*\s+(.*\s)?(["']?\/\*?["']?(\s|$)|${WHOLE})`, 'i'), why: 'deletes a whole drive or home folder' },
  {
    pattern: new RegExp(String.raw`(^|[\s;&|])(remove-item|rm|ri|del|erase|rd|rmdir)\b(?=.*(${RECURSE}|\/s\b)).*[\s,:]${WHOLE}`, 'i'),
    why: 'deletes a whole drive or home folder'
  }
]

/** The parts of a command line: split at ;, &&, ||, | and newlines outside quotes. Only for when PowerShell can't read it. */
export function splitCommands(command: string): string[] {
  const parts: string[] = []
  let current = ''
  let quote: string | null = null
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (quote) {
      current += c
      if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
      current += c
      continue
    }
    const two = command.slice(i, i + 2)
    if (two === '&&' || two === '||') {
      parts.push(current)
      current = ''
      i++
      continue
    }
    if (c === ';' || c === '|' || c === '\n' || c === '\r') {
      parts.push(current)
      current = ''
      continue
    }
    current += c
  }
  parts.push(current)
  return parts.map((p) => p.trim()).filter(Boolean)
}

/** A rule's pattern against one command: whole match, * for anything, and "x *" also matches "x" alone. */
export function matchesPattern(pattern: string, command: string): boolean {
  const escaped = pattern
    .trim()
    .split('*')
    .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
  const re = new RegExp(`^${escaped}$`, 'is')
  if (re.test(command.trim())) return true
  return pattern.trim().endsWith(' *') && command.trim().toLowerCase() === pattern.trim().slice(0, -2).toLowerCase()
}

/** Why a command is never run without asking, if it is one of those. PowerShell reads en, em and horizontal-bar dashes as "-". */
export function hardline(command: string): string | null {
  const plain = command.replace(/[\u2013\u2014\u2015]/g, '-')
  for (const { pattern, why } of HARDLINE) if (pattern.test(plain)) return why
  return null
}

/** A network (UNC) path in a command line: \\server\share or //server/share, not a URL's "://". */
const NETWORK_PATH = /(^|[\s'"(=,;|>])(\\\\|\/\/)[^\\/\s'"]/

/** Whether a path is a network (UNC) path, \\?\ and \\.\ paths included. */
export const isNetworkPath = (path: string): boolean => /^[\\/]{2}/.test(path.trim().replace(/^["']/, ''))

/**
 * Whether the command uses shell syntax the splitter can't see through: command substitution ($(…), `…`,
 * <(…)), expansions that run code (${…}, @(…)), a lone &, redirection into a file, or an unquoted ( or {.
 * Only for when PowerShell can't read the command (not on Windows, or its parser didn't answer).
 */
export function beyondRules(command: string): boolean {
  if (/\$\(|`|\$\{|@\(|<\(|>\(/.test(command)) return true
  // Quotes the splitter doesn't know: PowerShell reads curly quotes as quotes.
  if (/[\u2018-\u201f]/.test(command)) return true
  // Outside quotes: & that isn't && and isn't a leading call operator, and > or < that writes or reads a file.
  let quote: string | null = null
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (quote) {
      if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
      continue
    }
    if (c === '(' || c === '{') return true
    if (c === '&') {
      if (command[i + 1] === '&') {
        i++
        continue
      }
      const before = command.slice(0, i)
      const startOfPart = /(^|[;|\n]|&&|\|\|)\s*$/.test(before)
      if (startOfPart || /\d?>$/.test(before)) continue // `& "x.exe"` or 2>&1
      return true
    }
    if (c === '>' || c === '<') {
      const rest = command.slice(i)
      if (/^>&\d/.test(rest) || /^>>?\s*(\$null|\/dev\/null|nul)(\s|$)/i.test(rest)) continue
      return true
    }
  }
  return false
}

/** A command line read without PowerShell: split at ; && || | and newlines, and anything the splitter can't see through asks. */
export function parseWithoutPowerShell(command: string): ShellParse {
  const commands = splitCommands(command).map((part): ShellCommand => {
    const words = part.match(/"[^"]*"|'[^']*'|\S+/g) ?? []
    const call = words[0] === '&' || words[0] === '.' ? 1 : 0
    const head = words[call] ?? ''
    const sub = words[call + 1]
    return {
      name: head.replace(/^["']|["']$/g, '') || null,
      text: part,
      args: part.slice(part.indexOf(head) + head.length).trim(),
      ...(sub && /^[\w.:-]+$/.test(sub) && !sub.startsWith('-') ? { sub } : {})
    }
  })
  return { ok: true, commands, methods: [], writes: [], opaque: beyondRules(command) }
}

/** The ways a rule may name a command: as written, by its name and arguments, by what its alias stands for, and without .exe. */
function forms(c: ShellCommand): string[] {
  const out = [c.text]
  if (!c.name) return out
  const rest = c.args ? ` ${c.args}` : ''
  const bare = !/[\\/]/.test(c.name) && /\.exe$/i.test(c.name) ? c.name.slice(0, -4) : undefined
  for (const name of [c.name, c.alias, bare]) if (name) out.push(name + rest)
  return out
}

/** The rule "Always allow" saves for a command: the real command (what an alias stands for), and git-like tools' subcommand. */
function ruleFor(c: ShellCommand): string {
  const name = c.alias ?? (/[\\/]/.test(c.name!) ? c.name! : c.name!.replace(/\.exe$/i, ''))
  const program = name.split(/[\\/]/).pop()!.replace(/\.exe$/i, '').toLowerCase()
  return SUBCOMMAND_PROGRAMS.has(program) && c.sub ? `${name} ${c.sub} *` : `${name} *`
}

/**
 * Where a redirect writes: a full path, or "" when that's only known as it runs. Nothing is filled in: a variable,
 * a leading `~` or a wildcard names the file only as it runs. PowerShell expands `~` only at the start: inside a
 * path it's part of an 8.3 name (C:\PROGRA~1, C:\Users\RUNNER~1), and the write check judges where that leads.
 */
function target(written: string, cwd: string | undefined, moved: boolean): string | null {
  const t = written.trim().replace(/^["']|["']$/g, '')
  if (/^(nul|\$null|\/dev\/null)$/i.test(t)) return null
  if (!t || t.startsWith('~') || /[$`*?[]/.test(t)) return ''
  if (isNetworkPath(t)) return t
  if (isAbsolute(t)) return resolve(t)
  // After a cd, a relative path starts somewhere else.
  return cwd && !moved ? resolve(cwd, t) : ''
}

export interface DecideOptions {
  /** Rules allowed for this chat only ("Allow for this chat"). */
  chatAllowed?: string[]
  /** Whether a redirect may write this file without asking: as for the file tools (the workspace and allowed folders; the chat's folder only in Accept edits). */
  canWrite?: (path: string) => boolean
  /** Where the command starts: relative redirects land here. */
  cwd?: string
}

export type Decision =
  | { effect: 'allow' }
  | { effect: 'deny'; rule: string }
  | { effect: 'invalid'; error: string }
  | {
      effect: 'ask'
      /** One of the commands that always ask, and why. */
      hardline?: string
      /** Part of it is named only as it runs, or the checker can't fully read it, so no rule can cover it. */
      opaque?: boolean
      /** Why, for the card (with opaque). */
      reasons?: string[]
      /** The rules that would let it run from now on, for "Always allow" and "Allow for this chat". */
      rules: string[]
      /** Files it writes where writes aren't free ("" for one named only as it runs). */
      writes: string[]
    }

/**
 * Allow when every command and method in the line matches an allow rule and it
 * writes files only where writes are free; deny when any matches a deny rule
 * (deny wins); ask otherwise, and always for the hardline list, a line the
 * checker can't fully read, a line with no command a rule can name, and a
 * network path (looking one up can send the user's Windows sign-in there).
 */
export function decide(command: string, parsed: ShellParse, rules: CommandRule[], options: DecideOptions = {}): Decision {
  if (!parsed.ok) return { effect: 'invalid', error: parsed.error }
  const deny = rules.filter((r) => r.effect === 'deny').map((r) => r.pattern)
  const items = [...parsed.commands.map(forms), ...parsed.methods.map((m) => [m])]
  for (const item of items) {
    const rule = deny.find((p) => item.some((f) => matchesPattern(p, f)))
    if (rule) return { effect: 'deny', rule }
  }
  const why = hardline(command) ?? parsed.commands.map((c) => (c.alias ? hardline(`${c.alias} ${c.args}`) : null)).find(Boolean) ?? null
  if (why) return { effect: 'ask', hardline: why, rules: [], writes: [] }
  const allowed = [...rules.filter((r) => r.effect === 'allow').map((r) => r.pattern), ...(options.chatAllowed ?? [])]
  const covered = (item: string[]): boolean => item.some((f) => allowed.some((p) => matchesPattern(p, f)))
  const needed: string[] = []
  for (const c of parsed.commands) {
    if (!c.name || covered(forms(c))) continue
    const rule = ruleFor(c)
    if (!needed.includes(rule)) needed.push(rule)
  }
  for (const m of parsed.methods) if (!covered([m]) && !needed.includes(m)) needed.push(m)
  const moved = parsed.commands.some((c) => MOVES.has((c.alias ?? c.name ?? '').toLowerCase()))
  const writes = [
    ...new Set(
      parsed.writes
        .map((w) => target(w, options.cwd, moved))
        .filter((p): p is string => p !== null)
        .filter((p) => !p || isNetworkPath(p) || !options.canWrite?.(p))
    )
  ]
  const reasons = [...(parsed.reasons ?? [])]
  if (parsed.opaque && !reasons.length) reasons.push('part of it is a command named only as it runs')
  if (NETWORK_PATH.test(command) || writes.some(isNetworkPath)) reasons.push('it names a network path, and looking one up can send your Windows sign-in to that computer')
  if (!parsed.commands.length && !parsed.methods.length) reasons.push('it runs no command a rule can name')
  if (reasons.length) return { effect: 'ask', opaque: true, reasons, rules: [], writes }
  if (!needed.length && !writes.length) return { effect: 'allow' }
  return { effect: 'ask', rules: needed, writes }
}
