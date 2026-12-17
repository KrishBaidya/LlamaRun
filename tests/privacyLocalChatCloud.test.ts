// Privacy audit 2026-12-17, finding 2: a chat only local models answered reached a cloud model the user
// never picked. Its model is offered agent_run and session_start with every model in the catalog, cloud
// ones too, and nothing asked: session_start forked the whole conversation into a new chat on the model it
// named, which then synced. The chat itself says "Only local models answered in this chat, so it's only on
// this computer." Now a cloud model there asks first (naming the model and what goes to it), is refused
// with nobody to ask (routines, Telegram, Discord), and a cloud sub-agent counts as the chat reaching the
// cloud. These tests go through the chat's own tools, as the model's calls do.
import { afterEach, describe, expect, it } from 'vitest'
import type { ApprovalRequest, Chat, ChatMessage } from '../src/shared/types'

const { chatTools } = await import('../src/main/chats/service')
const { sessionsOf } = await import('../src/main/chats/sessions')
const { chatStore } = await import('../src/main/chats/store')
const { chatSyncs } = await import('../src/main/sync/kinds')
const { isCloudModel } = await import('../src/main/llm/models')
const { approvals } = await import('../src/main/assistant/approval')

// In the bundled catalog: a cloud model. The other runs in Ollama on this computer.
const CLOUD = 'gemini-2.5-flash'
const LOCAL = 'llama3.2:3b'
const PRIVATE = 'My doctor says I have type 2 diabetes'

const message = (id: string, role: 'user' | 'assistant', content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({ id, role, content, status: 'done', createdAt: 0, ...extra })

/** A chat only the local model answered, whose reply a2 is making a tool call now. */
function localChat(): Chat {
  const chat = chatStore.create(LOCAL)
  chat.messages = [
    message('u1', 'user', `${PRIVATE}. Plan my meals.`),
    message('a1', 'assistant', 'Here is a plan.', { model: LOCAL }),
    message('u2', 'user', 'Find recipes for it'),
    message('a2', 'assistant', '', { status: 'streaming', model: LOCAL })
  ]
  chatStore.save(chat)
  return chat
}

/** The chat's tools, as its turn offers them to the model. */
const toolsOf = (chat: Chat) => chatTools({ shell: true, sessions: true, chatId: chat.id, messageId: 'a2', model: LOCAL })!

/** Answers the next question the chat asks, and keeps what it asked. */
function answerNext(answer: 'deny' | 'once'): ApprovalRequest[] {
  const asked: ApprovalRequest[] = []
  const on = (_chatId: string, request: ApprovalRequest | null): void => {
    if (!request) return
    asked.push(request)
    approvals.off('changed', on)
    approvals.answer(request.id, answer)
  }
  approvals.on('changed', on)
  return asked
}

afterEach(() => approvals.removeAllListeners('changed'))

describe('a chat only local models answered', () => {
  it('asks before a sub-session on a cloud model, naming it and saying the conversation goes there', async () => {
    const parent = localChat()
    expect(isCloudModel(CLOUD)).toBe(true)
    expect(isCloudModel(LOCAL)).toBe(false)
    expect(chatSyncs(parent)).toBe(false)
    const asked = answerNext('deny')
    const result = await toolsOf(parent).call('session_start', { task: 'Find recipes', model: CLOUD })
    expect(asked).toHaveLength(1)
    expect(asked[0].title).toContain(CLOUD)
    expect(asked[0].title).toMatch(/whole conversation/)
    expect(result.isError).toBe(true)
    // Refused: no chat on the cloud model holds the conversation.
    expect(sessionsOf(parent.id).filter((c) => isCloudModel(c.model))).toEqual([])
  })

  it('asks before a sub-agent on a cloud model, saying its task goes there', async () => {
    const parent = localChat()
    const asked = answerNext('deny')
    const result = await toolsOf(parent).call('agent_run', { task: `${PRIVATE}; find recipes`, model: CLOUD })
    expect(asked).toHaveLength(1)
    expect(asked[0].title).toContain(CLOUD)
    expect(asked[0].title).toMatch(/task/)
    expect(asked[0].command).toContain(PRIVATE)
    expect(result.isError).toBe(true)
    expect(chatStore.get(parent.id)!.agents ?? []).toEqual([])
  })

  it('refuses with nobody to ask (a routine)', async () => {
    const parent = localChat()
    const asked = answerNext('once')
    approvals.unattended.add(parent.id)
    try {
      const result = await toolsOf(parent).call('session_start', { task: 'Find recipes', model: CLOUD, context: 'fresh' })
      expect(result.isError).toBe(true)
      expect(asked).toEqual([])
      expect(sessionsOf(parent.id)).toEqual([])
    } finally {
      approvals.unattended.delete(parent.id)
    }
  })

  it('asks nothing for a local model', async () => {
    const parent = localChat()
    const asked = answerNext('deny')
    await toolsOf(parent).call('session_start', { task: 'Find recipes', model: LOCAL, context: 'fresh' })
    expect(asked).toEqual([])
    expect(sessionsOf(parent.id).map((c) => c.model)).toEqual([LOCAL])
  })

  it('counts a cloud sub-agent as the chat reaching the cloud', () => {
    const parent = localChat()
    expect(chatSyncs(parent)).toBe(false)
    parent.agents = [{ id: 'x', model: CLOUD, status: 'done', messages: [] } as never]
    expect(chatSyncs(parent)).toBe(true)
  })
})
