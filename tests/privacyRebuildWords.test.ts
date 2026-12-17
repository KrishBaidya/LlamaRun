// Privacy audit 2026-12-17, finding: a plugin rebuild sends words from a chat kept on this computer to the
// cloud model as typed, when no local model is running at that moment.
// The live paths keep them here: asksForChange and improveFromWords send a local chat's words to a cloud model
// only as the request that chat's local model wrote from them ("Words from a chat kept on this computer reach
// a cloud model only as the request its local model wrote from them", selfRepair.ts). But once the local model
// has judged that remarks ask for a change, evaluateOnce keeps the remark as typed as a requirement
// (recordRequirement(id, r.text, 'words')), and asks keep the words typed in the chat that asked for a change
// (evolve.ts recordAsk). The automatic rebuild (repairPlugin -> regenerate, after more than 5 patches) sends
// prompt, asks and requirements as typed to the selected cloud model whenever localModel() finds no local
// model: none answered the asks' chats (requirements keep no chat id; a deleted chat has none) and Ollama
// isn't running or isn't installed right now (wordsForRebuild).
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage, PluginInfo } from '../src/shared/types'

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

// Ollama isn't running: the catalog lists no local model. Models whose id starts with "cloud" are cloud models.
const llm = vi.hoisted(() => ({ calls: [] as { model?: string; input: unknown }[] }))
vi.mock('../src/main/llm', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/llm')>()
  return {
    ...real,
    modelCatalog: async () => ({ groups: [], ollamaRunning: false }),
    isCloudModel: (model: string) => model.startsWith('cloud'),
    generate: async (input: unknown, opts: { model?: string }) => {
      llm.calls.push({ model: opts.model, input })
      throw new Error('no model is running')
    }
  }
})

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

/** The request the rebuild hands Plugin Creator for the selected (cloud) model. */
async function rebuild(id: string): Promise<Record<string, unknown> | undefined> {
  let request: Record<string, unknown> | undefined
  host.services['plugin_creator.regenerate'] = (k) => {
    request = k.request as Record<string, unknown>
    return { files: {} }
  }
  await repair.regeneratePlugin(id, '6 patches')
  return request
}

const PRIVATE = 'the names list should hide my sister Meera Iyer, she is in rehab'

afterEach(() => {
  host.services = {}
  llm.calls.length = 0
})

describe('a rebuild on a cloud model while no local model is running', () => {
  it('sends no requirement kept from the remarks of a chat only a local model answered', async () => {
    install('privacy_rebuild_words')
    settings.set({ selectedModel: 'cloud-x' })
    const chat = localChat()
    // The remark in the local chat, and what evaluateOnce keeps once that chat's local model said it asks for a change.
    ledger.recordRemark('privacy_rebuild_words', PRIVATE, chat)
    ledger.recordRequirement('privacy_rebuild_words', PRIVATE, 'words')
    const request = await rebuild('privacy_rebuild_words')
    expect(request?.model).toBe('cloud-x')
    expect(JSON.stringify(request)).not.toMatch(/Meera|rehab/)
  })

  it('sends no ask typed in a chat only a local model answered, once that chat is deleted', async () => {
    install('privacy_rebuild_ask')
    settings.set({ selectedModel: 'cloud-x' })
    const chat = localChat()
    // What evolve.ts keeps when the user asks for a change in that chat.
    ledger.recordAsk('privacy_rebuild_ask', PRIVATE, chat)
    chatStore.delete(chat)
    expect(chatStore.get(chat)).toBeUndefined()
    const request = await rebuild('privacy_rebuild_ask')
    expect(request?.model).toBe('cloud-x')
    expect(JSON.stringify(request)).not.toMatch(/Meera|rehab/)
  })

  it('still sends what a chat that went to the cloud asked, and rebuilds without the rest', async () => {
    install('privacy_rebuild_mixed')
    settings.set({ selectedModel: 'cloud-x' })
    const cloud = chatStore.create('cloud-x')
    cloud.messages.push({ id: 'c', role: 'assistant', content: 'ok', model: 'cloud-x', status: 'done', createdAt: 0 } as ChatMessage)
    chatStore.save(cloud, false)
    ledger.recordAsk('privacy_rebuild_mixed', 'sort the names alphabetically', cloud.id)
    ledger.recordAsk('privacy_rebuild_mixed', PRIVATE, localChat())
    const request = await rebuild('privacy_rebuild_mixed')
    expect(JSON.stringify(request)).toContain('sort the names alphabetically')
    expect(JSON.stringify(request)).not.toMatch(/Meera|rehab/)
  })
})
