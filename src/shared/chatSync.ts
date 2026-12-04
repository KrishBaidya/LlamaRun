import type { ChatMessage } from './types'

/**
 * Whether a message went to a cloud model: what makes a chat sync without being asked (the main
 * process's sync and the chat's "only on this computer" note use this one rule). Only a request the
 * server took counts: a reply a hook stopped, or one that failed offline or was refused before the
 * server answered, carries the cloud model's id but never reached it. Replies from before the server's
 * answer was recorded count only if the model wrote something (it can't have without the request).
 */
export function wentToCloud(message: Pick<ChatMessage, 'role' | 'model' | 'content' | 'parts' | 'reachedCloud'>, isCloud: (model: string) => boolean): boolean {
  if (message.role !== 'assistant' || !message.model || !isCloud(message.model)) return false
  if (message.reachedCloud) return true
  return !!message.content || !!message.parts?.some((p) => p.type !== 'steer')
}
