import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { userData } from './helpers'

const server = (name: string, ...args: string[]) => ({ name, mcpType: 'STDIO', data: { Command: process.execPath, Arguments: [resolve('tests/fixtures/mcpPagedServer.mjs'), name, ...args], EnvironmentVariables: {} } })
writeFileSync(join(userData, 'mcp.json'), JSON.stringify([server('alpha'), server('beta'), server('notes', 'prompts')]))
const { mcp } = await import('../src/main/mcp/manager')
afterAll(() => mcp.stop())

describe('MCP discovery', () => {
  it('reads every page, keeps prompt-only servers connected, and reaches tools that share a name', async () => {
    await mcp.start()
    expect(mcp.statuses().map((s) => s.state)).toEqual(['connected', 'connected', 'connected'])
    const names = mcp.tools().map((t) => t.name)
    expect(names).toEqual(['alpha_first', 'search', 'beta_first', 'beta_search'])
    expect(JSON.stringify((await mcp.callTool('search', {})).content)).toContain('alpha:search')
    expect(JSON.stringify((await mcp.callTool('beta_search', {})).content)).toContain('beta:search')
    expect(mcp.commands().filter((c) => c.name.startsWith('notes:')).map((c) => c.name)).toEqual(['notes:notes_one', 'notes:notes_two'])
  }, 30_000)
})
