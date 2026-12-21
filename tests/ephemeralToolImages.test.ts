import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import type { Chat, ToolPart } from '../src/shared/types'
import type { GenerateInput, GenerateOptions } from '../src/main/llm/types'

// Images decode here, so a tool's screenshot is really written to "Tool images".
const userData = mkdtempSync(join(tmpdir(), 'llamarun-ephemeral-images-'))
vi.mock('electron', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>()
  const image = { isEmpty: () => false, getSize: () => ({ width: 10, height: 10 }), toJPEG: () => Buffer.from('jpeg') }
  return {
    ...real,
    app: { ...(real.app as object), getPath: () => userData },
    nativeImage: { ...(real.nativeImage as object), createFromBuffer: () => image }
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
const { agents, answerText } = await import('../src/main/chats/subagent')

afterAll(() => rmSync(userData, { recursive: true, force: true }))

const folder = join(userData, 'Tool images')
const kept = (): string[] => (existsSync(folder) ? readdirSync(folder) : [])
const screenshot = { content: [{ type: 'image', data: Buffer.from('png').toString('base64'), mimeType: 'image/png' }] }

describe('images a tool returns', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(folder, { recursive: true, force: true })
  })

  async function reply(ephemeral: boolean): Promise<ToolPart> {
    vi.spyOn(pluginHost, 'beforeTextGeneration').mockResolvedValue({ cancel: false, input_text: 'look', model: '' } as never)
    vi.spyOn(pluginHost, 'afterTextGeneration').mockImplementation(async (_i, response) => ({ response_text: response }) as never)
    model.script = async (opts) => {
      const onTool = opts.onTool as (c: { id: string; name: string; server: string; args: Record<string, unknown> }) => void
      const onToolResult = opts.onToolResult as (id: string, r: unknown) => void
      onTool({ id: 'shot', name: 'computer_screenshot', server: 'Computer use', args: {} })
      onToolResult('shot', screenshot)
      return 'Done.'
    }
    const message = await chatService.ask(null, 'look', { model: 'm', ephemeral }).done
    return message.parts!.find((p): p is ToolPart => p.type === 'tool')!
  }

  it('are kept on disk for a saved chat', async () => {
    const part = await reply(false)
    expect(part.images).toHaveLength(1)
    expect(kept()).toHaveLength(1)
  })

  it("stay off disk in a chat kept off disk (a plugin's save=False)", async () => {
    const part = await reply(true)
    expect(part.images).toBeUndefined()
    expect(kept()).toEqual([])
  })

  it('stay off disk in a sub-agent of a chat kept off disk', async () => {
    const run = async (chat: Chat): Promise<void> => {
      const generate = async (_input: GenerateInput, opts: GenerateOptions): Promise<string> => {
        opts.onTool?.({ id: 'shot', name: 'computer_screenshot', server: 'Computer use', args: {} })
        opts.onToolResult?.('shot', screenshot as never)
        return 'Looked.'
      }
      const result = await agents.call('agent_run', { task: 'look' }, {
        chatId: chat.id,
        parentMessageId: 'm1',
        bridge: { tools: [], call: async () => ({ content: [] }) },
        model: 'm',
        readOnly: false,
        generate,
        optionsFor: async () => ({ vision: false }),
        models: ['m']
      } as never)
      expect(answerText(result as never)).toContain('Looked.')
    }
    const saved = chatStore.create('m')
    saved.messages.push({ id: 'u', role: 'user', content: 'hi', status: 'done', createdAt: 0 })
    chatStore.save(saved)
    await run(saved)
    expect(kept()).toHaveLength(1)

    rmSync(folder, { recursive: true, force: true })
    const offDisk = chatStore.create('m', true)
    offDisk.messages.push({ id: 'u', role: 'user', content: 'hi', status: 'done', createdAt: 0 })
    await run(offDisk)
    expect(kept()).toEqual([])
  })
})
