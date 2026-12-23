import { Notification } from 'electron'
import type { PluginInfo, PluginInspection, PluginUpdateCheck } from '@shared/types'
import { isNewer } from '@shared/semver'
import { iconPath } from '../paths'
import { settings } from '../settings'
import { rollbackPlugin } from './evolve'
import { pluginHost } from './host'
import { discardReview, installPlugin } from './install'
import { readManifest } from './manifest'
import { expandGrants } from './permissions'
import { downloadPlugin, listMarketplace, pinnedPublisher } from './marketplace'
import { storePlugins } from './storeOrigin'

/**
 * Installed from the marketplace (marked when a checked download installed, or its publisher's key
 * remembered then). Only these take marketplace versions: a plugin built here, picked from a file
 * or bundled that happens to share an id with a listing never becomes that listing's code.
 */
export function fromMarketplace(id: string): boolean {
  return id in storePlugins() || pinnedPublisher(id) !== undefined
}

/**
 * Installed plugins keep up with the marketplace: checked a minute after launch and then
 * daily. A verified plugin updates itself when the new version asks for nothing it wasn't
 * already given; anything else (unverified, new permissions, changed here by the model)
 * waits for the user's "Update" in Settings › Plugins. An update that doesn't load is
 * rolled back to the version it replaced.
 */

const FIRST_CHECK_MS = 60_000
const PERIOD_MS = 24 * 60 * 60_000

const failed = (info: PluginInfo | undefined): boolean => !info || info.state === 'error' || info.state === 'crashed'

/**
 * Downloads (checked against the listed SHA-256 and the publisher's signature), installs with the
 * same grants, and rolls back if it doesn't load. `automatic` (Llama Run updating by itself) needs a
 * signed download. Afterwards, what Llama Run had changed in the old version is carried over or
 * shown as not carried over (selfRepair.carryOver).
 */
export async function updatePlugin(plugin: PluginInfo, version: string, automatic = false): Promise<PluginInfo | undefined> {
  const inspection = await downloadPlugin(plugin.id, version, automatic)
  try {
    return await installUpdate(plugin, version, inspection)
  } finally {
    // Whatever happened, the download isn't kept (after an install this finds nothing left).
    discardReview(inspection.source, 'zip')
  }
}

/** The version a plugin's folder holds, or null when there is none to read (missing, or half replaced). */
function installedVersion(folder: string): string | null {
  try {
    return readManifest(folder).version
  } catch {
    return null
  }
}

async function installUpdate(plugin: PluginInfo, version: string, inspection: PluginInspection): Promise<PluginInfo | undefined> {
  const before = readManifest(plugin.folder)
  if (!fromMarketplace(plugin.id)) throw new Error(`${plugin.name} wasn't installed from the marketplace, so the marketplace's ${plugin.id} doesn't replace it.`)
  if (inspection.id !== plugin.id) throw new Error(`The download installs as "${inspection.id}", not "${plugin.id}".`)
  // The zip has to be the version it was offered as: an older signed release sent as a newer one isn't installed.
  if (inspection.version !== version) throw new Error(`The download is ${plugin.name} ${inspection.version}, not ${version}, so it wasn't installed.`)
  const had = expandGrants(plugin.granted)
  const asksMore = inspection.permissions.map((p) => p.id).filter((p) => !had.includes(p))
  if (asksMore.length) throw new Error(`${plugin.name} ${version} asks for ${asksMore.join(', ')}: update it from Settings › Plugins to review that.`)
  let info: PluginInfo | undefined
  // The publisher's key and floor, the grants and the store version are saved only once it has loaded.
  let record: (() => void) | undefined
  try {
    info = await pluginHost.swap(plugin.id, async () => {
      // Checked again under the swap lock: what was installed when the update was chosen is still what's there.
      const now = pluginHost.list.find((p) => p.id === plugin.id)
      const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x) => b.includes(x))
      if (!now || now.linked || !fromMarketplace(plugin.id) || readManifest(plugin.folder).version !== plugin.version || !same(now.granted, plugin.granted))
        throw new Error(`${plugin.name} changed while its update was on its way`)
      await installPlugin(inspection.source, 'zip', had, { deferRecord: (save) => (record = save) })
    })
  } catch (err) {
    // The install stops before it touches the installed version, unless the folder was already swapped.
    if (installedVersion(plugin.folder) !== plugin.version) await rollbackPlugin(plugin.id, plugin.version)
    throw new Error(`${plugin.name} ${version} couldn't be installed (${(err as Error).message}), so ${plugin.version} stays.`)
  }
  if (failed(info)) {
    await rollbackPlugin(plugin.id, plugin.version)
    throw new Error(`${plugin.name} ${version} didn't load (${info?.error ?? info?.state}), so ${plugin.version} was put back.`)
  }
  record?.()
  await (await import('./selfRepair')).carryOver(plugin.id, before, readManifest(plugin.folder))
  return info
}

let checking: Promise<PluginUpdateCheck> | null = null

/** Checks the marketplace (one check at a time: a second call while one runs gets its result). */
export function checkPluginUpdates(auto = settings.get('pluginAutoUpdate') !== false): Promise<PluginUpdateCheck> {
  checking ??= runCheck(auto).finally(() => (checking = null))
  return checking
}

async function runCheck(auto: boolean): Promise<PluginUpdateCheck> {
  const result: PluginUpdateCheck = { checkedAt: Date.now(), updated: [], available: [], failed: [] }
  const installed = pluginHost.list.filter((p) => !p.linked && p.version && fromMarketplace(p.id))
  if (!installed.length) return result
  const market = await listMarketplace()
  for (const plugin of installed) {
    const listed = market.find((m) => m.id === plugin.id)
    if (!listed || !isNewer(listed.latest.version, plugin.version)) continue
    const entry = { id: plugin.id, name: plugin.name, version: listed.latest.version }
    const granted = expandGrants(plugin.granted)
    const asksMore = listed.latest.permissions.some((p) => !granted.includes(p as never))
    // A version Llama Run changed updates too: its changes are carried over or listed as not carried over.
    // By itself only with the publisher it was installed from: the key remembered then, still the listed one.
    const samePublisher = !!listed.publisherKey && pinnedPublisher(plugin.id) === listed.publisherKey
    if (!auto || !listed.verified || !samePublisher || plugin.state === 'needs-consent' || asksMore) {
      result.available.push(entry)
      continue
    }
    try {
      await updatePlugin(plugin, listed.latest.version, true)
      result.updated.push(entry)
      pluginHost.log('info', `updated to ${entry.version}`, plugin.name)
    } catch (err) {
      result.failed.push({ ...entry, error: (err as Error).message })
      pluginHost.log('error', `update to ${entry.version} failed: ${(err as Error).message}`, plugin.name)
    }
  }
  if (result.updated.length && Notification.isSupported()) {
    const names = result.updated.map((u) => `${u.name} ${u.version}`).join(', ')
    new Notification({ title: 'Plugins updated', body: names, icon: iconPath(), silent: true }).show()
  }
  return result
}

let timer: ReturnType<typeof setInterval> | undefined

/** Checks a minute after launch, then once a day. */
export function startPluginUpdates(): void {
  if (timer) return
  const check = (): void => void checkPluginUpdates().catch((err) => pluginHost.log('warning', `couldn't check for plugin updates: ${(err as Error).message}`))
  setTimeout(check, FIRST_CHECK_MS).unref?.()
  timer = setInterval(check, PERIOD_MS)
  timer.unref?.()
}
