import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { readJson, writeJson } from '../jsonFile'
import { pluginsDir, resourcesDir, userDataPath } from '../paths'
import { settings } from '../settings'
import { pluginHost } from './host'
import { installRequirements } from './install'
import { readManifest } from './manifest'
import { isNewer } from '@shared/semver'
import { backupVersion } from './versions'

/**
 * Plugins shipped inside the installer (resources/plugins, staged by
 * scripts/bundle-plugins.mjs) without their pip requirements. On first launch
 * each one is set up in PluginSetup/<id>, its requirements are installed in the
 * background, and only then is it moved into Plugins/. A failed setup (offline)
 * is retried on the next launch; a plugin the user later removes is not put back.
 * When an app update ships a newer version of one that's installed, it's refreshed
 * (the old version kept for going back), unless the model changed it here.
 */

/** Bundled plugins approved up front. The rest (EDITH uses the microphone) wait for consent in Settings → Plugins. */
const AUTO_GRANT = new Set(['plugin_creator'])

const seededPath = (): string => userDataPath('bundled-plugins.json')

let running: Promise<void> | null = null

export function installBundledPlugins(): Promise<void> {
  running ??= setUpAll().finally(() => (running = null))
  return running
}

async function setUpAll(): Promise<void> {
  const source = join(resourcesDir(), 'plugins')
  if (!existsSync(source)) return
  const seeded = new Set(readJson<string[]>(seededPath(), []))

  // In parallel, so a plugin with nothing to install is not held up by another's pip download.
  const bundled = readdirSync(source).filter((id) => existsSync(join(source, id, 'plugin.json')))
  await Promise.all(
    bundled.map(async (id) => {
      if (seeded.has(id)) {
        if (needsRefresh(id, join(source, id))) await refresh(id, join(source, id))
        return
      }
      if (!existsSync(join(pluginsDir(), id))) {
        try {
          await setUp(id, join(source, id))
        } catch (err) {
          pluginHost.log('error', `Could not set up bundled plugin ${id}; will retry next launch: ${(err as Error).message}`)
          return
        }
      }
      seeded.add(id)
      writeJson(seededPath(), [...seeded])
    })
  )
}

/** Installed and older than the copy this app ships (Llama Run's changes to it are carried over after). */
function needsRefresh(id: string, source: string): boolean {
  const installed = join(pluginsDir(), id)
  if (!existsSync(installed)) return false
  try {
    return isNewer(readManifest(source).version, readManifest(installed).version)
  } catch {
    return false
  }
}

/** Replaces an installed bundled plugin with the app's newer copy, its requirements installed first. */
async function refresh(id: string, source: string): Promise<void> {
  const staging = userDataPath('PluginSetup', id)
  rmSync(staging, { recursive: true, force: true })
  cpSync(source, staging, { recursive: true })
  try {
    await installRequirements(staging)
    const version = readManifest(staging).version
    const before = readManifest(join(pluginsDir(), id))
    await pluginHost.swap(id, () => {
      const installed = join(pluginsDir(), id)
      backupVersion(id, installed)
      rmSync(installed, { recursive: true, force: true })
      renameSync(staging, installed)
      if (AUTO_GRANT.has(id)) settings.set({ pluginGrants: { ...settings.get('pluginGrants'), [id]: readManifest(installed).permissions } })
    })
    pluginHost.log('info', `Updated bundled plugin ${id} to ${version}`)
    await (await import('./selfRepair')).carryOver(id, before, readManifest(join(pluginsDir(), id)))
  } catch (err) {
    pluginHost.log('error', `Could not update bundled plugin ${id}; will retry next launch: ${(err as Error).message}`)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

async function setUp(id: string, source: string): Promise<void> {
  const staging = userDataPath('PluginSetup', id)
  rmSync(staging, { recursive: true, force: true })
  cpSync(source, staging, { recursive: true })
  try {
    pluginHost.log('info', `Setting up bundled plugin ${id}`)
    await installRequirements(staging)
    mkdirSync(pluginsDir(), { recursive: true })
    renameSync(staging, join(pluginsDir(), id))
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
  if (AUTO_GRANT.has(id)) {
    const permissions = readManifest(join(pluginsDir(), id)).permissions
    settings.set({ pluginGrants: { ...settings.get('pluginGrants'), [id]: permissions } })
  }
  await pluginHost.adopt(id)
}
