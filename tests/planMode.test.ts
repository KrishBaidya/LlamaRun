import { describe, expect, it, vi } from 'vitest'
import type { ApprovalRequest, McpToolInfo } from '../src/shared/types'
import type { ToolBridge } from '../src/main/llm/types'

/** What the fake model saw: the tools before and after it asked to leave plan mode. */
const seen = vi.hoisted(() => ({ before: [] as string[], after: [] as string[], result: '' }))
vi.mock('../src/main/llm', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/llm')>()
  return {
    ...real,
    modelCatalog: async () => ({ groups: [], ollamaRunning: false }),
    generate: async (_input: unknown, opts: { tools?: ToolBridge }) => {
      seen.before = opts.tools!.tools.map((t) => t.name)
      const result = await opts.tools!.call('exit_plan', { plan: '1. Read the code\n2. Fix the bug' })
      seen.result = (result.content as { text?: string }[]).map((c) => c.text ?? '').join('')
      seen.after = opts.tools!.tools.map((t) => t.name)
      return 'Done.'
    }
  }
})

const { allowedTools, runsInPlan } = await import('../src/main/assistant/planMode')
const { chatService } = await import('../src/main/chats/service')
const { approvals } = await import('../src/main/assistant/approval')
const { pluginHost } = await import('../src/main/plugins/host')

const tool = (name: string, readOnly?: boolean): McpToolInfo => ({ name, server: 'x', description: '', inputSchema: {}, ...(readOnly ? { readOnly } : {}) })

/** Answers the next approval card the way the user would. */
function onCard(answer: (request: ApprovalRequest) => void): () => void {
  const listener = (_chat: string, request: ApprovalRequest | null): void => {
    if (request) queueMicrotask(() => answer(request))
  }
  approvals.on('changed', listener)
  return () => approvals.off('changed', listener)
}

describe('plan mode tools', () => {
  it('offers every MCP tool while planning, runs only reading ones, and offers exit_plan only while planning', () => {
    const hinted: McpToolInfo = { ...tool('linear_list'), readOnlyHint: true }
    const tools = [tool('read_file'), tool('run_command'), hinted, tool('linear_create'), tool('exit_plan')]
    const mcp = new Set(['linear_list', 'linear_create'])
    expect(allowedTools(tools, { plan: true, mcp }).map((t) => t.name)).toEqual(['read_file', 'linear_list', 'linear_create', 'exit_plan'])
    expect(tools.filter(runsInPlan).map((t) => t.name)).toEqual(['read_file', 'linear_list', 'exit_plan'])
    expect(allowedTools(tools, {}).map((t) => t.name)).toEqual(['read_file', 'run_command', 'linear_list', 'linear_create'])
  })
})

describe('/plan', () => {
  it('on its own starts a chat in plan mode without sending anything, and turns it on in an existing chat', async () => {
    const id = await chatService.send(null, '/plan', 'm')
    expect(chatService.get(id)).toMatchObject({ plan: true, messages: [] })
    chatService.setPlan(id, false)
    expect(await chatService.send(id, '/plan')).toBe(id)
    expect(chatService.get(id)?.plan).toBe(true)
  })

  it('with a task, plans it; approving the plan turns plan mode off and the same reply gets every tool', async () => {
    vi.spyOn(pluginHost, 'beforeTextGeneration').mockImplementation(async (text: string) => ({ cancel: false, input_text: text, model: '' }) as never)
    vi.spyOn(pluginHost, 'afterTextGeneration').mockImplementation(async (_i, response) => ({ response_text: response }) as never)
    const cards: ApprovalRequest[] = []
    const stop = onCard((request) => {
      cards.push(request)
      approvals.answer(request.id, 'once')
    })
    const id = await chatService.send(null, '/plan fix the login bug', 'm')
    await vi.waitFor(() => expect(chatService.get(id)?.messages.at(-1)).toMatchObject({ role: 'assistant', status: 'done' }))
    stop()
    expect(chatService.get(id)?.messages[0].content).toBe('fix the login bug')
    expect(cards[0]).toMatchObject({ kind: 'plan', detail: '1. Read the code\n2. Fix the bug' })
    expect(seen.before).toContain('exit_plan')
    expect(seen.before).not.toContain('run_command')
    expect(seen.result).toMatch(/approved/)
    expect(seen.after).toContain('run_command')
    expect(seen.after).not.toContain('exit_plan')
    expect(chatService.get(id)?.plan).toBeUndefined()
    // The reply started in plan mode, so the label under it says "Plan mode", with how long it took.
    const reply = chatService.get(id)!.messages.at(-1)!
    expect(reply.plan).toBe(true)
    expect(reply.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('keeps planning, with what the user typed, when they ask for changes', async () => {
    const stop = onCard((request) => approvals.reply(request.id, 'also cover the signup page'))
    const id = await chatService.send(null, '/plan fix the login bug', 'm')
    await vi.waitFor(() => expect(chatService.get(id)?.messages.at(-1)).toMatchObject({ role: 'assistant', status: 'done' }))
    stop()
    expect(seen.result).toBe('The user wants changes before starting: also cover the signup page')
    expect(seen.after).not.toContain('run_command')
    expect(chatService.get(id)?.plan).toBe(true)
  })
})

describe('the plan card on Telegram and Discord', () => {
  it('offers the desktop card\'s Approve and Dismiss, and takes a typed reply as Keep planning with those changes', async () => {
    const { approvalButtons, approvalText } = await import('../src/main/channels/types')
    const request: ApprovalRequest = { id: 'p1', kind: 'plan', title: 'Start on this plan?', command: '', detail: '1. Fix it', alwaysLabel: '' }
    expect(approvalButtons(request).map((b) => [b.label, b.answer])).toEqual([['Approve and start', 'once'], ['Dismiss', 'deny']])
    expect(approvalText(request)).toContain('1. Fix it')
  })
})
