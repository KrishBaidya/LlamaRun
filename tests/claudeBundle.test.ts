import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { McpServerConfig } from '../src/shared/types'
import { userData } from './helpers'

const home = mkdtempSync(join(tmpdir(), 'llamarun-bundle-home-'))
process.env.USERPROFILE = home
process.env.HOME = home
const { inspectBundle, installBundle, listBundles, removeBundle, setBundleEnabled } = await import('../src/main/plugins/claudeBundle')
const { loadHooks } = await import('../src/main/assistant/hooks')
const { skillStore, skillsDir } = await import('../src/main/skills/store')
const { settings } = await import('../src/main/settings')

/** A plugin folder with one of everything. */
const plugin = mkdtempSync(join(tmpdir(), 'llamarun-plugin-'))
const put = (rel: string, text: string): void => {
  mkdirSync(join(plugin, rel, '..'), { recursive: true })
  writeFileSync(join(plugin, rel), text)
}
put('.claude-plugin/plugin.json', JSON.stringify({ name: 'Code Kit', description: 'Review tools', version: '1.2.0' }))
put('skills/review-pr/SKILL.md', '---\nname: review-pr\ndescription: Review a pull request\n---\nRead the diff.\n')
put('commands/lint.md', '---\ndescription: Lint the project\nargument-hint: [path]\n---\nRun the linter on $ARGUMENTS.\n')
put('agents/reviewer.md', '---\nname: reviewer\ndescription: Reviews code\ntools: Read, Grep\n---\nBe strict.\n')
put('hooks/hooks.json', JSON.stringify({ hooks: { PostToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'node ${CLAUDE_PLUGIN_ROOT}/fmt.js' }] }], Notification: [] } }))
put('.mcp.json', JSON.stringify({ mcpServers: { db: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server.js'] } } }))

describe('Claude Code plugin bundles', () => {
  it('shows everything a plugin adds before installing, then installs and removes it', async () => {
    const { token, preview } = await inspectBundle(plugin)
    expect(preview).toMatchObject({ name: 'Code Kit', version: '1.2.0', skills: ['review-pr'], commands: ['lint'], agents: ['reviewer'] })
    const root = join(userData, 'bundles', 'code-kit').replace(/\\/g, '/')
    expect(preview.hooks).toEqual([`PostToolUse (Write): node ${root}/fmt.js`])
    expect(preview.mcpServers).toEqual([`Code Kit:db: node ${root}/server.js`])

    const added: McpServerConfig[] = []
    const removed: string[] = []
    const deps = { addMcpServer: async (s: McpServerConfig) => void added.push(s), removeMcpServer: async (n: string) => void removed.push(n) }
    const info = await installBundle(token, deps)
    expect(existsSync(join(userData, 'bundles', 'code-kit', 'commands', 'lint.md'))).toBe(true)

    skillStore.changed()
    const lint = skillStore.list().find((s) => s.name === 'lint')
    expect(lint?.modelInvocable).toBe(false)
    expect(readFileSync(join(skillsDir(), 'code-kit-cmd-lint', 'SKILL.md'), 'utf8')).toContain('Run the linter on $ARGUMENTS.')
    expect(skillStore.list().some((s) => s.name === 'review-pr')).toBe(true)
    const reviewer = skillStore.list().find((s) => s.name === 'reviewer')
    expect(reviewer).toMatchObject({ description: 'Reviews code', modelInvocable: true })
    expect(readFileSync(join(skillsDir(), 'code-kit-agent-reviewer', 'SKILL.md'), 'utf8')).toContain('Be strict.')
    expect(loadHooks().PostToolUse?.[0].hooks[0].command).toBe(`node ${root}/fmt.js`)
    expect(added[0].data.Arguments).toEqual([`${root}/server.js`])
    expect(listBundles().map((b) => b.name)).toEqual(['Code Kit'])

    await removeBundle('Code Kit', deps)
    expect(removed).toEqual([info.mcpServers[0]])
    expect(loadHooks().PostToolUse).toBeUndefined()
    expect(existsSync(join(skillsDir(), 'code-kit-agent-reviewer'))).toBe(false)
    expect(existsSync(join(skillsDir(), 'code-kit-cmd-lint'))).toBe(false)
    expect(listBundles()).toEqual([])
    // Copies a whole plugin folder twice: slow on a busy disk when every test file runs at once.
  }, 20_000)

  it('turns off with its skills, hooks and MCP servers, and back on', async () => {
    const { token } = await inspectBundle(plugin)
    const toggled: [string, boolean][] = []
    const deps = { addMcpServer: async () => {}, removeMcpServer: async () => {}, setMcpServerEnabled: async (n: string, on: boolean) => void toggled.push([n, on]) }
    const info = await installBundle(token, deps)
    const skillOn = (name: string): boolean | undefined => (skillStore.changed(), skillStore.list().find((s) => s.name === name)?.enabled)

    await setBundleEnabled('Code Kit', false, deps)
    expect(listBundles()[0].enabled).toBe(false)
    expect([skillOn('review-pr'), skillOn('lint'), skillOn('reviewer')]).toEqual([false, false, false])
    expect(loadHooks().PostToolUse).toBeUndefined()
    expect(toggled).toEqual([[info.mcpServers[0], false]])

    await setBundleEnabled('Code Kit', true, deps)
    expect(listBundles()[0].enabled).toBe(true)
    expect([skillOn('review-pr'), skillOn('lint'), skillOn('reviewer')]).toEqual([true, true, true])
    expect(loadHooks().PostToolUse).toHaveLength(1)
    expect(toggled.at(-1)).toEqual([info.mcpServers[0], true])
    await removeBundle('Code Kit', deps)
  }, 20_000)

  // A hook that runs a program on PATH doesn't name the plugin's folder: it stayed on when the plugin was turned off, and doubled when turned back on.
  it('turns off every hook it added, those that don’t name its folder too, without doubling them', async () => {
    const original = readFileSync(join(plugin, 'hooks', 'hooks.json'), 'utf8')
    put('hooks/hooks.json', JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'prettier --check .' }] }] } }))
    try {
      const { token } = await inspectBundle(plugin)
      const deps = { addMcpServer: async () => {}, removeMcpServer: async () => {}, setMcpServerEnabled: async () => {} }
      await installBundle(token, deps)
      expect(loadHooks().PreToolUse).toHaveLength(1)
      await setBundleEnabled('Code Kit', false, deps)
      expect(loadHooks().PreToolUse).toBeUndefined()
      await setBundleEnabled('Code Kit', true, deps)
      await setBundleEnabled('Code Kit', true, deps)
      expect(loadHooks().PreToolUse).toHaveLength(1)
      await removeBundle('Code Kit', deps)
      expect(loadHooks().PreToolUse).toBeUndefined()
    } finally {
      put('hooks/hooks.json', original)
    }
  }, 20_000)

  // Turning a plugin back on turned on every skill of it, ones the user had turned off themselves too.
  it('leaves what the user had turned off on its own off when the plugin comes back on', async () => {
    const { token } = await inspectBundle(plugin)
    const deps = { addMcpServer: async () => {}, removeMcpServer: async () => {}, setMcpServerEnabled: async () => {} }
    const info = await installBundle(token, deps)
    const lintId = info.skills.find((id) => id.includes('lint'))!
    settings.set({ skillsDisabled: { ...settings.get('skillsDisabled'), [lintId]: true } })
    await setBundleEnabled('Code Kit', false, deps)
    await setBundleEnabled('Code Kit', true, deps)
    expect(settings.get('skillsDisabled')[lintId]).toBe(true)
    expect(info.skills.filter((id) => id !== lintId).every((id) => !settings.get('skillsDisabled')[id])).toBe(true)
    expect(listBundles()[0].offBefore).toBeUndefined()
    await removeBundle('Code Kit', deps)
  }, 20_000)

  it('refuses a folder that is not a plugin', async () => {
    await expect(inspectBundle(mkdtempSync(join(tmpdir(), 'llamarun-empty-')))).rejects.toThrow("isn't a Claude Code plugin")
  })
})
