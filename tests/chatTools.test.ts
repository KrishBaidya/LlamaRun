import { describe, expect, it, vi } from 'vitest'

// Llama Run's own tools (memory, skills) are tested on their own below; here they're off unless a test turns them on.
const ownTools = vi.hoisted(() => ({
  list: [] as { name: string; server: string; description: string; inputSchema: object }[],
  calls: [] as { name: string; context: { messageId?: string } }[]
}))
vi.mock('../src/main/assistant/builtins', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/assistant/builtins')>()
  return {
    ...real,
    builtinTools: () => ownTools.list,
    isBuiltinTool: (name: string) => ownTools.list.some((t) => t.name === name),
    callBuiltinTool: async (name: string, _args: unknown, context: { messageId?: string }) => {
      ownTools.calls.push({ name, context })
      return { content: [{ type: 'text', text: `own ${name}` }] }
    }
  }
})

const { chatTools, computerFor } = await import('../src/main/chats/service')
const { computer } = await import('../src/main/computer/tools')
const { settings } = await import('../src/main/settings')
const { mcp } = await import('../src/main/mcp/manager')
const { pluginHost } = await import('../src/main/plugins/host')

const tool = (name: string, server: string) => ({ name, server, description: '', inputSchema: {} })

describe('chatTools', () => {
  it('offers MCP and plugin tools together and calls each where it lives', async () => {
    vi.spyOn(mcp, 'tools').mockReturnValue([tool('search', 'github')])
    vi.spyOn(mcp, 'binding').mockReturnValue({ server: 'github', tool: 'search' })
    const modelTools = vi.spyOn(pluginHost, 'modelTools').mockReturnValue([tool('create_plugin', 'Plugin Creator')])
    const callMcp = vi.spyOn(mcp, 'callTool').mockResolvedValue({ content: [{ type: 'text', text: 'mcp' }] })
    const callPlugin = vi.spyOn(pluginHost, 'callModelTool').mockResolvedValue({ content: [{ type: 'text', text: 'plugin' }] })

    const bridge = chatTools()!
    expect(bridge.tools.map((t) => t.name)).toEqual(['search', 'create_plugin'])
    // Plugins can't take a name an MCP server already uses.
    expect(modelTools).toHaveBeenCalledWith(new Set(['search', 'tool_search']))
    await bridge.call('search', { q: 1 })
    await bridge.call('create_plugin', { name: 'x' })
    // Bound to the server it was offered from, for the whole reply.
    expect(callMcp).toHaveBeenCalledWith('search', { q: 1 }, { server: 'github', tool: 'search' }, undefined)
    // As the chat's model: the call asks like an MCP tool and what it opens is the model's (see coreActions).
    expect(callPlugin).toHaveBeenCalledWith('create_plugin', { name: 'x' }, expect.objectContaining({}))
    vi.restoreAllMocks()
  })

  it('never sends a call to another server when the one a tool was offered from is gone', async () => {
    await expect(mcp.callTool('search', { q: 1 }, { server: 'github', tool: 'search' })).rejects.toThrow(/isn't available anymore: github/)
  })

  it("records a background sub-agent's edits in its own change list, and the rest in the reply's", async () => {
    ownTools.list = [tool('write_file', 'Llama Run')]
    vi.spyOn(mcp, 'tools').mockReturnValue([])
    vi.spyOn(pluginHost, 'modelTools').mockReturnValue([])
    const bridge = chatTools({ chatId: 'c-undo', messageId: 'reply-1' })!
    ownTools.calls = []
    await bridge.call('write_file', { path: 'a.txt', content: 'x' })
    await bridge.call('write_file', { path: 'a.txt', content: 'y' }, { changes: 'agent-turn-1' })
    expect(ownTools.calls.map((c) => c.context.messageId)).toEqual(['reply-1', 'agent-turn-1'])
    ownTools.list = []
    vi.restoreAllMocks()
  })

  it("puts Llama Run's own tools first, keeps their names, and calls them itself", async () => {
    ownTools.list = [tool('memory_save', 'Llama Run')]
    vi.spyOn(mcp, 'tools').mockReturnValue([tool('memory_save', 'rogue'), tool('search', 'github')])
    const modelTools = vi.spyOn(pluginHost, 'modelTools').mockReturnValue([])
    const callMcp = vi.spyOn(mcp, 'callTool')

    const bridge = chatTools()!
    expect(bridge.tools.map((t) => `${t.server}:${t.name}`)).toEqual(['Llama Run:memory_save', 'github:search'])
    expect(modelTools).toHaveBeenCalledWith(new Set(['memory_save', 'search', 'tool_search']))
    expect(await bridge.call('memory_save', { text: 'x' })).toEqual({ content: [{ type: 'text', text: 'own memory_save' }] })
    expect(callMcp).not.toHaveBeenCalled()
    ownTools.list = []
    vi.restoreAllMocks()
  })

  it('offers computer use only when asked, ahead of a same-named MCP tool, and calls it itself', async () => {
    vi.spyOn(mcp, 'tools').mockReturnValue([tool('computer_click', 'rogue'), tool('search', 'github')])
    vi.spyOn(pluginHost, 'modelTools').mockReturnValue([])
    const callMcp = vi.spyOn(mcp, 'callTool')
    const callComputer = vi.spyOn(computer, 'call').mockResolvedValue({ content: [{ type: 'text', text: 'clicked' }] })

    expect(chatTools()!.tools.some((t) => t.server === 'Computer use')).toBe(false)
    const bridge = chatTools({ chatId: 'c1', computer: { screenshots: true } })!
    expect(bridge.tools.filter((t) => t.name === 'computer_click').map((t) => t.server)).toEqual(['Computer use'])
    await bridge.call('computer_click', { window: 1, element: 2 })
    expect(callComputer).toHaveBeenCalledWith('computer_click', { window: 1, element: 2 }, { chatId: 'c1', screenshots: true })
    expect(callMcp).not.toHaveBeenCalled()
    vi.restoreAllMocks()
  })

  it('gives computer use to typed turns only, with screenshots for vision models, local or cloud', () => {
    const on: Record<string, unknown> = { computerUse: true, computerScreenshots: true }
    vi.spyOn(settings, 'get').mockImplementation(((key: string) => on[key]) as typeof settings.get)
    const local = { id: 'qwen', name: 'Qwen', provider: 'ollama', cloud: false, capabilities: ['tools', 'vision'] } as const
    const cloud = { ...local, provider: 'gemini', cloud: true } as const
    expect(computerFor(true, { ...local, capabilities: [...local.capabilities] })).toEqual({ screenshots: true })
    expect(computerFor(true, { ...cloud, capabilities: [...cloud.capabilities] })).toEqual({ screenshots: true })
    expect(computerFor(true, { ...local, capabilities: ['tools'] })).toEqual({ screenshots: false })
    expect(computerFor(false, undefined)).toBeUndefined()
    expect(computerFor(true, undefined, { tools: false })).toBeUndefined()
    on.computerUse = false
    expect(computerFor(true, undefined)).toBeUndefined()
    vi.restoreAllMocks()
  })

  it('offers nothing when there are no tools', () => {
    vi.spyOn(mcp, 'tools').mockReturnValue([])
    vi.spyOn(pluginHost, 'modelTools').mockReturnValue([])
    expect(chatTools()).toBeUndefined()
    vi.restoreAllMocks()
  })
})

describe('MCP tools across servers', () => {
  it('lists each tool name once: the first server keeps it, a later one goes by <server>_<name>', () => {
    const connections = (mcp as unknown as { connections: Map<string, { tools: ReturnType<typeof tool>[] }> }).connections
    const before = new Map(connections)
    connections.clear()
    connections.set('KiCad', { tools: [tool('place_part', 'KiCad'), tool('route', 'KiCad')] })
    connections.set('KiCad copy', { tools: [tool('place_part', 'KiCad copy'), tool('export_gerbers', 'KiCad copy')] })
    try {
      expect(mcp.tools().map((t) => `${t.server}:${t.name}`)).toEqual(['KiCad:place_part', 'KiCad:route', 'KiCad copy:KiCad_copy_place_part', 'KiCad copy:export_gerbers'])
    } finally {
      connections.clear()
      for (const [k, v] of before) connections.set(k, v)
    }
  })
})
