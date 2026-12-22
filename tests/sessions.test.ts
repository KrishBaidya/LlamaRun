import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Chat, ChatMessage } from '../src/shared/types'

const { callSession, reportBack, sessionsOf, sessionInstructions } = await import('../src/main/chats/sessions')
const { agents } = await import('../src/main/chats/subagent')
const { chatStore } = await import('../src/main/chats/store')
const { userDataPath } = await import('../src/main/paths')

const text = (r: { content: unknown[] }): string => (r.content as { text?: string }[]).map((c) => c.text ?? '').join('')

function host(running = new Set<string>()) {
  return {
    running,
    ask: vi.fn(),
    isRunning: (id: string) => running.has(id),
    cancel: vi.fn(),
    changed: vi.fn()
  }
}

const message = (id: string, role: 'user' | 'assistant', content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  role,
  content,
  status: 'done',
  createdAt: 0,
  ...extra
})

function parentChat(title = 'Trip plan'): Chat {
  const chat = chatStore.create('m')
  chat.title = title
  chat.messages = [message('u1', 'user', 'plan the trip'), message('a1', 'assistant', 'Day 1: Rome.'), message('u2', 'user', 'now book it'), message('a2', 'assistant', '', { status: 'streaming' })]
  chatStore.save(chat)
  return chat
}

const ctxFor = (chat: Chat, h = host(), extra: { plan?: boolean; limits?: { typed: boolean; routine?: boolean; remote?: boolean } } = {}) => ({
  chatId: chat.id,
  parentMessageId: 'a2',
  model: 'm',
  models: ['m', 'other'],
  plan: extra.plan ?? false,
  host: h,
  limits: extra.limits
})

describe('session_start', () => {
  it('forks the chat into a sub-session with the conversation before the call, and starts it on the task', () => {
    const parent = parentChat()
    parent.compaction = { summary: 's', throughMessageId: 'a1', createdAt: 0 } as Chat['compaction']
    parent.project = 'C:\\work'
    parent.messages[1].changedFiles = ['C:\\work\\a.txt']
    parent.messages[1].round = { id: 'r1', parts: 0, tail: 0 }
    parent.agents = [
      { id: 'ag', name: 'Look', model: 'm', status: 'running', messages: [message('x', 'assistant', '', { status: 'streaming', changedFiles: ['C:\\work\\b.txt'] })], parentMessageId: 'a1', createdAt: 0, updatedAt: 0 }
    ]
    const h = host()
    const result = callSession('session_start', { task: 'Find hotels', title: 'Hotels' }, ctxFor(parent, h))
    const [child] = sessionsOf(parent.id)
    expect(result.session).toBe(child.id)
    expect(text(result)).toContain(`Started sub-session ${child.id} ("Hotels")`)
    expect(child.title).toBe('Hotels')
    expect(child.parent).toEqual({ chatId: parent.id, messageId: 'a2', title: 'Trip plan' })
    expect(child.project).toBe('C:\\work')
    // Everything before the reply making the call; the copies are its own.
    expect(child.messages.map((m) => m.id)).toEqual(['u1', 'a1', 'u2'])
    expect(child.messages[0]).not.toBe(parent.messages[0])
    // Undo and crash recovery stay with the parent's reply (its backups, its saved turn).
    expect(child.messages[1].changedFiles).toBeUndefined()
    expect(child.messages[1].round).toBeUndefined()
    expect(parent.messages[1].changedFiles).toEqual(['C:\\work\\a.txt'])
    expect(child.compaction?.throughMessageId).toBe('a1')
    expect(child.agents?.[0].status).toBe('stopped')
    expect(child.agents?.[0].messages[0].status).toBe('cancelled')
    expect(child.agents?.[0].messages[0].changedFiles).toBeUndefined()
    expect(parent.agents[0].messages[0].changedFiles).toEqual(['C:\\work\\b.txt'])
    expect(parent.agents[0].status).toBe('running')
    expect(h.ask).toHaveBeenCalledWith(child.id, '[chat "Trip plan" asks]\nFind hotels', { agent: { id: parent.id, name: 'Trip plan', kind: 'parent' } })
    expect(sessionInstructions(child)).toContain('the chat "Trip plan" started it')
  })

  it('starts empty with a fresh context, and plans when the parent does', () => {
    const parent = parentChat('Fresh one')
    callSession('session_start', { task: 'Write the tests', context: 'fresh' }, ctxFor(parent, host(), { plan: true }))
    const [child] = sessionsOf(parent.id)
    expect(child.messages).toEqual([])
    expect(child.title).toBe('Write the tests')
    expect(child.plan).toBe(true)
  })

  it('keeps the parent\'s mode: Accept edits stays Accept edits, Manual stays Manual', () => {
    const accepting = parentChat('Edits')
    accepting.project = 'C:\\work'
    accepting.permissionMode = 'accept-edits'
    callSession('session_start', { task: 'Fix the tests', context: 'fresh' }, ctxFor(accepting))
    expect(sessionsOf(accepting.id)[0].permissionMode).toBe('accept-edits')

    const manual = parentChat('Asks')
    callSession('session_start', { task: 'Fix the tests', context: 'fresh' }, ctxFor(manual))
    expect(sessionsOf(manual.id)[0].permissionMode).toBeUndefined()
  })

  it('starts as many as asked, from sub-sessions too, and refuses only a model there is none of', () => {
    const parent = parentChat()
    expect(callSession('session_start', { task: 't', model: 'nope' }, ctxFor(parent)).isError).toBe(true)
    const running = new Set<string>()
    const h = host(running)
    for (let i = 0; i < 9; i++) {
      expect(callSession('session_start', { task: `t${i}` }, ctxFor(parent, h)).isError).toBeFalsy()
      running.add(sessionsOf(parent.id)[i].id)
    }
    const child = sessionsOf(parent.id)[0]
    callSession('session_start', { task: 'deeper' }, ctxFor(child, h))
    expect(sessionsOf(child.id)).toHaveLength(1)

    // A chat a plugin chose not to save forks into one that isn't saved either.
    const unsaved = chatStore.create('m', true)
    callSession('session_start', { task: 't' }, ctxFor(unsaved, h))
    expect(sessionsOf(unsaved.id)[0].ephemeral).toBe(true)
  })

  it('takes back a sub-session that could not start', () => {
    const parent = parentChat('Busy')
    const h = host()
    h.ask.mockImplementation(() => {
      throw new Error('Wait for the current response')
    })
    const result = callSession('session_start', { task: 't' }, ctxFor(parent, h))
    expect(result.isError).toBe(true)
    expect(sessionsOf(parent.id)).toEqual([])
  })
})

describe('what a sub-session may do', () => {
  it('keeps to the limits of the turn that started it, there and on the way back', () => {
    const parent = parentChat()
    const h = host()
    const limits = { typed: true, routine: true }
    callSession('session_start', { task: 'Check prices' }, ctxFor(parent, h, { limits }))
    const [child] = sessionsOf(parent.id)
    expect(h.ask).toHaveBeenCalledWith(child.id, expect.any(String), expect.objectContaining({ limits }))
    // A message to it while it works waits with the same limits.
    h.running.add(child.id)
    callSession('session_message', { id: child.id, message: 'and shipping' }, ctxFor(parent, h, { limits }))
    expect(agents.takeNotes(child.id)[0].limits).toEqual(limits)
    // Its answer goes back with them too.
    const user = message('cu', 'user', 'x', { agent: { id: parent.id, name: 'Trip plan', kind: 'parent' } })
    reportBack(child, user, message('ca', 'assistant', '42 EUR'), limits)
    expect(agents.takeNotes(parent.id)[0].limits).toEqual(limits)
  })
})

describe('session_message and session_stop', () => {
  it('starts an idle sub-session on the message, and gives a working one the message before its next step', () => {
    const parent = parentChat()
    const running = new Set<string>()
    const h = host(running)
    callSession('session_start', { task: 't' }, ctxFor(parent, h))
    const [child] = sessionsOf(parent.id)
    h.ask.mockClear()
    callSession('session_message', { id: child.id, message: 'also cars' }, ctxFor(parent, h))
    expect(h.ask).toHaveBeenCalledWith(child.id, '[chat "Trip plan" asks]\nalso cars', { agent: { id: parent.id, name: 'Trip plan', kind: 'parent' } })

    running.add(child.id)
    const sent = callSession('session_message', { id: child.id, message: 'and trains' }, ctxFor(parent, h))
    expect(text(sent)).toContain('before its next step')
    expect(agents.takeNotes(child.id)).toEqual([{ agent: { id: parent.id, name: 'Trip plan', kind: 'parent' }, text: '[chat "Trip plan" asks]\nand trains' }])
  })

  it("names the chat's sub-sessions for an unknown id, and won't send a plan's message to one that isn't planning", () => {
    const parent = parentChat()
    const h = host()
    callSession('session_start', { task: 'Hotels' }, ctxFor(parent, h))
    const [child] = sessionsOf(parent.id)
    const unknown = callSession('session_message', { id: 'nope', message: 'x' }, ctxFor(parent, h))
    expect(text(unknown)).toContain(`Sub-sessions: ${child.id} (Hotels)`)
    expect(callSession('session_message', { id: child.id, message: 'x' }, ctxFor(parent, h, { plan: true })).isError).toBe(true)
    // Another chat's sub-session is not this chat's.
    expect(callSession('session_message', { id: child.id, message: 'x' }, ctxFor(parentChat('Other'), h)).isError).toBe(true)
  })

  it('stops a working sub-session, and its "was stopped" does not go back to the parent that stopped it', () => {
    const parent = parentChat()
    const running = new Set<string>()
    const h = host(running)
    callSession('session_start', { task: 't' }, ctxFor(parent, h))
    const [child] = sessionsOf(parent.id)
    expect(text(callSession('session_stop', { id: child.id }, ctxFor(parent, h)))).toContain("wasn't working")
    running.add(child.id)
    expect(text(callSession('session_stop', { id: child.id }, ctxFor(parent, h)))).toContain('Stopped')
    expect(h.cancel).toHaveBeenCalledWith(child.id)
    const asked = message('q', 'user', '[chat "Trip plan" asks]\nt', { agent: { id: parent.id, name: 'Trip plan', kind: 'parent' } })
    reportBack(child, asked, message('r', 'assistant', 'partial', { status: 'cancelled' }))
    expect(agents.hasNotes(parent.id)).toBe(false)
  })
})

describe('answers back to the parent', () => {
  it('sends the answer to a turn the parent asked for, and not to one the user typed in the sub-session', () => {
    const parent = parentChat()
    callSession('session_start', { task: 't', title: 'Hotels' }, ctxFor(parent))
    const [child] = sessionsOf(parent.id)
    reportBack(child, message('q', 'user', 'typed here'), message('r', 'assistant', 'Hello'))
    expect(agents.hasNotes(parent.id)).toBe(false)

    const asked = message('q2', 'user', 'x', { agent: { id: parent.id, name: 'Trip plan', kind: 'parent' } })
    reportBack(child, asked, message('r2', 'assistant', 'Hotel Roma, 120 EUR.'))
    // A message the parent sent mid-reply counts too.
    const steered = message('r3', 'assistant', 'Trains too.', { parts: [{ type: 'steer', text: 'x', agent: { id: parent.id, name: 'Trip plan', kind: 'parent' } }] })
    reportBack(child, message('q3', 'user', 'typed'), steered)
    reportBack(child, asked, message('r4', 'assistant', '', { status: 'error', error: 'Quota' }))
    expect(agents.takeNotes(parent.id)).toEqual([
      { agent: { id: child.id, name: 'Hotels', kind: 'session' }, text: `[sub-session ${child.id} ("Hotels") finished]\nHotel Roma, 120 EUR.` },
      { agent: { id: child.id, name: 'Hotels', kind: 'session' }, text: `[sub-session ${child.id} ("Hotels") finished]\nTrains too.` },
      { agent: { id: child.id, name: 'Hotels', kind: 'session' }, text: `[sub-session ${child.id} ("Hotels") failed]\nQuota` }
    ])
  })

  it("sends only the reply's last message, not the narration between its tool calls", () => {
    const parent = parentChat()
    callSession('session_start', { task: 't', title: 'Hotels' }, ctxFor(parent))
    const [child] = sessionsOf(parent.id)
    const asked = message('q', 'user', 'x', { agent: { id: parent.id, name: 'Trip plan', kind: 'parent' } })
    const reply = message('r', 'assistant', 'Searching hotels.\n\nComparing prices.\n\nHotel Roma is cheapest: 120 EUR.', {
      parts: [
        { type: 'text', text: 'Searching hotels.' },
        { type: 'tool', id: 't1', name: 'web_fetch', server: 'Llama Run', args: {}, status: 'done', result: '…' },
        { type: 'text', text: 'Comparing prices.' },
        { type: 'tool', id: 't2', name: 'web_fetch', server: 'Llama Run', args: {}, status: 'done', result: '…' },
        { type: 'text', text: 'Hotel Roma is cheapest: 120 EUR.' }
      ]
    })
    reportBack(child, asked, reply)
    expect(agents.takeNotes(parent.id)[0].text).toBe(`[sub-session ${child.id} ("Hotels") finished]\nHotel Roma is cheapest: 120 EUR.`)
  })

  it('sends the answer that comes back from work it handed off for the parent, not for work the user asked for there', () => {
    const parent = parentChat()
    callSession('session_start', { task: 't', title: 'Hotels' }, ctxFor(parent))
    const [child] = sessionsOf(parent.id)
    const fromParent = message('q', 'user', 'find hotels', { agent: { id: parent.id, name: 'Trip plan', kind: 'parent' } })
    const handedOff = message('a1', 'assistant', 'A sub-agent is checking prices.')
    // Its sub-agent finished: a new turn, started by that sub-agent's answer.
    const back = message('q2', 'user', '[sub-agent "Prices" finished]', { agent: { id: 'agent-1', name: 'Prices' } })
    const answer = message('a2', 'assistant', 'Hotel Roma: 120 EUR.')
    child.messages = [fromParent, handedOff, back, answer]
    reportBack(child, back, answer)
    expect(agents.takeNotes(parent.id).map((n) => n.text)).toEqual([`[sub-session ${child.id} ("Hotels") finished]\nHotel Roma: 120 EUR.`])

    // The user typed in the sub-session and asked for that work: its answer stays there.
    const typed = message('q3', 'user', 'and flights?')
    const back2 = message('q4', 'user', '[sub-agent "Flights" finished]', { agent: { id: 'agent-2', name: 'Flights' } })
    const answer2 = message('a4', 'assistant', 'Flights: 90 EUR.')
    child.messages.push(typed, message('a3', 'assistant', 'Checking.'), back2, answer2)
    reportBack(child, back2, answer2)
    expect(agents.takeNotes(parent.id)).toEqual([])
  })
})

describe('deleting a forked chat', () => {
  it('keeps attached files the other chat still has', () => {
    const dir = (id: string) => join(userDataPath('Attachments'), id)
    mkdirSync(dir('att1'), { recursive: true })
    const withFile = (title: string): Chat => {
      const chat = chatStore.create('m')
      chat.title = title
      chat.messages = [message('u', 'user', 'see file', { attachments: [{ id: 'att1', kind: 'document', name: 'a.txt', path: join(dir('att1'), 'a.txt') }] as ChatMessage['attachments'] })]
      chatStore.save(chat)
      return chat
    }
    const a = withFile('a')
    const b = withFile('b')
    chatStore.delete(a.id)
    expect(existsSync(dir('att1'))).toBe(true)
    chatStore.delete(b.id)
    expect(existsSync(dir('att1'))).toBe(false)
  })
})
