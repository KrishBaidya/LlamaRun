import { beforeEach, describe, expect, it, vi } from 'vitest'

const shown: string[] = []
vi.mock('electron', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./fakes/electron')>()),
  Notification: class {
    constructor(private o: { body: string }) {}
    on(): void {}
    show(): void {
      shown.push(this.o.body)
    }
  }
}))
vi.mock('../src/main/windows/chat', () => ({ openChatWindow: () => undefined }))

/** What the fake run does: maybe call notify_user, then reply. */
const run = vi.hoisted(() => ({
  notify: null as string | null,
  hang: null as Promise<void> | null,
  stop: null as (() => void) | null,
  stopped: false,
  followUp: null as ((chatId: string, done: Promise<unknown>, limits?: { routine?: boolean }) => void) | null
}))
vi.mock('../src/main/chats/service', async () => {
  const { callBuiltinTool } = await import('../src/main/assistant/builtins')
  return {
    chatService: {
      ask: (_chatId: string | null) => ({
        chatId: 'routine-chat',
        done: (async () => {
          if (run.notify) await callBuiltinTool('notify_user', { text: run.notify }, { chatId: 'routine-chat' })
          if (run.hang) await run.hang
          return { status: run.stopped ? 'cancelled' : 'done', content: 'Nothing new on the page.' }
        })()
      }),
      cancel: () => {
        run.stopped = true
        run.stop?.()
      },
      on: (event: string, listener: NonNullable<typeof run.followUp>) => {
        if (event === 'followUp') run.followUp = listener
      }
    }
  }
})

const { runRoutine, stopRoutine, startRoutines } = await import('../src/main/routines/scheduler')
const { routineStore } = await import('../src/main/routines/store')
const { builtinTools, callBuiltinTool } = await import('../src/main/assistant/builtins')

beforeEach(() => {
  shown.length = 0
  run.notify = null
  run.hang = null
  run.stop = null
  run.stopped = false
})

describe('routine notifications', () => {
  it('offers notify_user only in routine runs', () => {
    expect(builtinTools({ shell: true, routine: true }).map((t) => t.name)).toContain('notify_user')
    expect(builtinTools({ shell: true }).map((t) => t.name)).not.toContain('notify_user')
  })

  it('a quiet routine stays silent unless the run calls notify_user', async () => {
    const r = routineStore.add('check the price', 'every 2h', undefined, true)
    await runRoutine(r)
    expect(shown).toEqual([])
    run.notify = 'The price dropped to 499.'
    await runRoutine(routineStore.get(r.id)!)
    expect(shown).toEqual(['The price dropped to 499.'])
  })

  it('a normal routine still notifies with its reply', async () => {
    const r = routineStore.add('summarise the news', 'daily 9:00')
    await runRoutine(r)
    expect(shown).toEqual(['Nothing new on the page.'])
  })

  it('a run still going when due again is reported once and shows as running, and Stop ends it', async () => {
    run.hang = new Promise<void>((resolve) => (run.stop = resolve))
    const r = routineStore.add('build the site', 'every 1h')
    const first = runRoutine(r)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(routineStore.get(r.id)!.runningSince).toBeTypeOf('number')
    // Due again, twice: the user hears once, and the schedule moves on.
    await runRoutine(routineStore.get(r.id)!)
    await runRoutine(routineStore.get(r.id)!)
    expect(shown.filter((b) => b.startsWith('Still running since'))).toHaveLength(1)
    expect(routineStore.get(r.id)!.next).toBeGreaterThan(Date.now())
    stopRoutine(r.id)
    await first
    expect(routineStore.get(r.id)!.runningSince).toBeUndefined()
    expect(routineStore.get(r.id)!.lastStatus).toBe('stopped')
  })

  it("tells the user what a run's background work brought back after the run ended", async () => {
    startRoutines()
    const r = routineStore.add('watch the price', 'every 3h', undefined, true)
    routineStore.update(r.id, { chatId: 'routine-chat-2' })
    await callBuiltinTool('notify_user', { text: 'It dropped to 450.' }, { chatId: 'routine-chat-2' })
    run.followUp!('routine-chat-2', Promise.resolve({ status: 'done', content: 'Checked.' }), { routine: true })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(shown).toEqual(['It dropped to 450.'])
    // A turn in that chat for work the user asked for themselves isn't the routine's to report.
    run.followUp!('routine-chat-2', Promise.resolve({ status: 'error', content: '', error: 'x' }), {})
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(shown).toEqual(['It dropped to 450.'])
  })
})
