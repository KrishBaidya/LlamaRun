import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readJson, writeJson } from '../jsonFile'
import { isInside as inside, userDataPath } from '../paths'
import { skillWorkspace } from '../skills/store'

/**
 * Undo for the files a reply changed, like OpenCode's snapshots and Hermes'
 * /undo. Before write_file, edit_file or render_html changes one of the user's
 * files, the original is copied aside once per reply; undo puts them back and
 * removes files the reply created. The skill workspace is the model's own
 * scratch folder and isn't tracked. Changes made by run_command or run_code
 * scripts can't be seen here, so they aren't covered.
 *
 * Each change list belongs to a message: a reply (with the sub-agents it waited
 * for), or a background sub-agent's turn, which has its own Undo.
 */

interface Change {
  path: string
  /** File name of the original's copy; none when the reply created the file. */
  backup?: string
  /** When the original was copied aside (the list's first write to the file). Lists from before 0.6 have none. */
  since?: number
  /** The list's latest write to the file. */
  at?: number
}

const folderFor = (chatId: string, messageId: string): string => userDataPath('Backups', chatId, messageId)
const manifestFor = (chatId: string, messageId: string): string => join(folderFor(chatId, messageId), 'changes.json')
const same = (a: string, b: string): boolean => (process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b))
/** Call right before writing `path` for a reply: keeps the original the first time the reply touches it. */
export function recordChange(chatId: string | undefined, messageId: string | undefined, path: string): void {
  if (!chatId || !messageId || inside(path, skillWorkspace())) return
  const manifest = manifestFor(chatId, messageId)
  const changes = readJson<Change[]>(manifest, [])
  const now = Date.now()
  const known = changes.find((c) => same(c.path, path))
  if (known) {
    known.at = now
    writeJson(manifest, changes)
    return
  }
  mkdirSync(folderFor(chatId, messageId), { recursive: true })
  if (existsSync(path)) {
    const backup = `${changes.length}.bak`
    copyFileSync(path, join(folderFor(chatId, messageId), backup))
    changes.push({ path, backup, since: now, at: now })
  } else {
    changes.push({ path, since: now, at: now })
  }
  writeJson(manifest, changes)
}

/** A write to `path` by another change list: message `by` of chat `chat`. */
export interface LaterChange {
  path: string
  chat: string
  by: string
}

const foldersIn = (...path: string[]): string[] => {
  try {
    return readdirSync(userDataPath('Backups', ...path))
  } catch {
    return []
  }
}

/**
 * Writes that undoing this list would throw away: another list (a later reply, a background sub-agent, or
 * another chat working on the same files, as a sub-session does) changed one of its files after this list
 * copied the original aside, so putting the original back loses that change too.
 */
export function laterChanges(chatId: string, messageId: string): LaterChange[] {
  const mine = readJson<Change[]>(manifestFor(chatId, messageId), []).filter((c) => c.since !== undefined)
  if (!mine.length) return []
  const found: LaterChange[] = []
  // This chat's own first, then the others'.
  for (const chat of [chatId, ...foldersIn().filter((id) => id !== chatId)]) {
    for (const by of foldersIn(chat)) {
      if (chat === chatId && by === messageId) continue
      const theirs = readJson<Change[]>(manifestFor(chat, by), [])
      for (const c of mine) if (theirs.some((t) => same(t.path, c.path) && t.at !== undefined && t.at >= c.since!)) found.push({ path: c.path, chat, by })
    }
  }
  return found
}

/** The user's files a reply changed or created. */
export function changedFiles(chatId: string, messageId: string): string[] {
  return readJson<Change[]>(manifestFor(chatId, messageId), []).map((c) => c.path)
}

/** Puts back what a reply changed and removes what it created; returns the files handled. */
export function undoChanges(chatId: string, messageId: string): string[] {
  const changes = readJson<Change[]>(manifestFor(chatId, messageId), [])
  for (const c of changes) {
    if (c.backup) copyFileSync(join(folderFor(chatId, messageId), c.backup), c.path)
    else rmSync(c.path, { force: true })
  }
  rmSync(folderFor(chatId, messageId), { recursive: true, force: true })
  return changes.map((c) => c.path)
}

/** A deleted chat's backups go with it. */
export function forgetChanges(chatId: string): void {
  rmSync(userDataPath('Backups', chatId), { recursive: true, force: true })
}
