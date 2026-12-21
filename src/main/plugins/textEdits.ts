import { existsSync, readFileSync } from 'node:fs'
import { resolve, sep } from 'node:path'

export interface TextEdit {
  file: string
  find: string
  replace: string
}

const norm = (rel: string): string => rel.replace(/\\/g, '/').replace(/^\.\//, '')

/**
 * plugin_evolve's `edits`: exact text replacements in the plugin's files, so a small change costs the
 * lines it changes rather than whole files. Each `find` must appear exactly once in the file (as given
 * in `files`, else as installed). Returns `files` with the edited files' complete new contents; the
 * result goes through exactly the same checks as whole files would.
 */
export function applyTextEdits(folder: string, edits: TextEdit[], files: Record<string, string> = {}): Record<string, string> {
  const out = { ...files }
  for (const e of edits) {
    const rel = norm(String(e.file ?? ''))
    const full = resolve(folder, rel)
    if (!rel || (full !== resolve(folder) && !full.startsWith(resolve(folder) + sep))) throw new Error(`${e.file} isn't a file inside the plugin.`)
    if (!(rel in out) && !existsSync(full)) throw new Error(`${rel} doesn't exist: give its complete contents in files instead.`)
    const text = rel in out ? out[rel] : readFileSync(full, 'utf8')
    const find = String(e.find ?? '')
    const crlf = !find.includes('\r') && text.includes('\r\n')
    const needle = crlf ? find.replace(/\n/g, '\r\n') : find
    const count = needle ? text.split(needle).length - 1 : 0
    if (count !== 1) throw new Error(`In ${rel}, the text to find appears ${count} times: it must appear exactly once (include more of the surrounding lines), or give the complete file in files.`)
    const replacement = crlf ? String(e.replace ?? '').replace(/\n/g, '\r\n') : String(e.replace ?? '')
    out[rel] = text.replace(needle, () => replacement)
  }
  return out
}
