import { chatWentToCloud } from '@shared/chatSync'
import type { Chat, ChatMessage, McpToolInfo } from '@shared/types'
import { isCloudModel } from '../llm/models'
import type { McpToolResult } from '../mcp/manager'
import { finalText } from './parts'
import { agents, type TurnLimits } from './subagent'
import { chatStore, titleFrom } from './store'

/**
 * Sub-sessions: the model forks this chat into a new chat that works on a task
 * by itself (session_start), keeps talking to it (session_message) and stops
 * it (session_stop). A sub-session is a whole chat in the sidebar, under the
 * chat that started it: the user can open it and talk to it too. Messages go
 * both ways through the sub-agents' inbox: the parent's go into the
 * sub-session (before its next step, or as a new turn), and the sub-session's
 * answer to each of them comes back to the parent the same way.
 */

export const SESSION_START = 'session_start'
export const SESSION_MESSAGE = 'session_message'
export const SESSION_STOP = 'session_stop'
export const SESSION_TOOLS = [SESSION_START, SESSION_MESSAGE, SESSION_STOP]

export function sessionTools(models: string[]): McpToolInfo[] {
  const list = models.length && models.length <= 40 ? ` One of: ${models.join(', ')}.` : ''
  return [
    {
      name: SESSION_START,
      server: 'Llama Run',
      description:
        'Fork this chat into a sub-session: a new chat that works on a task by itself, with the same tools and folder, while you carry on. Returns at once; its answer arrives as a message. The user can open it and talk to it. Use it for long or separate work you want to keep going and come back to; for a quick lookup use agent_run. Keep its id for session_message.',
      inputSchema: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'The whole task: what to do, and what to report back.' },
          title: { type: 'string', description: 'A few words the user will see it by.' },
          context: {
            type: 'string',
            enum: ['fork', 'fresh'],
            description: 'fork (default): it starts with this whole conversation. fresh: it starts empty, with the task alone.'
          },
          model: { type: 'string', description: `Model id. Defaults to this chat's model.${list}` }
        },
        required: ['task']
      }
    },
    {
      name: SESSION_MESSAGE,
      server: 'Llama Run',
      description:
        "Send a sub-session a follow-up, correction or new task. If it's working it reads the message before its next step; otherwise it starts on it. Returns at once; its answer arrives as a message.",
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'The id session_start gave.' },
          message: { type: 'string' }
        },
        required: ['id', 'message']
      }
    },
    {
      name: SESSION_STOP,
      server: 'Llama Run',
      description: 'Stop a sub-session that is working. It stays in the sidebar; session_message starts it again.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }
    }
  ]
}

/** What a call needs from the chat service. */
export interface SessionContext {
  chatId: string
  /** The reply making the call: a fork copies the conversation before it. */
  parentMessageId: string
  model: string
  models: string[]
  /** Plan mode: a new sub-session plans too, and only one that plans may be sent more. */
  plan: boolean
  host: SessionHost
  /** What the calling turn may do: the sub-session's turns keep to it. */
  limits?: TurnLimits
}

export interface SessionHost {
  /** Starts a turn in a chat (throws when it's already working). */
  ask(chatId: string, text: string, options: { agent: NonNullable<ChatMessage['agent']>; limits?: TurnLimits }): unknown
  isRunning(chatId: string): boolean
  cancel(chatId: string): void
  /** The chat changed: the windows redraw it and the sidebar. */
  changed(chat: Chat): void
}

const plain = (text: string, isError = false): McpToolResult => ({ content: [{ type: 'text', text }], ...(isError ? { isError } : {}) })
/** A title fit for a `[chat "…" asks]` line. */
const quoted = (title: string): string => title.replace(/["\]\r\n]+/g, ' ').trim() || 'chat'
const label = (chat: Chat): string => `sub-session ${chat.id} ("${quoted(chat.title)}")`

/** A chat's sub-sessions, oldest first. */
export function sessionsOf(chatId: string): Chat[] {
  return chatStore
    .everyChat()
    .filter((c) => c.parent?.chatId === chatId)
    .sort((a, b) => a.createdAt - b.createdAt)
}

/**
 * What a fresh sub-session calls its parent when that chat is only on this computer. The parent's title is often
 * its first words, which the sub-session's model (or sync) would get with every message though only the task was
 * meant to go. The app still shows the real one, looked up here.
 */
const UNNAMED_PARENT = 'Main chat'

/** The sub-session a session_message would reach; none when callSession refuses it. */
export function messageTarget(args: Record<string, unknown>, chatId: string, plan: boolean): Chat | undefined {
  const child = chatStore.get(String(args.id ?? '').trim())
  if (!child || child.parent?.chatId !== chatId || (plan && !child.plan)) return undefined
  return typeof args.message === 'string' && args.message.trim() ? child : undefined
}

/** What a sub-session's model is told on every turn. */
export function sessionInstructions(chat: Chat): string | undefined {
  if (!chat.parent) return undefined
  // The name it was given, not the parent's title now: a later rename there isn't this chat's to know.
  const parent = quoted(chat.parent.title)
  return `This chat is a sub-session: the chat "${parent}" started it to work on a task. Messages from that chat begin with [chat "${parent}" asks]. Only the end of your reply to each goes back to it (what you write after your last tool call), not your tool calls or earlier text: finish with everything it needs (what you did, findings, file paths, what you could not do). The user may also talk to you here.`
}

/** The parent's message as the sub-session sees it (and shows it). */
const fromParent = (name: string, text: string): string => `[chat "${quoted(name)}" asks]\n${text}`

/** Sub-sessions the parent stopped: their "was stopped" isn't sent back to it. */
const stoppedByParent = new Set<string>()

export function callSession(name: string, args: Record<string, unknown>, ctx: SessionContext): McpToolResult {
  if (name === SESSION_START) return start(args, ctx)
  const id = String(args.id ?? '').trim()
  const child = chatStore.get(id)
  if (!child || child.parent?.chatId !== ctx.chatId) {
    const ids = sessionsOf(ctx.chatId).map((c) => `${c.id} (${quoted(c.title)})`)
    return plain(`No sub-session "${id}" of this chat.${ids.length ? ` Sub-sessions: ${ids.join(', ')}.` : ''}`, true)
  }
  if (name === SESSION_STOP) {
    if (!ctx.host.isRunning(child.id)) return plain(`${label(child)} wasn't working.`)
    stoppedByParent.add(child.id)
    ctx.host.cancel(child.id)
    return { ...plain(`Stopped ${label(child)}.`), session: child.id }
  }
  if (name === SESSION_MESSAGE) {
    const text = typeof args.message === 'string' ? args.message.trim() : ''
    if (!text) return plain('message is required', true)
    const parent = chatStore.get(ctx.chatId)
    if (!parent) return plain('This chat is gone.', true)
    if (ctx.plan && !child.plan) return plain(`${label(child)} isn't planning, so it could change things: wait until your plan is approved.`, true)
    return send(parent, child, text, ctx)
  }
  return plain(`${name} is not a sub-session tool.`, true)
}

function start(args: Record<string, unknown>, ctx: SessionContext): McpToolResult {
  const task = typeof args.task === 'string' ? args.task.trim() : ''
  if (!task) return plain('task is required', true)
  const parent = chatStore.get(ctx.chatId)
  if (!parent) return plain('This chat is gone.', true)
  const model = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : ctx.model
  if (model !== ctx.model && ctx.models.length && !ctx.models.includes(model)) {
    return plain(`There's no model "${model}". Models: ${ctx.models.join(', ')}.`, true)
  }

  // A chat a plugin chose not to save forks into one that isn't saved either.
  const child = chatStore.create(model, parent.ephemeral)
  const given = typeof args.title === 'string' ? args.title.replace(/\s+/g, ' ').trim() : ''
  child.title = titleFrom(given || task)
  const unnamed = args.context === 'fresh' && !chatWentToCloud(parent, isCloudModel)
  child.parent = { chatId: parent.id, messageId: ctx.parentMessageId, title: unnamed ? UNNAMED_PARENT : parent.title }
  if (parent.project) child.project = parent.project
  // Same folder, same mode: one started from Accept edits doesn't stop on every write there.
  if (parent.permissionMode) child.permissionMode = parent.permissionMode
  if (parent.plan || ctx.plan) child.plan = true
  if (parent.thinking && model === parent.model) child.thinking = parent.thinking
  if (args.context !== 'fresh') fork(parent, child, ctx.parentMessageId)
  return send(parent, child, task, ctx, true)
}

/** The conversation so far, copied into the sub-session: everything before the reply making the call. */
function fork(parent: Chat, child: Chat, replyId: string): void {
  const at = parent.messages.findIndex((m) => m.id === replyId)
  const before = (at < 0 ? parent.messages : parent.messages.slice(0, at)).filter((m) => m.status !== 'streaming')
  child.messages = structuredClone(before)
  // Undo and crash recovery stay with the parent's replies: the backups and saved turns are the parent's.
  for (const m of child.messages) {
    delete m.changedFiles
    delete m.round
  }
  if (parent.compaction && child.messages.some((m) => m.id === parent.compaction!.throughMessageId)) child.compaction = structuredClone(parent.compaction)
  if (parent.loadedTools?.length) child.loadedTools = [...parent.loadedTools]
  if (parent.shortTools?.length) child.shortTools = [...parent.shortTools]
  // Its sub-agents' transcripts come along (so their cards open), but they work only in the parent.
  if (parent.agents?.length) {
    child.agents = structuredClone(parent.agents).map((a) => {
      for (const m of a.messages) delete m.changedFiles
      if (a.status !== 'running') return a
      for (const m of a.messages) if (m.status === 'streaming') m.status = 'cancelled'
      return { ...a, status: 'stopped' as const }
    })
  }
}

function send(parent: Chat, child: Chat, text: string, ctx: SessionContext, first = false): McpToolResult {
  const name = child.parent?.title ?? UNNAMED_PARENT
  const from = { id: parent.id, name, kind: 'parent' as const }
  const message = fromParent(name, text)
  stoppedByParent.delete(child.id)
  if (ctx.host.isRunning(child.id)) {
    agents.note(child.id, { agent: from, text: message, limits: ctx.limits })
    return { ...plain(`Sent to ${label(child)}: it reads it before its next step. Its answer arrives as a message.`), session: child.id }
  }
  try {
    ctx.host.ask(child.id, message, { agent: from, limits: ctx.limits })
  } catch (err) {
    if (first) chatStore.delete(child.id)
    return plain(`Couldn't start ${label(child)}: ${(err as Error).message}`, true)
  }
  ctx.host.changed(child)
  return {
    ...plain(
      first
        ? `Started ${label(child)}. It works by itself; its answer arrives as a message. session_message sends it more, session_stop stops it.`
        : `Sent to ${label(child)}. Its answer arrives as a message.`
    ),
    session: child.id
  }
}

/**
 * A turn started by the sub-session's own background work (a sub-agent or a
 * sub-session of its own) finishing: it carries on whatever started that work,
 * so its answer goes to the parent when the parent asked for it (not when the
 * user typed in the sub-session).
 */
function continuesParentWork(child: Chat, user: ChatMessage, fromParent: (a: ChatMessage['agent']) => boolean): boolean {
  if (!user.agent || user.agent.kind === 'parent') return false
  const at = child.messages.indexOf(user)
  const origin = child.messages
    .slice(0, at < 0 ? child.messages.length : at)
    .findLast((m) => m.role === 'user' && (!m.agent || m.agent.kind === 'parent'))
  return Boolean(origin && fromParent(origin.agent))
}

/**
 * A sub-session's reply ended: when the parent asked for it (the turn's message,
 * or one it read mid-reply), the answer goes back to the parent.
 */
export function reportBack(child: Chat, user: ChatMessage, reply: ChatMessage, limits?: TurnLimits): void {
  const parentId = child.parent?.chatId
  if (!parentId) return
  const fromParent = (a: ChatMessage['agent']): boolean => a?.kind === 'parent' && a.id === parentId
  const asked = [user.agent, ...(reply.parts ?? []).map((p) => (p.type === 'steer' ? p.agent : undefined))].some(fromParent)
  if (!(asked || continuesParentWork(child, user, fromParent)) || !chatStore.get(parentId)) return
  if (reply.status === 'cancelled' && stoppedByParent.delete(child.id)) return
  const verb = reply.status === 'cancelled' ? 'was stopped' : reply.status === 'error' ? 'failed' : 'finished'
  // The reply's last message (its summary), not the narration between tool calls.
  const answer = reply.status === 'error' ? reply.error || 'It failed.' : finalText(reply.parts ?? []) || reply.content.trim() || '(no answer)'
  agents.note(parentId, { agent: { id: child.id, name: child.title, kind: 'session' }, text: `[${label(child)} ${verb}]\n${answer}`, limits })
}
