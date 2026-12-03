import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { userData } from './helpers'

writeFileSync(
  join(userData, 'mcp.json'),
  JSON.stringify([{ name: 'weather', mcpType: 'STDIO', data: { Command: process.execPath, Arguments: [resolve('tests/fixtures/mcpAppServer.mjs')], EnvironmentVariables: {} } }])
)
const { mcp } = await import('../src/main/mcp/manager')
afterAll(() => mcp.stop())

describe('turning an MCP server off and on', () => {
  it('stops it and hides its tools, keeps it in mcp.json, and connects it again when turned back on', async () => {
    await mcp.start()
    expect(mcp.tools().length).toBeGreaterThan(0)

    await mcp.setEnabled('weather', false)
    expect(mcp.statuses()[0]).toMatchObject({ name: 'weather', state: 'disabled' })
    expect(mcp.tools()).toEqual([])
    expect(JSON.parse(readFileSync(join(userData, 'mcp.json'), 'utf8'))[0]).toMatchObject({ name: 'weather', disabled: true })

    // A restart leaves it off.
    await mcp.start()
    expect(mcp.statuses()[0].state).toBe('disabled')

    await mcp.setEnabled('weather', true)
    expect(mcp.statuses()[0]).toMatchObject({ state: 'connected' })
    expect(mcp.tools().map((t) => t.name)).toContain('get_weather')
    expect(JSON.parse(readFileSync(join(userData, 'mcp.json'), 'utf8'))[0].disabled).toBeUndefined()
  }, 30_000)
})
