import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pluginDataDir, pluginDataKey } from '../paths'

/** Written once every installed plugin's data has moved to a folder named after its id. */
const MOVED = '.by-plugin-id'

/** A free name beside a folder: "<folder>.old", then "<folder>.old-2" and so on. */
function asideName(folder: string): string {
  let name = `${folder}.old`
  for (let n = 2; existsSync(name); n++) name = `${folder}.old-${n}`
  return name
}

/** Renames a folder out of the way (nothing is deleted). */
export function moveAside(folder: string): void {
  if (existsSync(folder)) renameSync(folder, asideName(folder))
}

/**
 * Once: each installed plugin's data moves from PluginData/<module>, where earlier versions kept it, to
 * PluginData/<id> (see pluginDataKey). Every move goes through a temporary name first, so one plugin's new
 * folder can be another's old one, or the other way round. A folder already at a new name belongs to no
 * installed plugin (one that was uninstalled left it): it's renamed aside, never handed over. `owners` are
 * the plugins that own a module. Returns what couldn't move; it's tried again on the next start.
 */
export function moveDataToIds(owners: { id: string; module: string }[]): string[] {
  const root = pluginDataDir()
  if (existsSync(join(root, MOVED))) return []
  mkdirSync(root, { recursive: true })
  const failed: string[] = []
  const staged: { id: string; key: string; temp: string; from: string }[] = []
  const keys = new Set<string>()
  for (const { id, module } of owners) {
    const key = pluginDataKey(id)
    // One plugin per folder (the caller already leaves out a second id that would share it).
    if (keys.has(key)) continue
    keys.add(key)
    if (module === key) continue
    const from = join(root, module)
    const temp = join(root, `.moving-${key}`)
    try {
      // Left by a start that stopped half way.
      if (existsSync(temp)) staged.push({ id, key, temp, from })
      else if (existsSync(from)) {
        renameSync(from, temp)
        staged.push({ id, key, temp, from })
      }
    } catch (err) {
      failed.push(`${id}: ${(err as Error).message}`)
    }
  }
  for (const { id, key, temp, from } of staged) {
    const to = join(root, key)
    try {
      moveAside(to)
      renameSync(temp, to)
    } catch (err) {
      failed.push(`${id}: ${(err as Error).message}`)
      try {
        if (!existsSync(from)) renameSync(temp, from)
      } catch {
        // Stays at the temporary name: picked up again next start.
      }
    }
  }
  if (!failed.length) writeFileSync(join(root, MOVED), '')
  return failed
}
