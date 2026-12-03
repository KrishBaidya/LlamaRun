import { app } from 'electron'
import type { Settings } from '@shared/types'
import { auth } from '../auth'
import { chatStore } from '../chats/store'
import { readJson, writeJson } from '../jsonFile'
import { mcp } from '../mcp/manager'
import { userDataPath } from '../paths'
import { settings } from '../settings'
import { skillStore } from '../skills/store'
import { SyncEngine, type SyncState, type SyncStorage } from './engine'
import { adapters, localOnlyChats, PREFERENCES_ID, SYNCED_SETTINGS } from './kinds'

/** sync.json: how far each kind has synced, and what each record looked like then. */
const fileStorage: SyncStorage = {
  load: () => readJson<Partial<SyncState>>(userDataPath('sync.json'), {}),
  save: (state) => writeJson(userDataPath('sync.json'), state)
}

export const sync = new SyncEngine(
  adapters(),
  fileStorage,
  // The account, once it has been read for the tokens in use (auth clears it at every sign-in).
  () => auth.accountId(),
  () => {
    const local = localOnlyChats().length
    return local ? { localChats: local } : {}
  }
)

/** Syncs every chat that's only on this computer (it ran on local models), then syncs now. */
export async function syncLocalChats(): Promise<void> {
  const { chatService } = await import('../chats/service')
  for (const chat of localOnlyChats()) chatService.setSynced(chat.id)
  await sync.syncNow()
}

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
  auth.on('changed', (profile) => {
    sync.emitChanged()
    if (profile.signedIn) sync.request('timer', 2000)
  })
  sync.start()
}
