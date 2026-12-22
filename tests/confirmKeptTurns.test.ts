import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

// The server keeps every turn of a chat reply until the app says it has stored it.
const cloud = vi.hoisted(() => ({ online: true, confirmed: [] as string[][], released: [] as string[] }))
vi.mock('../src/main/llm/cloud', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/llm/cloud')>()
  return {
    ...real,
    confirmSavedTurns: async (ids: string[]) => (cloud.online ? (cloud.confirmed.push([...ids]), true) : false),
    releaseSavedTurn: async (id: string) => (cloud.online ? (cloud.released.push(id), true) : false),
    dropSavedTurn: () => undefined
  }
})
const model = vi.hoisted(() => ({ script: null as null | ((opts: Record<string, unknown>) => Promise<string>) }))
vi.mock('../src/main/llm', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/llm')>()
  return { ...real, generate: (_input: unknown, opts: Record<string, unknown>) => model.script!(opts) }
})

const { chatService } = await import('../src/main/chats/service')
const { chatStore } = await import('../src/main/chats/store')
const { pluginHost } = await import('../src/main/plugins/host')
const { userDataPath } = await import('../src/main/paths')

const listed = (name = 'KeptTurnsToConfirm.json'): string[] => {
  const file = userDataPath(name)
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as string[]) : []
}
const onDisk = (chatId: string): { messages: { round?: { id: string } }[] } =>
  JSON.parse(readFileSync(join(userDataPath('chats'), `${chatId}.json`), 'utf8'))

/** A reply of two cloud turns: a tool call, then the answer. `between` runs as the second turn starts. */
function twoTurns(between?: (chatId: string) => void, fail = false): void {
  model.script = async (opts) => {
    const onRound = opts.onRound as (id: string) => void
    const onTool = opts.onTool as (c: { id: string; name: string; server: string; args: Record<string, unknown> }) => void
    const onToolResult = opts.onToolResult as (id: string, r: unknown) => void
    onRound('turn-one')
    onTool({ id: 'c1', name: 'read_file', server: 'Llama Run', args: {} })
    onToolResult('c1', { content: [{ type: 'text', text: 'ok' }] })
    onRound('turn-two')
    between?.(String(opts.cacheKey))
    if (fail) throw new Error('Could not reach LlamaRun server: connection reset')
    ;(opts.onToken as (t: string) => void)('Done.')
    return 'Done.'
  }
}

describe('the turns of a cloud reply', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    cloud.online = true
    cloud.confirmed = []
    cloud.released = []
  })
  const hooks = (): void => {
    vi.spyOn(pluginHost, 'beforeTextGeneration').mockResolvedValue({ cancel: false, input_text: 'go', model: '' } as never)
    vi.spyOn(pluginHost, 'afterTextGeneration').mockImplementation(async (_i, response) => ({ response_text: response }) as never)
  }

  it('are confirmed to the server once on disk: each earlier one as the next starts, all of them when the reply ends', async () => {
    hooks()
    const seen: { listed: string[]; savedRound?: string }[] = []
    twoTurns((chatId) => seen.push({ listed: listed(), savedRound: onDisk(chatId).messages.at(-1)?.round?.id }))
    const chat = chatStore.create('m')
    await chatService.ask(chat.id, 'go', { model: 'm' }).done
    // As the second turn started, the chat on disk had it, and the first was listed to confirm.
    expect(seen).toEqual([{ listed: ['turn-one'], savedRound: 'turn-two' }])
    await vi.waitFor(() => expect(cloud.confirmed.flat()).toEqual(['turn-one', 'turn-two']))
    expect(listed()).toEqual([])
  })

  it('stay listed while the server is out of reach, and go on a later try', async () => {
    hooks()
    cloud.online = false
    twoTurns()
    const chat = chatStore.create('m')
    await chatService.ask(chat.id, 'go', { model: 'm' }).done
    await vi.waitFor(() => expect(listed()).toEqual(['turn-one', 'turn-two']))
    cloud.online = true
    await chatService.confirmKeptTurns()
    expect(cloud.confirmed.flat()).toEqual(['turn-one', 'turn-two'])
    expect(listed()).toEqual([])
  })

  it('of a reply that failed: the earlier ones are confirmed, the failed one is let go instead', async () => {
    hooks()
    twoTurns(undefined, true)
    const chat = chatStore.create('m')
    const reply = await chatService.ask(chat.id, 'go', { model: 'm' }).done
    expect(reply.status).toBe('error')
    await vi.waitFor(() => expect(cloud.released).toEqual(['turn-two']))
    await vi.waitFor(() => expect(cloud.confirmed.flat()).toEqual(['turn-one']))
  })

  it('of a stopped reply: its last turn is let go, not confirmed, and tried again until the server has it', async () => {
    hooks()
    cloud.online = false
    twoTurns((chatId) => chatService.cancel(chatId))
    const chat = chatStore.create('m')
    const reply = await chatService.ask(chat.id, 'go', { model: 'm' }).done
    expect(reply.status).toBe('cancelled')
    // A confirmation would leave nothing to stop the server keeping a turn it's still finishing.
    expect(listed()).toEqual(['turn-one'])
    expect(listed('KeptTurnsToRelease.json')).toEqual(['turn-two'])
    cloud.online = true
    await chatService.releaseKeptTurns()
    expect(cloud.released).toEqual(['turn-two'])
    expect(listed('KeptTurnsToRelease.json')).toEqual([])
  })
})
