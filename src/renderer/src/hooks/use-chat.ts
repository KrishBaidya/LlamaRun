import { useCallback, useEffect, useRef, useState } from 'react'
import { errorMessage } from '@/lib/utils'
import type { ApprovalRequest, Chat, ChatAttachment, ChatEvent, ChatSetup, ChatSummary, MessagePart, QueuedMessage, ThinkingChoice, ToolPart } from '@shared/types'
import { api } from './use-llamarun'

/** Streamed text goes onto the last text part, or starts a new one after a tool call (mirrors chats/parts.ts). */
function withText(parts: MessagePart[] | undefined, text: string): MessagePart[] | undefined {
  if (!parts) return parts
  const last = parts[parts.length - 1]
  return last?.type === 'text' ? [...parts.slice(0, -1), { ...last, text: last.text + text }] : [...parts, { type: 'text', text }]
}

function withThinking(parts: MessagePart[] | undefined, text: string): MessagePart[] {
  const list = parts ?? []
  const last = list[list.length - 1]
  return last?.type === 'thinking' ? [...list.slice(0, -1), { ...last, text: last.text + text }] : [...list, { type: 'thinking', text }]
}

/** Adds a tool call's card, or updates it in place when it finishes. */
function withTool(parts: MessagePart[] | undefined, part: ToolPart): MessagePart[] {
  const list = parts ?? []
  return list.some((p) => p.type === 'tool' && p.id === part.id) ? list.map((p) => (p.type === 'tool' && p.id === part.id ? part : p)) : [...list, part]
}

function applyEvent(chat: Chat, e: ChatEvent): Chat {
  switch (e.type) {
    case 'chat':
      return e.chat
    case 'message':
      return chat.messages.some((m) => m.id === e.message.id)
        ? chat
        : { ...chat, messages: [...chat.messages, e.message] }
    case 'update': {
      const exists = chat.messages.some((m) => m.id === e.message.id)
      return {
        ...chat,
        messages: exists
          ? // The server's copy doesn't carry the drafting label; keep it while the reply runs.
            chat.messages.map((m) => (m.id === e.message.id ? (m.drafting && e.message.status === 'streaming' ? { ...e.message, drafting: m.drafting } : e.message) : m))
          : [...chat.messages, e.message]
      }
    }
    case 'delta':
      return {
        ...chat,
        messages: chat.messages.map((m) => (m.id === e.messageId ? { ...m, content: m.content + e.text, parts: withText(m.parts, e.text) } : m))
      }
    case 'thinking':
      return {
        ...chat,
        messages: chat.messages.map((m) => (m.id === e.messageId ? { ...m, parts: withThinking(m.parts, e.text) } : m))
      }
    case 'tool':
      return {
        ...chat,
        messages: chat.messages.map((m) =>
          m.id === e.messageId ? { ...m, tools: [...(m.tools ?? []), e.tool], parts: e.part ? withTool(m.parts, e.part) : m.parts } : m
        )
      }
    case 'drafting':
      return {
        ...chat,
        messages: chat.messages.map((m) => (m.id === e.messageId ? { ...m, drafting: e.label ?? undefined } : m))
      }
    case 'tool-done':
      return {
        ...chat,
        messages: chat.messages.map((m) => (m.id === e.messageId ? { ...m, parts: withTool(m.parts, e.part) } : m))
      }
    case 'steer':
      return {
        ...chat,
        messages: chat.messages.map((m) => (m.id === e.messageId ? { ...m, parts: [...(m.parts ?? []), { type: 'steer', text: e.text, ...(e.agent ? { agent: e.agent } : {}) }] } : m))
      }
    case 'agent': {
      // A sub-agent's details and the messages of its transcript that changed.
      const agents = chat.agents ?? []
      const old = agents.find((a) => a.id === e.agent.id)
      let messages = old?.messages ?? []
      for (const m of e.messages) messages = messages.some((x) => x.id === m.id) ? messages.map((x) => (x.id === m.id ? m : x)) : [...messages, m]
      const next = { ...e.agent, messages }
      return { ...chat, agents: old ? agents.map((a) => (a.id === next.id ? next : a)) : [...agents, next] }
    }
    case 'status':
    case 'approval':
    case 'queue':
      return chat
  }
}

const eventChatId = (e: ChatEvent): string => (e.type === 'chat' ? e.chat.id : e.chatId)

export interface UseChat {
  chat: Chat | null
  /** A reply is being produced (including while plugins run, before the first token). */
  busy: boolean
  /** The older messages are being summarised (auto-compact or /compact). */
  compacting: boolean
  /** `thinking` applies when this message starts a new chat (an existing chat keeps its own). */
  send: (text: string, model?: string, attachments?: ChatAttachment[], thinking?: ThinkingChoice, setup?: ChatSetup) => Promise<string | null>
  /** Summarises older messages now. */
  compact: (instructions?: string) => Promise<void>
  /** The model is waiting for the user to allow a command or script. */
  approval: ApprovalRequest | null
  stop: () => void
  retry: () => void
  error: string | null
  /** Messages typed while the reply runs (sent when it ends, or into it with steer). */
  queued: QueuedMessage[]
  queue: (text: string) => void
  steer: (id: string) => void
  unqueue: (id: string) => void
}

/**
 * Live view of one chat. `chatId` null means "new chat"; the first send creates
 * it and reports the new id through `onCreated`.
 */
export function useChat(chatId: string | null, onCreated?: (id: string) => void): UseChat {
  const [chat, setChat] = useState<Chat | null>(null)
  const [awaitingReply, setAwaitingReply] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [compacting, setCompacting] = useState(false)
  const [approval, setApproval] = useState<ApprovalRequest | null>(null)
  const [queued, setQueued] = useState<QueuedMessage[]>([])
  const idRef = useRef(chatId)
  /** Id of a chat this hook just created by sending; switching to it keeps the pending state. */
  const createdRef = useRef<string | null>(null)
  idRef.current = chatId

  useEffect(() => {
    let alive = true
    setError(null)
    setCompacting(false)
    setApproval(null)
    setQueued([])
    void api.chats.pendingApproval(chatId).then((a) => alive && setApproval(a))
    if (chatId) void api.chats.queued(chatId).then((q) => alive && setQueued(q))
    // A new chat (null) never starts out waiting; only the chat this hook just created keeps the flag.
    if (!chatId || chatId !== createdRef.current) setAwaitingReply(false)
    createdRef.current = null
    if (chatId) void api.chats.get(chatId).then((c) => alive && setChat(c))
    else setChat(null)
    return () => {
      alive = false
    }
  }, [chatId])

  useEffect(
    () =>
      api.on('chat:event', (e) => {
        if (eventChatId(e) !== idRef.current) return
        if (e.type === 'status') setCompacting(e.status === 'compacting')
        if (e.type === 'approval') setApproval(e.request)
        if (e.type === 'queue') setQueued(e.items)
        if (e.type === 'message' && e.message.role === 'assistant') setAwaitingReply(false)
        setChat((c) => (c ? applyEvent(c, e) : e.type === 'chat' ? e.chat : c))
      }),
    []
  )

  const fail = useCallback((err: unknown) => setError(errorMessage(err)), [])

  const streaming = chat?.messages.some((m) => m.status === 'streaming') ?? false
  // Waiting only counts until an assistant message (of any status) follows the last user turn.
  const last = chat?.messages[chat.messages.length - 1]
  const waiting = awaitingReply && (!last || last.role === 'user')

  // The reply's first event can arrive before send() learns the new chat's id, so the
  // listener above misses it. Clear the flag once the reply shows up in the chat instead,
  // or it lingers and a later new chat looks like it's generating.
  useEffect(() => {
    if (awaitingReply && last?.role === 'assistant') setAwaitingReply(false)
  }, [awaitingReply, last?.role])

  const send = useCallback(
    async (text: string, model?: string, attachments?: ChatAttachment[], thinking?: ThinkingChoice, setup?: ChatSetup) => {
      setError(null)
      try {
        // /compact runs before replying to anything, and /plan on its own only turns plan mode on: no reply to wait for.
        setAwaitingReply(!/^\/(compact\b|plan\s*$)/i.test(text))
        const id = await api.chats.send(idRef.current, text, model, attachments?.length ? attachments : undefined, thinking, setup)
        if (id !== idRef.current) {
          idRef.current = id
          createdRef.current = id
          onCreated?.(id)
        }
        return id
      } catch (err) {
        setAwaitingReply(false)
        setError(errorMessage(err))
        return null
      }
    },
    [onCreated]
  )

  const stop = useCallback(() => {
    if (idRef.current) void api.chats.cancel(idRef.current)
  }, [])

  const retry = useCallback(() => {
    if (idRef.current) {
      setAwaitingReply(true)
      api.chats.retry(idRef.current).catch((err: unknown) => {
        setAwaitingReply(false)
        fail(err)
      })
    }
  }, [])

  const compact = useCallback(async (instructions?: string) => {
    if (!idRef.current) return
    setError(null)
    try {
      await api.chats.compact(idRef.current, instructions)
    } catch (err) {
      fail(err)
    }
  }, [])

  const queue = useCallback((text: string) => {
    if (idRef.current) api.chats.queue(idRef.current, text).catch(fail)
  }, [])
  const steer = useCallback((id: string) => {
    if (idRef.current) api.chats.steer(idRef.current, id).catch(fail)
  }, [])
  const unqueue = useCallback((id: string) => {
    if (idRef.current) api.chats.unqueue(idRef.current, id).catch(fail)
  }, [])

  return { chat, busy: streaming || waiting || compacting, compacting, approval, send, compact, stop, retry, error, queued, queue, steer, unqueue }
}

export function useChatList(): ChatSummary[] | null {
  const [list, setList] = useState<ChatSummary[] | null>(null)
  useEffect(() => {
    void api.chats.list().then(setList)
    return api.on('chats:changed', setList)
  }, [])
  return list
}
