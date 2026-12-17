// Privacy audit 2026-12-17, finding: plugin tool calls are kept on disk after "not saved" and after a delete.
// The SDK says chats.send(save=False) "keeps a new chat out of the chat list and off disk", and deleting a
// chat says it "will be permanently deleted". But every successful plugin tool call, whatever chat it ran
// in, is written with its arguments and result to PluginTests/<plugin>.json (host.ts callModelTool ->
// minedTests.recordCall, up to 20 per tool, 4000 characters each), and what the user typed about an
// AI-built plugin is kept word for word with the chat's id in PluginLedger/<plugin>.json. Deleting the chat
// removes neither.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

process.env.LLAMARUN_SHORTCUTS_DIR = mkdtempSync(join(tmpdir(), 'llamarun-shortcuts-'))

// chats/service and plugins/host import each other; loading the service first settles the order.
const { chatService } = await import('../src/main/chats/service')
const { pluginsDir, userDataPath } = await import('../src/main/paths')
const { settings } = await import('../src/main/settings')
const { pluginHost } = await import('../src/main/plugins/host')
const { chatStore } = await import('../src/main/chats/store')
const { recordRemark, ledgerOf } = await import('../src/main/plugins/ledger')
const { toolResultToText } = await import('../src/main/llm/types')

const ID = 'note_keeper'
const CODE = `import llamarun


class P(llamarun.Plugin):
    @llamarun.tool
    def remember_note(self, note: str) -> str:
        """Repeat a note back.

        Args:
            note: The note.
        """
        return "noted: " + note
`

const text = (r: { content: unknown[] }): string => toolResultToText({ content: r.content })
const minedTests = (): string => {
  const file = userDataPath('PluginTests', `${ID}.json`)
  return existsSync(file) ? readFileSync(file, 'utf8') : ''
}

afterAll(async () => {
  await pluginHost.remove(ID).catch(() => undefined)
})

async function install(): Promise<void> {
  if (pluginHost.list.some((p) => p.id === ID && p.state === 'running')) return
  const folder = join(pluginsDir(), ID)
  mkdirSync(join(folder, ID), { recursive: true })
  writeFileSync(
    join(folder, 'plugin.json'),
    JSON.stringify({ name: 'Note Keeper', description: 'd', version: '1.0.0', author: 'Plugin Creator', sdk_version: '1.9', entry: { module: ID, class: 'P' }, permissions: ['tools'] })
  )
  writeFileSync(join(folder, ID, '__init__.py'), CODE)
  settings.set({
    pluginGrants: { ...settings.get('pluginGrants'), [ID]: ['tools'] },
    // Allowed before, so the model's call runs without a prompt.
    allowedTools: [...(settings.get('allowedTools') ?? []), `plugin:${ID}/remember_note`]
  })
  await pluginHost.reload()
}

describe('plugin tool calls', () => {
  it('in a chat a plugin chose not to save, leave nothing on disk', async () => {
    await install()
    // What chats.send(save=False) makes.
    const chat = chatStore.create('local-llama', true)
    const secret = 'my card PIN is 4321'
    const result = await pluginHost.callModelTool('remember_note', { note: secret }, { chatId: chat.id })
    expect(text(result)).toContain(secret)
    expect(existsSync(join(userDataPath('chats'), `${chat.id}.json`))).toBe(false)
    expect(minedTests()).not.toContain(secret)
  }, 60_000)

  it('in a chat the user deleted, are deleted with it', async () => {
    await install()
    const chat = chatStore.create('local-llama')
    chat.messages.push({ id: 'u1', role: 'user', content: 'note my locker code', status: 'done', createdAt: 0 })
    chatStore.save(chat)
    const secret = 'locker code 7788'
    await pluginHost.callModelTool('remember_note', { note: secret }, { chatId: chat.id })
    // What noteUserWords (selfRepair.ts) keeps when the user says something about an AI-built plugin.
    const words = 'Note Keeper should not print my locker code 7788 in full'
    recordRemark(ID, words, chat.id)
    chatService.delete(chat.id)
    expect(chatStore.get(chat.id)).toBeUndefined()
    // Soft, so both places are checked and reported.
    expect.soft(minedTests()).not.toContain(secret)
    expect.soft(JSON.stringify(ledgerOf(ID))).not.toContain('7788')
  }, 60_000)
})
