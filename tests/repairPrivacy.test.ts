import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage, PluginInfo } from '../src/shared/types'

/**
 * What a repair sends where: words from a chat kept on this computer reach a cloud model only as the
 * request a local model wrote from them, and "Keep this plugin on this computer" keeps its repairs,
 * changes and rebuilds on a local model.
 */

const host = vi.hoisted(() => ({ plugins: [] as Partial<PluginInfo>[], services: {} as Record<string, (k: Record<string, unknown>) => unknown> }))
vi.mock('../src/main/plugins/host', () => ({
  pluginHost: {
    get list() {
      return host.plugins
    },
    manifestOf: () => null,
    offersService: (module: string, method: string) => `${module}.${method}` in host.services,
    callPluginService: vi.fn(async (module: string, method: string, kwargs: Record<string, unknown>) => host.services[`${module}.${method}`](kwargs)),
    log: vi.fn()
  }
}))
vi.mock('../src/main/plugins/install', () => ({ installRequirements: vi.fn(async () => undefined) }))

const repair = await import('../src/main/plugins/selfRepair')
const ledger = await import('../src/main/plugins/ledger')
const { chatStore } = await import('../src/main/chats/store')
const { settings } = await import('../src/main/settings')
const { pluginsDir } = await import('../src/main/paths')

const CODE = `import llamarun


class P(llamarun.Plugin):
    @llamarun.tool
    def lookup(self, name: str) -> dict:
        """Look a name up.

        Args:
            name: The name.
        """
        return {"name": name}
`

function install(id: string): void {
  const folder = join(pluginsDir(), id)
  mkdirSync(join(folder, id), { recursive: true })
  writeFileSync(join(folder, 'plugin.json'), JSON.stringify({ name: 'Names', description: 'd', version: '1.0.0', author: 'Plugin Creator', sdk_version: '1.8', entry: { module: id, class: 'P' }, permissions: ['tools'] }))
  writeFileSync(join(folder, id, '__init__.py'), CODE)
  host.plugins.push({ id, name: 'Names', author: 'Plugin Creator', folder, module: id, version: '1.0.0', linked: false, permissions: ['tools'], granted: ['tools'], state: 'running', sdkVersion: '1.8' })
}

/** A chat only a local model answered. */
function localChat(): string {
  const chat = chatStore.create('local-llama')
  chat.messages.push({ id: 'a', role: 'assistant', content: 'ok', model: 'local-llama', status: 'done', createdAt: 0 } as ChatMessage)
  chatStore.save(chat, false)
  return chat.id
}

const PRIVATE = 'my friend Priya Sharma at 14 Elm Street wants her name in capitals'
const calls: { prompt: string; model: string; system: string }[] = []

function models(): void {
  calls.length = 0
  repair.setCloudModels((m) => m.startsWith('cloud'))
  settings.set({ selectedModel: 'cloud-x' })
  repair.setRepairModel(async (prompt, model, system) => {
    calls.push({ prompt, model, system })
    if (system === repair.DISTILL_SYSTEM) return 'Return names in capitals.'
    if (system === repair.DISTILL_LIST_SYSTEM) return '- Return names in capitals.'
    return JSON.stringify({ what: 'x', edits: [] })
  })
}

afterEach(() => {
  repair.setCloudModels(null)
  repair.setRepairModel(null)
  host.services = {}
})

describe('words from a chat kept on this computer', () => {
  it('reach a cloud model only as the request the chat’s local model wrote from them', async () => {
    install('privacy_distill')
    models()
    await repair.improveFromWords('privacy_distill', PRIVATE, [localChat()])
    expect(calls[0]).toMatchObject({ model: 'local-llama', system: repair.DISTILL_SYSTEM, prompt: PRIVATE })
    expect(calls[1].model).toBe('cloud-x')
    expect(calls[1].prompt).toContain('Return names in capitals.')
    expect(calls[1].prompt).not.toMatch(/Priya|Elm/)
  })

  it('stay here when no local model answered the chat', async () => {
    install('privacy_nolocal')
    models()
    expect(await repair.improveFromWords('privacy_nolocal', PRIVATE, [undefined])).toMatchObject({ status: 'skipped' })
    expect(calls).toEqual([])
  })
})

describe('Keep this plugin on this computer', () => {
  it('runs its changes on a local model, never the selected cloud one', async () => {
    install('privacy_kept')
    repair.setRepairLocal('privacy_kept', true)
    expect(repair.repairState(host.plugins.find((p) => p.id === 'privacy_kept') as PluginInfo).local).toBe(true)
    models()
    await repair.improveFromWords('privacy_kept', PRIVATE, [localChat()])
    expect(calls.map((c) => c.model)).toEqual(['local-llama'])
    expect(calls[0].system).not.toBe(repair.DISTILL_SYSTEM)
  })

  it('waits when there is no local model', async () => {
    install('privacy_kept_none')
    repair.setRepairLocal('privacy_kept_none', true)
    models()
    expect(await repair.improveFromWords('privacy_kept_none', 'make names capitals', [undefined])).toEqual({
      status: 'skipped',
      detail: 'it is kept on this computer, and no local model is installed'
    })
    expect(calls).toEqual([])
  })
})

describe('a rebuild on a cloud model', () => {
  it('names the cloud model and sends the requests a local model wrote, not the typed words', async () => {
    install('privacy_rebuild')
    models()
    const chat = localChat()
    ledger.recordPrompt('privacy_rebuild', PRIVATE)
    ledger.recordAsk('privacy_rebuild', 'also do it for Priya’s husband Ravi', chat)
    let request: Record<string, unknown> | undefined
    host.services['plugin_creator.regenerate'] = (k) => {
      request = k.request as Record<string, unknown>
      return { files: {} }
    }
    await repair.regeneratePlugin('privacy_rebuild', '6 patches')
    expect(request).toMatchObject({ model: 'cloud-x', prompt: 'Return names in capitals.', asks: ['Return names in capitals.'], requirements: [] })
    expect(JSON.stringify(request)).not.toMatch(/Priya|Ravi|Elm/)
    expect(calls.every((c) => c.model === 'local-llama')).toBe(true)
  })
})
