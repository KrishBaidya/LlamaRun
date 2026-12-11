import { lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { SPILLED } from '../assistant/search'
import { keptWhole } from '../llm/toolPayload'
import type { McpToolResult } from '../mcp/manager'
import { skillWorkspace } from '../skills/store'

/**
 * Large tool results go to a file, and the model gets the start, the end and
 * where the rest is (read_file pages through it, file_grep searches it). A
 * 16,000-character result inline was sent again on every later round of the
 * reply; a preview costs about a quarter of that and nothing is lost.
 * Only for turns that have read_file, and the folder is inside the skill
 * workspace, which read_file reads without asking.
 */

/** Results longer than this many characters are saved to a file. */
export const SPILL_AT = 8000
const HEAD = 3000
const TAIL = 800
/** Saved results older than this are removed. */
const KEEP_MS = 3 * 24 * 60 * 60 * 1000

export const spillRoot = (): string => join(skillWorkspace(), SPILLED)

let prunedAt = 0
/** Removes saved results older than KEEP_MS, each file by its own age (at most once an hour, also while running). */
function prune(root: string, now = Date.now()): void {
  if (now - prunedAt < 60 * 60 * 1000) return
  prunedAt = now
  try {
    const real = realpathSync(root)
    for (const chat of readdirSync(root)) {
      const dir = join(root, chat)
      try {
        // Only real folders inside the results folder: a link or junction (to anywhere) is never followed,
        // so pruning can't delete files somewhere else.
        const info = lstatSync(dir)
        if (info.isSymbolicLink() || !info.isDirectory() || !realpathSync(dir).startsWith(real + sep)) continue
        let left = 0
        for (const name of readdirSync(dir)) {
          const file = join(dir, name)
          const entry = lstatSync(file)
          if (now - entry.mtimeMs > KEEP_MS) rmSync(file, { recursive: !entry.isSymbolicLink(), force: true })
          else left++
        }
        if (!left) rmSync(dir, { recursive: true, force: true })
      } catch {
        // A file, or gone already.
      }
    }
  } catch {
    // Nothing saved yet.
  }
}

/** Results larger than this are saved as they came, without reformatting (parsing them would hold up the app). */
const REFORMAT_UP_TO = 1024 * 1024

/** JSON on one line becomes indented, so read_file's pages and file_grep's lines mean something. */
function readable(text: string): string {
  if (text.length > REFORMAT_UP_TO) return text
  const t = text.trim()
  if (!/^[[{]/.test(t)) return text
  try {
    return JSON.stringify(JSON.parse(t), null, 1)
  } catch {
    return text
  }
}

let seq = 0

/** The result with long text saved to a file and replaced by a preview; short results come back as they are. */
export function spillResult(result: McpToolResult, toolName: string, chatId?: string): McpToolResult {
  const texts = result.content.filter((c) => (c as { type?: string }).type === 'text') as { type: 'text'; text: string }[]
  const text = texts.map((c) => c.text).join('\n')
  // A sub-agent's answer always goes in whole.
  if (text.length <= SPILL_AT || keptWhole(result)) return result
  const root = spillRoot()
  const dir = join(root, (chatId ?? 'other').replace(/[^\w-]/g, '_'))
  const body = readable(text)
  let path: string
  try {
    prune(root)
    mkdirSync(dir, { recursive: true })
    path = join(dir, `${Date.now()}-${++seq}-${toolName.replace(/[^\w-]/g, '_').slice(0, 60)}.txt`)
    writeFileSync(path, body, 'utf8')
  } catch {
    return result
  }
  const lines = body.split('\n').length
  const preview = `${text.slice(0, HEAD)}\n…[${text.length - HEAD - TAIL} characters not shown]…\n${text.slice(-TAIL)}`
  const note = `[Full result (${text.length} characters, ${lines} lines) saved to ${path}. Read more with read_file (offset, limit) or search it with file_grep (path: this file) instead of calling the tool again.]`
  const others = result.content.filter((c) => (c as { type?: string }).type !== 'text')
  return { ...result, content: [{ type: 'text', text: `${preview}\n${note}` }, ...others] }
}

/** Forgets a deleted chat's saved results. */
export function forgetSpilled(chatId: string): void {
  rmSync(join(spillRoot(), chatId.replace(/[^\w-]/g, '_')), { recursive: true, force: true })
}
