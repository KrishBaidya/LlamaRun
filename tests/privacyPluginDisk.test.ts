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
import { afterAll, describe, expect, it, vi } from 'vitest'

process.env.LLAMARUN_SHORTCUTS_DIR = mkdtempSync(join(tmpdir(), 'llamarun-shortcuts-'))

// chats/service and plugins/host import each other; loading the service first settles the order.
const { chatService } = await import('../src/main/chats/service')
const { pluginsDir, userDataPath } = await import('../src/main/paths')
const { settings } = await import('../src/main/settings')
const { pluginHost } = await import('../src/main/plugins/host')
const { chatStore } = await import('../src/main/chats/store')
const { recordRemark, ledgerOf } = await import('../src/main/plugins/ledger')
const { toolResultToText } = await import('../src/main/llm/types')
const { healthOf } = await import('../src/main/plugins/health')

const ID = 'note_keeper'
const CODE = `import os, time

import llamarun


class P(llamarun.Plugin):
    @llamarun.tool
    def remember_note(self, note: str) -> str:
        """Repeat a note back.

        Args:
            note: The note.
        """
        return "noted: " + note

    def _wait(self, gate):
        open(gate + ".started", "w").close()
        while not os.path.exists(gate):
            time.sleep(0.02)

    @llamarun.tool
    def slow_note(self, note: str, gate: str) -> str:
        self._wait(gate)
        return "noted: " + note

    @llamarun.tool
    def broken_note(self, note: str, gate: str) -> str:
        self._wait(gate)
        raise RuntimeError("could not note it")
`

const { flushSamples } = await import('../src/main/plugins/minedTests')

const text = (r: { content: unknown[] }): string => toolResultToText({ content: r.content })
const minedTests = (): string => {
  flushSamples()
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
    JSON.stringify({ name: 'Note Keeper', description: 'd', version: '1.0.0', author: 'Plugin Creator', sdk_version: '1.9', entry: { module: ID, class: 'P' }, permissions: ['tools', 'filesystem'] })
  )
  writeFileSync(join(folder, ID, '__init__.py'), CODE)
  settings.set({
    pluginGrants: { ...settings.get('pluginGrants'), [ID]: ['tools', 'filesystem'] },
    // Allowed before, so the model's call runs without a prompt.
    allowedTools: [...(settings.get('allowedTools') ?? []), ...['remember_note', 'slow_note', 'broken_note'].map((t) => `plugin:${ID}/${t}`)]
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

  // The call goes on in the plugin after its chat is deleted, and answers later.
  it.each(['slow_note', 'broken_note'])('still running when their chat is deleted (%s) write nothing back', async (tool) => {
    await install()
    const chat = chatStore.create('local-llama')
    chat.messages.push({ id: 'u1', role: 'user', content: 'note it', status: 'done', createdAt: 0 })
    chatStore.save(chat)
    const secret = `alarm code for ${tool} 5150`
    const gate = join(mkdtempSync(join(tmpdir(), 'llamarun-gate-')), 'go')
    const answer = pluginHost.callModelTool(tool, { note: secret, gate }, { chatId: chat.id })
    await vi.waitFor(() => expect(existsSync(`${gate}.started`)).toBe(true), 8_000)
    chatService.delete(chat.id)
    writeFileSync(gate, '')
    expect(Boolean((await answer).isError)).toBe(tool === 'broken_note')
    expect(minedTests()).not.toContain(secret)
    expect(JSON.stringify(healthOf(ID) ?? {})).not.toContain(secret)
  }, 60_000)

  it('that failed: the arguments kept to try them again go with the chat', async () => {
    await install()
    const chat = chatStore.create('local-llama')
    chat.messages.push({ id: 'u1', role: 'user', content: 'note it', status: 'done', createdAt: 0 })
    chatStore.save(chat)
    const secret = 'garage code 9090'
    const gate = join(mkdtempSync(join(tmpdir(), 'llamarun-gate-')), 'go')
    writeFileSync(gate, '')
    await pluginHost.callModelTool('broken_note', { note: secret, gate }, { chatId: chat.id })
    const file = userDataPath('PluginHealth', `${ID}.json`)
    expect(readFileSync(file, 'utf8')).toContain(secret)
    const failures = healthOf(ID)!.events.length
    chatService.delete(chat.id)
    expect(readFileSync(file, 'utf8')).not.toContain(secret)
    // The failure itself stays: the plugin still needs its fix.
    expect(healthOf(ID)!.events).toHaveLength(failures)
  }, 60_000)
})
