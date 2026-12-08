/**
 * What a tool call being written is about to do, for the line at the end of a running reply
 * ("Editing studio.py…"). Models stream a call's arguments as JSON text; until it's complete
 * the text doesn't parse, so string values are read out of it as far as they go.
 */

/** The arguments so far, from a call's partial JSON text. Only string values are needed for a label. */
export function partialArgs(text: string): Record<string, unknown> {
  const trimmed = text.trim()
  if (!trimmed) return {}
  try {
    const value = JSON.parse(trimmed)
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  } catch {
    // Still being written.
  }
  const args: Record<string, unknown> = {}
  // "key": "value…  (the last value may have no closing quote yet). Top-level keys only matter
  // for a label, and a nested key of the same name never wins over the first one.
  for (const m of trimmed.matchAll(/"([A-Za-z_][\w-]*)"\s*:\s*"((?:[^"\\]|\\.)*)("?)/g)) {
    if (m[1] in args) continue
    let raw = m[2]
    if (!m[3]) raw = raw.replace(/\\(u[0-9a-fA-F]{0,3})?$/, '') // a cut-off escape
    try {
      args[m[1]] = JSON.parse(`"${raw}"`)
    } catch {
      args[m[1]] = raw
    }
  }
  return args
}

const PATH_KEYS = ['path', 'file_path', 'filePath', 'file', 'filename', 'target']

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
