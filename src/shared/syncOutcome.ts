import type { SyncStatus } from './types'

/**
 * What to tell the user after syncing chosen chats: success only for chats the account actually has;
 * the rest wait (and sync on their own later) or are too large.
 */
export function syncOutcome(status: SyncStatus): { ok: boolean; message: string } {
  const r = status.requested ?? { synced: 0, waiting: 0, tooLarge: 0 }
  const total = r.synced + r.waiting + r.tooLarge
  const chats = (n: number): string => `${n} chat${n === 1 ? '' : 's'}`
  if (total > 0 && r.synced === total) return { ok: true, message: total === 1 ? 'Chat synced to your account' : `${chats(total)} synced to your account` }
  const why = status.error ? `: ${status.error}` : status.state === 'off' ? ': you’re signed out' : ''
  const parts = [
    r.synced ? `${chats(r.synced)} synced` : '',
    r.waiting ? `${total === 1 ? 'Not synced yet' : `${chats(r.waiting)} not synced yet`}${why}; it’ll sync on its own once it can` : '',
    r.tooLarge ? `${total === 1 ? 'Too large to sync' : `${chats(r.tooLarge)} too large to sync`}` : ''
  ].filter(Boolean)
  return { ok: false, message: parts.join(' · ') || 'Nothing to sync' }
}
