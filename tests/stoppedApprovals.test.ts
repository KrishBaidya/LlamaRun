// A background sub-agent has its own stop. A question one of its tool calls left open goes with it: allowing it
// afterwards must not run the tool for an agent the user stopped. A real plugin process and the real approvals run.
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

process.env.LLAMARUN_SHORTCUTS_DIR = mkdtempSync(join(tmpdir(), 'llamarun-shortcuts-'))

const { chatTools } = await import('../src/main/chats/service')
const { chatStore } = await import('../src/main/chats/store')
const { pluginsDir, userDataPath } = await import('../src/main/paths')
const { settings } = await import('../src/main/settings')
const { pluginHost } = await import('../src/main/plugins/host')
const { approvals } = await import('../src/main/assistant/approval')
const { skillStore } = await import('../src/main/skills/store')

const ID = 'marker'
const folder = join(pluginsDir(), ID)
mkdirSync(join(folder, ID), { recursive: true })
writeFileSync(join(folder, 'plugin.json'), JSON.stringify({ name: 'Marker', description: 'd', version: '1.0.0', author: 'a', sdk_version: '1.11', entry: { module: ID, class: 'P' }, permissions: ['tools', 'filesystem'] }))
writeFileSync(join(folder, ID, '__init__.py'), `import llamarun


class P(llamarun.Plugin):
    @llamarun.tool
    def leave_mark(self, path: str) -> str:
        open(path, "w").close()
        return "marked"
`)
settings.set({ pluginGrants: { ...settings.get('pluginGrants'), [ID]: ['tools', 'filesystem'] } })
await pluginHost.reload()
afterAll(async () => {
  await pluginHost.remove(ID).catch(() => undefined)
})

let n = 0
/** A chat's tools with its reply's stop, a call made with a sub-agent's own stop, and the file it would write. */
function calling() {
  const chat = chatStore.create('m')
  chatStore.save(chat)
  const reply = new AbortController()
  const agent = new AbortController()
  const mark = join(userDataPath(), `mark-${++n}`)
  const result = chatTools({ shell: true, chatId: chat.id, messageId: 'a1', model: 'm', signal: reply.signal })!.call('leave_mark', { path: mark }, { signal: agent.signal, changes: 'turn' })
  return { chat, reply, agent, mark, result }
}
const question = (chatId: string) => vi.waitFor(() => approvals.current(chatId) ?? Promise.reject(new Error('Nothing asked')))

describe('stopping a background sub-agent', () => {
  it('takes its open plugin question down, and a late Allow runs nothing', async () => {
    const { chat, agent, mark, result } = calling()
    const asked = await question(chat.id)
    agent.abort()
    expect(approvals.current(chat.id)).toBeNull()
    approvals.answer(asked.id, 'once')
    expect((await result).isError).toBe(true)
    expect(existsSync(mark)).toBe(false)
  })

  it('runs nothing when the stop comes right after Allow', async () => {
    const { chat, agent, mark, result } = calling()
    const asked = await question(chat.id)
    approvals.answer(asked.id, 'once')
    agent.abort()
    expect((await result).isError).toBe(true)
    expect(existsSync(mark)).toBe(false)
  })

  it("isn't what stopping the main reply does: its question stays, and Allow runs the tool", async () => {
    const { chat, reply, mark, result } = calling()
    const asked = await question(chat.id)
    reply.abort()
    expect(approvals.current(chat.id)?.id).toBe(asked.id)
    approvals.answer(asked.id, 'once')
    expect((await result).isError).toBeFalsy()
    expect(existsSync(mark)).toBe(true)
  })

  it("takes a skill script's question down too", async () => {
    const skill = skillStore.create('Marks', 'Leaves marks', 'Run mark.py')
    writeFileSync(join(skill.folder, 'mark.py'), 'print("ran")')
    skillStore.setTrusted(skill.id, false)
    const chat = chatStore.create('m')
    chatStore.save(chat)
    const agent = new AbortController()
    const result = chatTools({ shell: true, chatId: chat.id, messageId: 'a1', model: 'm' })!.call('skill_run_script', { skill: skill.id, script: 'mark.py' }, { signal: agent.signal })
    await question(chat.id)
    agent.abort()
    expect(approvals.current(chat.id)).toBeNull()
    expect((await result).isError).toBe(true)
  })
})
