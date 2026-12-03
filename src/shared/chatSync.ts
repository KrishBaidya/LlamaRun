import type { ChatMessage } from './types'

/**
 * Whether a message went to a cloud model: what makes a chat sync without being asked (the main
 * process's sync and the chat's "only on this computer" note use this one rule). A reply a hook
 * stopped before anything was sent carries the cloud model's id but never reached it, so it doesn't count.
 */
export function wentToCloud(message: Pick<ChatMessage, 'role' | 'model' | 'status' | 'content' | 'parts' | 'error'>, isCloud: (model: string) => boolean): boolean {
  if (message.role !== 'assistant' || !message.model || !isCloud(message.model)) return false
  const stoppedBeforeSending = message.status === 'cancelled' && !message.content && !message.parts?.length && !message.error
  return !stoppedBeforeSending
}
