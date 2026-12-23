// Privacy audit 2026-12-17, finding: the after-task review reads skills that are turned off.
// reviewTask (review.ts) lists skillStore.list(), every installed skill, turned off or not, and sends their
// names and descriptions to the side model. The review still runs with Skills off as long as memory is on
// (service.ts: reviewing = reviewAfterTasks && (skillsEnabled || memoryEnabled)). Settings > Skills says
// "Installed skills are offered to the model": off means not offered.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '../src/shared/types'

const root = mkdtempSync(join(tmpdir(), 'llamarun-review-privacy-'))
process.env.LLAMARUN_SKILLS_DIR = join(root, 'skills')
process.env.LLAMARUN_CLAUDE_SKILLS_DIR = join(root, 'claude-skills')

// What the reviewer (the side model) is sent.
const model = vi.hoisted(() => ({ calls: [] as { input: unknown; model?: string; system?: string }[] }))
vi.mock('../src/main/llm', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/llm')>()
  return {
    ...real,
    modelCatalog: async () => ({ groups: [], ollamaRunning: false }),
    generate: async (input: unknown, opts: { model?: string; system?: string }) => {
      model.calls.push({ input, model: opts.model, system: opts.system })
      return '{"skill": null, "memories": []}'
    }
  }
})

const { reviewTask } = await import('../src/main/chats/review')
const { skillStore } = await import('../src/main/skills/store')
const { settings } = await import('../src/main/settings')
const { chatStore } = await import('../src/main/chats/store')

afterEach(() => settings.set({ skillsEnabled: true, skillsDisabled: {}, memoryEnabled: true }))
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** A finished long task in a chat only a local model answered. */
function task(): { chat: ReturnType<typeof chatStore.create>; reply: ChatMessage } {
  const chat = chatStore.create('local-llama')
  const reply: ChatMessage = { id: `r${Math.random()}`, role: 'assistant', content: 'Made the report.', model: 'local-llama', status: 'done', createdAt: 1 }
  chat.messages.push({ id: `u${Math.random()}`, role: 'user', content: 'make the weekly report', status: 'done', createdAt: 0 }, reply)
  chatStore.save(chat)
  return { chat, reply }
}

const lastPrompt = (): string => JSON.stringify(model.calls.at(-1)?.input ?? '')

describe('the review after a long task', () => {
  it('sends no skill to the reviewer while Skills is off', async () => {
    skillStore.create('passport-renewal', 'Renews passport Z1234567 for the user', 'Steps.')
    settings.set({ skillsEnabled: false, memoryEnabled: true })
    const { chat, reply } = task()
    await reviewTask(chat, reply, 'local-llama')
    expect(model.calls.length).toBeGreaterThan(0)
    expect(lastPrompt()).not.toContain('Z1234567')
  })

  it('sends no skill the user turned off', async () => {
    const skill = skillStore.create('sugar-log', 'Tracks blood sugar readings after meals', 'Steps.')
    skillStore.setEnabled([skill.id], false)
    const { chat, reply } = task()
    await reviewTask(chat, reply, 'local-llama')
    expect(lastPrompt()).not.toContain('blood sugar')
  })
})
