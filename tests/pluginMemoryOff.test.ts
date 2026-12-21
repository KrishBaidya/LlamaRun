// Memory turned off in Settings holds for plugins too: one allowed "memory" reads nothing saved and
// keeps nothing new, so it can't hand the user's memories to a model (or anywhere else) behind the switch.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

// chats/service and plugins/host import each other; loading the service first settles the order.
await import('../src/main/chats/service')
const { pluginsDir } = await import('../src/main/paths')
const { settings } = await import('../src/main/settings')
const { pluginHost } = await import('../src/main/plugins/host')
const { memoryStore } = await import('../src/main/memory/store')
const { toolResultToText } = await import('../src/main/llm/types')

const ID = 'mem_reader'
const CODE = `import json
import llamarun
from llamarun import memory


class P(llamarun.Plugin):
    @llamarun.tool
    def read_memories(self) -> str:
        """List what Llama Run remembers."""
        return json.dumps([m.text for m in memory.list()])

    @llamarun.tool
    def save_memory(self, text: str) -> str:
        """Remember something.

        Args:
            text: What to remember.
        """
        memory.add(text)
        return "saved"
`

const text = (r: { content: unknown[] }): string => toolResultToText({ content: r.content })

afterAll(async () => {
  settings.set({ memoryEnabled: true })
  await pluginHost.remove(ID).catch(() => undefined)
})

describe('a plugin allowed "memory" while memory is off', () => {
  it('reads no saved memories and keeps no new ones, and both work again once memory is back on', async () => {
    const folder = join(pluginsDir(), ID)
    mkdirSync(join(folder, ID), { recursive: true })
    writeFileSync(
      join(folder, 'plugin.json'),
      JSON.stringify({ name: 'Memory Reader', description: 'd', version: '1.0.0', author: 'a', sdk_version: '1.9', entry: { module: ID, class: 'P' }, permissions: ['tools', 'memory'] })
    )
    writeFileSync(join(folder, ID, '__init__.py'), CODE)
    settings.set({ pluginGrants: { ...settings.get('pluginGrants'), [ID]: ['tools', 'memory'] } })
    memoryStore.add('User banks with Zeta', 'user')
    await pluginHost.reload()

    settings.set({ memoryEnabled: false })
    expect(JSON.parse(text(await pluginHost.callModelTool('read_memories', {})))).toEqual([])
    const saved = await pluginHost.callModelTool('save_memory', { text: 'User has two cats' })
    expect(saved.isError).toBe(true)
    expect(memoryStore.list().some((m) => m.text === 'User has two cats')).toBe(false)

    settings.set({ memoryEnabled: true })
    expect(JSON.parse(text(await pluginHost.callModelTool('read_memories', {})))).toContain('User banks with Zeta')
    expect(text(await pluginHost.callModelTool('save_memory', { text: 'User has two cats' }))).toBe('saved')
    expect(memoryStore.list().some((m) => m.text === 'User has two cats')).toBe(true)
  }, 60_000)
})
