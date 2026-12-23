// Privacy audit 2026-12-17, finding: skills in a chat's frozen prompt.
// Settings > Skills says "Installed skills are offered to the model." A chat's system prompt is frozen at
// its first turn (prompt caching) and only a memory change starts it over (service.ts promptFor), so a
// skill turned off, the Skills switch turned off, or a skill deleted keeps going to the model every turn
// of a chat that was already open: its name and description, which the user wrote.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { userData } from './helpers'

// Never the real ~/.claude/skills: an empty folder of this file's own.
const claudeSkills = mkdtempSync(join(tmpdir(), 'llamarun-claude-skills-'))
process.env.LLAMARUN_CLAUDE_SKILLS_DIR = claudeSkills

const { systemFor } = await import('../src/main/chats/service')
const { skillStore } = await import('../src/main/skills/store')
const { settings } = await import('../src/main/settings')

afterEach(() => settings.set({ skillsEnabled: true, skillsDisabled: {} }))
afterAll(() => {
  rmSync(userData, { recursive: true, force: true })
  rmSync(claudeSkills, { recursive: true, force: true })
})

const prompt = (chatId: string): string => systemFor(undefined, true, false, false, chatId) ?? ''

describe("a chat's frozen prompt after a skills change", () => {
  it('drops every skill once Skills is turned off', () => {
    skillStore.create('tax-helper', 'Files the income tax return for PAN ABCDE1234F', 'Steps.')
    expect(prompt('chat-skills-off')).toContain('ABCDE1234F')
    settings.set({ skillsEnabled: false })
    // A chat started now leaves it out...
    expect(prompt('chat-skills-off-new')).not.toContain('ABCDE1234F')
    // ...but the open chat keeps sending it.
    expect(prompt('chat-skills-off')).not.toContain('ABCDE1234F')
  })

  it('drops a skill the user turned off', () => {
    const skill = skillStore.create('clinic-notes', 'Keeps notes on visits to Dr. Mehta about the knee surgery', 'Steps.')
    expect(prompt('chat-one-off')).toContain('knee surgery')
    skillStore.setEnabled([skill.id], false)
    expect(prompt('chat-one-off-new')).not.toContain('knee surgery')
    expect(prompt('chat-one-off')).not.toContain('knee surgery')
  })

  it('keeps its prompt (and the cache) when a skill is added', () => {
    const before = prompt('chat-added')
    skillStore.create('new-one', 'Something added mid-chat', 'Steps.')
    expect(prompt('chat-added')).toBe(before)
  })

  it('drops a skill the user deleted', () => {
    const skill = skillStore.create('bank-export', 'Exports statements from the HDFC account ending 4417', 'Steps.')
    expect(prompt('chat-deleted')).toContain('ending 4417')
    skillStore.remove(skill.id)
    expect(skillStore.list().some((s) => s.id === skill.id)).toBe(false)
    expect(prompt('chat-deleted-new')).not.toContain('ending 4417')
    expect(prompt('chat-deleted')).not.toContain('ending 4417')
  })
})
