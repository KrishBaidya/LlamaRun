import type { Chat, ChatMessage } from './types'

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

/**
 * Whether a chat reached the cloud: synced, answered by a cloud model, or one of its sub-agents ran on a
 * cloud model (the task it was given went there).
 */
export function chatWentToCloud(chat: Pick<Chat, 'synced' | 'messages' | 'agents'>, isCloud: (model: string) => boolean): boolean {
  return chat.synced === true || chat.messages.some((m) => wentToCloud(m, isCloud)) || !!chat.agents?.some((a) => isCloud(a.model))
}
