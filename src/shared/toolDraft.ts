/**
 * What a tool call being written is about to do, for the line at the end of a running reply
 * ("Editing studio.py…"). Models stream a call's arguments as JSON text; until it's complete
 * the text doesn't parse, so string values are read out of it as far as they go (DraftArgs).
 */

const ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }
const SPECIAL = /["\\]/g

/**
 * Reads a call's JSON arguments as they stream in, one piece at a time, keeping its place between
 * pieces: each piece is read once, so even a whole file in an argument costs no more than reading
 * it once. Keeps the top-level string values (those `keep` accepts, or all), with a value still
 * being written as far as it goes; numbers, nested objects and values it doesn't keep are skipped
 * without being kept.
 */
export class DraftArgs {
  /** The kept values so far. The first of a repeated key wins. */
  readonly values: Record<string, string> = {}
  private depth = 0
  private dead = false
  /** At the top level: what comes next. */
  private expect: 'key' | 'colon' | 'value' | 'scalar' | 'comma' = 'key'
  private inString = false
  /** The string being read: a key, a value kept, or one skipped (a value not kept, or nested). */
  private role: 'key' | 'keep' | 'skip' = 'skip'
  private escape = false
  /** Hex digits of a \u escape so far, across pieces. */
  private hex: string | null = null
  private key = ''
  private text = ''
  private readonly done = new Set<string>()

  constructor(private readonly keep?: ReadonlySet<string>) {}

  /** Reads the next piece; true when a kept value changed. */
  push(piece: string): boolean {
    let changed = false
    let i = 0
    while (i < piece.length && !this.dead) {
      if (this.inString) {
        if (this.hex !== null) {
          const take = Math.min(4 - this.hex.length, piece.length - i)
          this.hex += piece.slice(i, i + take)
          i += take
          if (this.hex.length === 4) {
            const code = Number.parseInt(this.hex, 16)
            this.hex = null
            if (Number.isFinite(code)) changed = this.add(String.fromCharCode(code)) || changed
          }
          continue
        }
        if (this.escape) {
          this.escape = false
          const c = piece[i++]
          if (c === 'u') this.hex = ''
          else changed = this.add(ESCAPES[c] ?? c) || changed
          continue
        }
        // Straight to the next quote or backslash: everything before it is the string itself.
        SPECIAL.lastIndex = i
        const at = SPECIAL.exec(piece)?.index ?? piece.length
        if (at > i) changed = this.add(piece.slice(i, at)) || changed
        i = at
        if (i >= piece.length) break
        if (piece[i++] === '\\') this.escape = true
        else changed = this.close() || changed
        continue
      }
      const c = piece[i++]
      if (c === ' ' || c === '\n' || c === '\r' || c === '\t') continue
      if (this.depth === 0) {
        // Only an object's keys are arguments.
        if (c === '{') this.depth = 1
        else this.dead = true
        continue
      }
      if (this.depth > 1) {
        if (c === '"') this.open('skip')
        else if (c === '{' || c === '[') this.depth++
        else if (c === '}' || c === ']') {
          if (--this.depth === 1) this.expect = 'comma'
        }
        continue
      }
      // The top level.
      if (c === '}') this.dead = true
      else if (c === ',') this.expect = 'key'
      else if (c === ':') this.expect = 'value'
      else if (c === '"') {
        if (this.expect === 'key') this.open('key')
        else if (this.expect === 'value') this.open(!this.done.has(this.key) && (!this.keep || this.keep.has(this.key)) ? 'keep' : 'skip')
      } else if (this.expect === 'value' && (c === '{' || c === '[')) {
        this.depth = 2
      } else if (this.expect === 'value') {
        this.expect = 'scalar'
      }
    }
    return changed
  }

  private open(role: 'key' | 'keep' | 'skip'): void {
    this.inString = true
    this.role = role
    this.text = ''
  }

  private add(text: string): boolean {
    if (this.role === 'skip') return false
    this.text += text
    if (this.role === 'key') return false
    this.values[this.key] = this.text
    return true
  }

  private close(): boolean {
    this.inString = false
    if (this.role === 'key') {
      this.key = this.text
      this.expect = 'colon'
      return false
    }
    if (this.depth === 1) this.expect = 'comma'
    if (this.role !== 'keep') return false
    this.done.add(this.key)
    // An empty value is kept too, once it's complete.
    const fresh = !(this.key in this.values)
    this.values[this.key] = this.text
    return fresh
  }
}

const PATH_KEYS = ['path', 'file_path', 'filePath', 'file', 'filename', 'target']

/** The arguments draftLabel reads: all a call being written needs to keep. */
export const LABEL_KEYS: ReadonlySet<string> = new Set([...PATH_KEYS, 'pattern', 'plugin'])

/** What each built-in tool is doing, as a verb. Others say "Preparing <tool>". */
const VERBS: Record<string, string> = {
  edit_file: 'Editing',
  write_file: 'Writing',
  read_file: 'Reading',
  file_grep: 'Searching',
  run_code: 'Writing code',
  run_command: 'Writing a command',
  skill_create: 'Writing a skill',
  skill_run_script: 'Running a script',
  plugin_source: 'Reading',
  plugin_evolve: 'Changing',
  memory_save: 'Saving a memory',
  memory_update: 'Updating a memory',
  todo_update: 'Updating the plan',
  routine_create: 'Setting up a routine',
  routine_update: 'Changing a routine',
  ask_user: 'Writing a question',
  notify_user: 'Writing a notification',
  chat_search: 'Searching your chats'
}

function baseName(path: string): string {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || path
}

/** "Editing studio.py", "Searching for text button", "Preparing github › create_issue". */
export function draftLabel(name: string, args: Record<string, unknown>, server?: string): string {
  const verb = VERBS[name]
  const path = PATH_KEYS.map((k) => args[k]).find((v): v is string => typeof v === 'string' && v.trim().length > 0)
  if (verb) {
    if (path && name !== 'file_grep') return `${verb} ${baseName(path.trim())}`
    if (name === 'file_grep' && typeof args.pattern === 'string' && args.pattern) return `Searching for ${short(args.pattern)}`
    if (name === 'plugin_source' && typeof args.plugin === 'string' && args.plugin) return `Reading ${short(args.plugin)}`
    return verb
  }
  const tool = server ? `${server} › ${name}` : name
  return path ? `Preparing ${tool} for ${baseName(path.trim())}` : `Preparing ${tool}`
}

function short(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > 40 ? `${line.slice(0, 39)}…` : line
}
