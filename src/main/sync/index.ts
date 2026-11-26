import { app, safeStorage } from 'electron'
import type { Settings } from '@shared/types'
import { auth } from '../auth'
import { chatStore } from '../chats/store'
import { readJson, writeJson } from '../jsonFile'
import { mcp } from '../mcp/manager'
import { userDataPath } from '../paths'
import { settings } from '../settings'
import { skillStore } from '../skills/store'
import { SyncEngine, type SyncState, type SyncStorage } from './engine'
import { adapters, PREFERENCES_ID, SYNCED_SETTINGS } from './kinds'

/** sync.json: the cursors and hashes; the key itself only ever encrypted by the OS. */
const fileStorage: SyncStorage = {
  load: () => {
    const { key: _key, ...state } = readJson<Partial<SyncState> & { key?: string }>(userDataPath('sync.json'), {})
    return state
  },
  save: (state) => {
    const { key } = readJson<{ key?: string }>(userDataPath('sync.json'), {})
    writeJson(userDataPath('sync.json'), { ...state, ...(key ? { key } : {}) })
  },
  loadKey: () => {
    const { key } = readJson<{ key?: string }>(userDataPath('sync.json'), {})
    if (!key || !safeStorage.isEncryptionAvailable()) return null
    try {
      return Buffer.from(safeStorage.decryptString(Buffer.from(key, 'base64')), 'base64')
    } catch {
      return null
    }
  },
  saveKey: (key) => {
    const { key: _old, ...state } = readJson<Record<string, unknown>>(userDataPath('sync.json'), {})
    // Without OS encryption the key stays in memory: the passphrase is asked for again after a restart.
    const sealed = key && safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(key.toString('base64')).toString('base64') : undefined
    writeJson(userDataPath('sync.json'), { ...state, ...(sealed ? { key: sealed } : {}) })
  }
}

export const sync = new SyncEngine(adapters(), fileStorage, () => {
  const profile = auth.profile()
  return profile.signedIn ? profile.email || 'account' : null
})

const SYNCED = new Set<keyof Settings>(SYNCED_SETTINGS)

/** Syncs a little after anything that syncs changes here, when a window gets focus, and every few minutes. */
export function startSync(): void {
  settings.on('changed', (_all, patch) => {
    if (sync.applying || !Object.keys(patch).some((k) => SYNCED.has(k as keyof Settings))) return
    sync.stamp('settings', PREFERENCES_ID)
    sync.request('change')
  })
  const changed = (): void => {
    if (!sync.applying) sync.request('change')
  }
  chatStore.on('changed', changed)
  skillStore.on('changed', changed)
  mcp.on('changed', changed)
  app.on('browser-window-focus', () => sync.request('focus'))
  auth.on('changed', (profile) => profile.signedIn && sync.request('focus'))
  sync.start()
}
