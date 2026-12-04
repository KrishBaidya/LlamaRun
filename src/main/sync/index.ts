import { app } from 'electron'
import type { Settings, SyncStatus } from '@shared/types'
import { auth } from '../auth'
import { chatStore } from '../chats/store'
import { readJson, writeJson } from '../jsonFile'
import { mcp } from '../mcp/manager'
import { userDataPath } from '../paths'
import { settings } from '../settings'
import { skillStore } from '../skills/store'
import { SyncEngine, type SyncState, type SyncStorage } from './engine'
import { adapters, localOnlyChats, PREFERENCES_ID, setSyncAccount, SYNCED_SETTINGS } from './kinds'
import { setOffersAccount } from './appOffers'

/** sync.json: how far each kind has synced, and what each record looked like then. */
const fileStorage: SyncStorage = {
  load: () => readJson<Partial<SyncState>>(userDataPath('sync.json'), {}),
  save: (state) => writeJson(userDataPath('sync.json'), state)
}

setSyncAccount(() => auth.accountId())
setOffersAccount(() => auth.accountId())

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

/**
 * Syncs chats only on this computer (they ran on local models): every one, or the one given. Marking
 * them is the user's choice and stays; what comes back says how many the account actually has now.
 */
export async function syncLocalChats(chatId?: string): Promise<SyncStatus> {
  const { chatService } = await import('../chats/service')
  const ids = chatId ? [chatId] : localOnlyChats().map((c) => c.id)
  for (const id of ids) chatService.setSynced(id)
  const status = await sync.syncNow()
  return { ...status, requested: await sync.uploaded('chats', ids) }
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
  // A round when an account becomes ready or another signs in; a routine profile refresh (cloud usage
  // after a reply, a new avatar) changes neither and starts none.
  let readyFor: string | null = null
  auth.on('changed', (profile) => {
    sync.emitChanged()
    const account = profile.signedIn ? auth.accountId() : null
    if (account && account !== readyFor) sync.request('timer', 2000)
    readyFor = account
  })
  sync.start()
}
