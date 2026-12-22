import { describe, expect, it, vi } from 'vitest'
import type { HistoryMessage, ToolBridge } from '../src/main/llm/types'

// A model that answers by what it was last told; the parent's model starts a sub-session.
const model = vi.hoisted(() => ({
  script: null as null | ((input: HistoryMessage[], opts: Record<string, unknown>) => Promise<string>)
}))
vi.mock('../src/main/llm', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/llm')>()
  return {
    ...real,
    modelCatalog: async () => ({ groups: [], ollamaRunning: false }),
    generate: (input: HistoryMessage[], opts: Record<string, unknown>) => model.script!(input, opts)
  }
})

const { chatService } = await import('../src/main/chats/service')
const { chatStore } = await import('../src/main/chats/store')
const { approvals } = await import('../src/main/assistant/approval')
const { sessionsOf } = await import('../src/main/chats/sessions')
const { syncedChat } = await import('../src/main/sync/kinds')

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('Timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe('a sub-session, end to end', () => {
  it('forks the chat, works by itself, and its answer comes back to the parent as a new turn', async () => {
    let childSaw: HistoryMessage[] = []
    let offered: string[] = []
    let childOffered: string[] = []
    model.script = async (input, opts) => {
      const last = String(input[input.length - 1].content)
      const tools = opts.tools as ToolBridge | undefined
      if (last === 'plan the trip') return 'Day 1: Rome.'
      if (last === 'now book it') {
        offered = tools?.tools.map((t) => t.name) ?? []
        const started = await tools!.call('session_start', { task: 'Find hotels', title: 'Hotels' })
        return `Asked: ${(started.content as { text?: string }[]).map((c) => c.text ?? '').join('')}`
      }
      if (last.startsWith('[chat "')) {
        childSaw = input
        childOffered = tools?.tools.map((t) => t.name) ?? []
        return 'Hotel Roma, 120 EUR.'
      }
      if (last.startsWith('[sub-session ')) return 'Booked Hotel Roma.'
      return 'ok'
    }

    const first = chatService.ask(null, 'plan the trip', { model: 'm' })
    await first.done
    const parentId = first.chatId
    await chatService.ask(parentId, 'now book it').done
    expect(offered).toEqual(expect.arrayContaining(['session_start', 'session_message', 'session_stop']))

    const [child] = sessionsOf(parentId)
    expect(child.title).toBe('Hotels')
    // The parent hears back: a new turn carrying the sub-session's answer, and its reply to it.
    await until(() => chatStore.get(parentId)!.messages.length === 6 && chatStore.get(parentId)!.messages[5].status === 'done')
    expect(childSaw.slice(0, 3).map((m) => m.content)).toEqual(['plan the trip', 'Day 1: Rome.', 'now book it'])
    // The task, with what a sub-session is told on every turn.
    expect(childSaw[3].content).toMatch(/^\[chat "plan the trip" asks\]\nFind hotels\n\n<turn-instructions>\nThis chat is a sub-session/)
    // A sub-session can start its own.
    expect(childOffered).toContain('session_start')
    expect(child.messages[3].agent).toEqual({ id: parentId, name: 'plan the trip', kind: 'parent' })
    expect(child.messages[4].content).toBe('Hotel Roma, 120 EUR.')

    const parent = chatStore.get(parentId)!
    expect(parent.messages[3].content).toContain(`Started sub-session ${child.id} ("Hotels")`)
    expect(parent.messages[4].agent).toEqual({ id: child.id, name: 'Hotels', kind: 'session' })
    expect(parent.messages[4].content).toBe(`[sub-session ${child.id} ("Hotels") finished]\nHotel Roma, 120 EUR.`)
    expect(parent.messages[5].content).toBe('Booked Hotel Roma.')
    // The sidebar lists it under its parent.
    expect(chatService.list().find((c) => c.id === child.id)?.parent).toBe(parentId)

    // The user talks to the sub-session directly: that answer stays there.
    model.script = async () => 'Just for you.'
    await chatService.ask(child.id, 'any cheaper?').done
    await new Promise((r) => setTimeout(r, 50))
    expect(chatStore.get(parentId)!.messages).toHaveLength(6)
  })

  it("keeps a routine's limits in the sub-session it starts and in the answer turn", async () => {
    let childOffered: string[] = []
    let answerOffered: string[] = []
    let childUnwatched = false
    model.script = async (input, opts) => {
      const last = String(input[input.length - 1].content)
      const tools = opts.tools as ToolBridge | undefined
      // A routine's run is told to put long work in the background.
      if (last.startsWith('check prices')) {
        expect(last).toContain('scheduled routine run')
        await tools!.call('session_start', { task: 'Look up shipping', title: 'Shipping' })
        return 'Started.'
      }
      if (last.startsWith('[chat "')) {
        childOffered = tools?.tools.map((t) => t.name) ?? []
        // Nobody watches the sub-session either: its questions are denied, not left waiting.
        const child = chatStore.everyChat().find((c) => c.parent && c.title === 'Shipping')
        childUnwatched = Boolean(child && approvals.unattended.has(child.id))
        return '5 EUR.'
      }
      if (last.startsWith('[sub-session ')) {
        answerOffered = tools?.tools.map((t) => t.name) ?? []
        return 'Shipping is 5 EUR.'
      }
      return 'ok'
    }
    const run = chatService.ask(null, 'check prices', { model: 'm', turn: { routine: true } })
    await run.done
    await until(() => answerOffered.length > 0)
    // A routine's run can't schedule more routines; neither can what it starts.
    expect(childOffered.length).toBeGreaterThan(0)
    expect(childOffered).not.toContain('routine_create')
    expect(answerOffered).not.toContain('routine_create')
    expect(answerOffered).toContain('notify_user')
    expect(childUnwatched).toBe(true)
    expect(chatStore.everyChat().some((c) => approvals.unattended.has(c.id))).toBe(false)
  })

  it("never tells a fresh cloud sub-session a local chat's title: not in its requests, its messages or what syncs", async () => {
    const CLOUD = 'gemini-2.5-flash'
    const sent: string[] = []
    let childId = ''
    model.script = async (input, opts) => {
      const tools = opts.tools as ToolBridge | undefined
      if (opts.model === CLOUD) {
        sent.push(JSON.stringify([input, { ...opts, tools: tools?.tools }]))
        return 'It is 42.'
      }
      const last = String(input[input.length - 1].content)
      if (last.startsWith('LOCAL_TITLE_ONLY')) childId = String((await tools!.call('session_start', { task: 'Add 40 and 2', title: 'Sum', context: 'fresh', model: CLOUD })).session)
      if (last.startsWith('ask it more')) await tools!.call('session_message', { id: childId, message: 'Add one more' })
      return 'ok'
    }
    const allow = (_id: string, request: { id: string } | null): void => void (request && approvals.answer(request.id, 'once'))
    approvals.on('changed', allow)
    try {
      const first = chatService.ask(null, 'LOCAL_TITLE_ONLY and my diagnosis', { model: 'm' })
      await first.done
      const idle = (): boolean => !chatService.isRunning(first.chatId) && !chatService.isRunning(childId)
      await until(() => sent.length === 1 && idle())
      // Renamed later: that isn't the sub-session's to know either.
      chatStore.get(first.chatId)!.title = 'LOCAL_TITLE_ONLY, renamed'
      await until(idle)
      await chatService.ask(first.chatId, 'ask it more').done
      await until(() => sent.length === 2 && idle())
      const child = chatStore.get(childId)!
      expect(child.parent!.chatId).toBe(first.chatId)
      expect(sent.join('\n')).toContain('Add one more')
      expect(sent.join('\n')).not.toContain('LOCAL_TITLE_ONLY')
      expect(JSON.stringify(syncedChat(child))).not.toContain('LOCAL_TITLE_ONLY')
    } finally {
      approvals.off('changed', allow)
    }
  })
})
