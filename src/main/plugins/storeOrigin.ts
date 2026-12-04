import { readJson, writeJson } from '../jsonFile'
import { userDataPath } from '../paths'

/**
 * Which installed plugins came from the marketplace, and the store version last installed. Only a
 * download that passed the marketplace's checks (checksum, and the publisher's signature when
 * there is one) is marked, so plugins Llama Run built, linked dev plugins, files the user picked
 * and the bundled plugins never are. Sync lists only these (sync/kinds.ts pluginsAdapter).
 */
const file = (): string => userDataPath('store-plugins.json')

export function storePlugins(): Record<string, string> {
  const data = readJson<Record<string, unknown>>(file(), {})
  return Object.fromEntries(Object.entries(data).filter((e): e is [string, string] => typeof e[1] === 'string'))
}

export function markFromStore(id: string, version: string): void {
  writeJson(file(), { ...storePlugins(), [id]: version })
}

export function forgetStorePlugin(id: string): void {
  const all = storePlugins()
  if (!(id in all)) return
  delete all[id]
  writeJson(file(), all)
}
