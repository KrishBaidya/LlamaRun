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

  // Turned off while it was still listing its tools, it came back on by itself once the list arrived.
  it('stays off when turned off while it is still connecting', async () => {
    const slow = { name: 'weather', mcpType: 'STDIO', data: { Command: process.execPath, Arguments: [resolve('tests/fixtures/mcpAppServer.mjs')], EnvironmentVariables: { MCP_LIST_DELAY_MS: '1500' } } }
    writeFileSync(join(userData, 'mcp.json'), JSON.stringify([slow]))
    const starting = mcp.start()
    await new Promise((r) => setTimeout(r, 500))
    expect(mcp.statuses()[0].state).toBe('connecting')
    await mcp.setEnabled('weather', false)
    await starting
    await new Promise((r) => setTimeout(r, 1500))
    expect(mcp.statuses()[0]).toMatchObject({ state: 'disabled' })
    expect(mcp.tools()).toEqual([])
  }, 30_000)
})
