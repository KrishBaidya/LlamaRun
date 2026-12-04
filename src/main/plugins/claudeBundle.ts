import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, extname, join, resolve, sep } from 'node:path'
import type { BundleInfo, BundlePreview, HookConfig, HookEvent, McpServerConfig } from '@shared/types'
import { HOOK_EVENTS, loadHooks, saveHooks, validateHooks } from '../assistant/hooks'
import { readJson, writeJson } from '../jsonFile'
import { configFromDirectoryEntry, loadMcpConfig } from '../mcp/config'
import { userDataPath } from '../paths'
import { parseFrontMatter } from '../skills/frontMatter'
import { fetchSource, findSkillFolders, installSkills } from '../skills/install'
import { resolveSource } from '../skills/source'
import { settings } from '../settings'
import { skillsDir, skillStore } from '../skills/store'

/**
 * Claude Code plugins (the format OpenCode and DeepSeek's harness read too):
 * a folder or repository with .claude-plugin/plugin.json and any of skills/,
 * commands/, agents/, hooks/hooks.json and .mcp.json. Each part becomes its
 * Llama Run counterpart: skills as skills, commands as /command skills,
 * agents as skills, hooks merged into hooks.json and MCP servers added, with
 * ${CLAUDE_PLUGIN_ROOT} pointing at the plugin's copy in userData/bundles.
 * Hooks and MCP servers run code, so it's shown in full before installing.
 */

const SKIP = new Set(['.git', 'node_modules', '__pycache__', '.venv'])
const bundlesDir = (): string => userDataPath('bundles')
const indexPath = (): string => join(bundlesDir(), 'installed.json')

interface Staged {
  dir: string
  tmp: string
  preview: BundlePreview
}
/** Inspected bundles waiting for the user's yes, by token. */
const staged = new Map<string, Staged>()

const safeName = (name: string): string => name.toLowerCase().replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'plugin'

/** The plugin's root: where .claude-plugin/plugin.json is (the folder itself, or one level down). */
function findBundleRoot(base: string): string | null {
  const looks = (d: string): boolean =>
    existsSync(join(d, '.claude-plugin', 'plugin.json')) || ['commands', 'agents', 'hooks', '.mcp.json'].some((p) => existsSync(join(d, p)))
  if (looks(base)) return base
  for (const entry of readdirSync(base, { withFileTypes: true })) if (entry.isDirectory() && looks(join(base, entry.name))) return join(base, entry.name)
  return null
}

const mdFiles = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((f) => extname(f).toLowerCase() === '.md') : [])

/** Replaces ${CLAUDE_PLUGIN_ROOT} (Claude Code's variable for the plugin folder) with where the plugin will live. */
const withRoot = (text: string, root: string): string => text.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, root.replace(/\\/g, '/'))

/**
 * The plugin's command or agent files: the ones its plugin.json lists, when it
 * lists them (other files in the folder are shared parts, like _conventions.md),
 * else every .md in the folder.
 */
function listedFiles(dir: string, kind: 'commands' | 'agents'): string[] {
  const manifest = readJson<Record<string, unknown>>(join(dir, '.claude-plugin', 'plugin.json'), {})
  const listed = manifest[kind]
  if (Array.isArray(listed) && listed.every((x) => typeof x === 'string')) {
    const files = (listed as string[])
      .map((rel) => resolve(dir, rel))
      .filter((f) => f.startsWith(resolve(dir) + sep) && extname(f).toLowerCase() === '.md' && existsSync(f))
    if (files.length) return files
  }
  return mdFiles(join(dir, kind)).map((f) => join(dir, kind, f))
}

/** An MCP server the user already has (same address or same command): installing it again would only duplicate its tools. */
function existingServer(config: McpServerConfig): McpServerConfig | undefined {
  const norm = (u: string | null | undefined): string => (u ?? '').trim().replace(/\/+$/, '').toLowerCase()
  return loadMcpConfig().find((s) =>
    config.data.URL
      ? Boolean(s.data.URL) && norm(s.data.URL) === norm(config.data.URL)
      : Boolean(s.data.Command) && s.data.Command === config.data.Command && JSON.stringify(s.data.Arguments ?? []) === JSON.stringify(config.data.Arguments ?? [])
  )
}

/** What a plugin folder holds, as the install card shows it. `root` is where it will be installed. */
function describeBundle(dir: string, root: string): BundlePreview {
  const manifest = readJson<{ name?: string; description?: string; version?: string }>(join(dir, '.claude-plugin', 'plugin.json'), {})
  const name = manifest.name?.trim() || basename(dir)
  const skills = existsSync(join(dir, 'skills')) ? findSkillFolders(join(dir, 'skills')).map((f) => basename(f)) : []
  const commands = listedFiles(dir, 'commands').map((f) => basename(f, '.md'))
  const agents = listedFiles(dir, 'agents').map((f) => basename(f, '.md'))
  let hooks: HookConfig = {}
  const hooksFile = join(dir, 'hooks', 'hooks.json')
  if (existsSync(hooksFile)) {
    try {
      hooks = validateHooks(JSON.parse(withRoot(readFileSync(hooksFile, 'utf8'), root)))
    } catch {
      // Events Llama Run doesn't run (Notification, PreCompact…) are left out rather than refusing the plugin.
      const raw = (readJson<{ hooks?: Record<string, unknown> }>(hooksFile, {}).hooks ?? {}) as Record<string, unknown>
      const known = Object.fromEntries(Object.entries(raw).filter(([e]) => HOOK_EVENTS.includes(e as HookEvent)))
      try {
        hooks = validateHooks(JSON.parse(withRoot(JSON.stringify(known), root)))
      } catch {
        hooks = {}
      }
    }
  }
  const mcpRaw = readJson<{ mcpServers?: Record<string, unknown> }>(join(dir, '.mcp.json'), {}).mcpServers ?? {}
  const mcpServers: McpServerConfig[] = Object.entries(mcpRaw).map(([server, cfg]) =>
    configFromDirectoryEntry(`${name}:${server}`, JSON.parse(withRoot(JSON.stringify(cfg), root)))
  )
  const hookCommands = Object.entries(hooks).flatMap(([event, groups]) => (groups ?? []).flatMap((g) => g.hooks.map((h) => `${event}${g.matcher ? ` (${g.matcher})` : ''}: ${h.command}`)))
  return {
    name,
    description: manifest.description ?? '',
    ...(manifest.version ? { version: manifest.version } : {}),
    skills,
    commands,
    agents,
    hooks: hookCommands,
    mcpServers: mcpServers.map((s) => {
      const have = existingServer(s)
      return `${s.name}: ${s.data.Command ? [s.data.Command, ...(s.data.Arguments ?? [])].join(' ') : (s.data.URL ?? '')}${have ? ` (already added as ${have.name}, skipped)` : ''}`
    })
  }
}

/** Downloads or reads the plugin and says what it would add; nothing is installed yet. */
export async function inspectBundle(input: string): Promise<{ token: string; preview: BundlePreview }> {
  const source = resolveSource(input, {
    isDir: (p) => existsSync(p) && statSync(p).isDirectory(),
    isFile: (p) => existsSync(p) && statSync(p).isFile()
  })
  const tmp = mkdtempSync(join(tmpdir(), 'llamarun-bundle-'))
  try {
    const base = resolve(await fetchSource(source, tmp))
    const dir = existsSync(base) ? findBundleRoot(base) : null
    if (!dir) throw new Error("That isn't a Claude Code plugin: no .claude-plugin/plugin.json, commands, agents, hooks or .mcp.json there.")
    const firstName = readJson<{ name?: string }>(join(dir, '.claude-plugin', 'plugin.json'), {}).name?.trim() || basename(dir)
    const preview = describeBundle(dir, join(bundlesDir(), safeName(firstName)))
    if (![preview.skills, preview.commands, preview.agents, preview.hooks, preview.mcpServers].some((l) => l.length)) throw new Error('The plugin has nothing Llama Run can use.')
    const token = randomUUID()
    staged.set(token, { dir, tmp, preview })
    return { token, preview }
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true })
    throw err
  }
}

export function cancelBundle(token: string): void {
  const s = staged.get(token)
  if (s) rmSync(s.tmp, { recursive: true, force: true })
  staged.delete(token)
}

/** A command file as a skill run only by its /command (Claude Code's $ARGUMENTS work the same). */
function commandSkill(file: string, plugin: string, root: string): { id: string; text: string } {
  const { data, body } = parseFrontMatter(withRoot(readFileSync(file, 'utf8'), root))
  const name = basename(file, '.md')
  const description = (data.description || `/${name} from the ${plugin} plugin`).replace(/\s+/g, ' ').trim()
  const lines = ['---', `name: ${name}`, `description: ${JSON.stringify(description)}`, 'disable-model-invocation: true', ...(data['argument-hint'] ? [`argument-hint: ${JSON.stringify(data['argument-hint'])}`] : []), '---', '', body.trim(), '']
  return { id: `${safeName(plugin)}-cmd-${safeName(name)}`, text: lines.join('\n') }
}

/**
 * An agent file as a skill: Llama Run has no named agents, so the agent's
 * instructions become a skill the model can load, and hand to a sub-agent
 * (agent_run) as part of its task.
 */
function agentSkill(file: string, plugin: string, root: string): { id: string; text: string } {
  const { data, body } = parseFrontMatter(withRoot(readFileSync(file, 'utf8'), root))
  const name = (data.name || basename(file, '.md')).trim()
  const description = (data.description || `The ${name} agent from the ${plugin} plugin`).replace(/\s+/g, ' ').trim()
  const lines = ['---', `name: ${name}`, `description: ${JSON.stringify(description)}`, '---', '', body.trim(), '']
  return { id: `${safeName(plugin)}-agent-${safeName(name)}`, text: lines.join('\n') }
}

export interface BundleDeps {
  addMcpServer: (server: McpServerConfig) => Promise<void>
  removeMcpServer: (name: string) => Promise<void>
  setMcpServerEnabled?: (name: string, enabled: boolean) => Promise<void>
}

/** Installs a plugin the user saw with inspectBundle. */
export async function installBundle(token: string, deps: BundleDeps): Promise<BundleInfo> {
  const s = staged.get(token)
  if (!s) throw new Error('That plugin is no longer waiting to be installed. Inspect it again.')
  staged.delete(token)
  try {
    const name = s.preview.name
    const root = join(bundlesDir(), safeName(name))
    if (!resolve(root).startsWith(resolve(bundlesDir()) + sep)) throw new Error('Bad plugin name')
    // A reinstall replaces the old copy and what it added.
    if (listBundles().some((b) => b.name === name)) await removeBundle(name, deps)
    rmSync(root, { recursive: true, force: true })
    mkdirSync(bundlesDir(), { recursive: true })
    cpSync(s.dir, root, { recursive: true, filter: (p) => !SKIP.has(basename(p)) })

    const info: BundleInfo = { name, description: s.preview.description, root, installedAt: Date.now(), skills: [], mcpServers: [] }
    if (existsSync(join(root, 'skills'))) info.skills.push(...(await installSkills(join(root, 'skills'))).map((sk) => sk.id))
    mkdirSync(skillsDir(), { recursive: true })
    for (const file of listedFiles(root, 'commands')) {
      const skill = commandSkill(file, name, root)
      const dest = join(skillsDir(), skill.id)
      mkdirSync(dest, { recursive: true })
      writeFileSync(join(dest, 'SKILL.md'), skill.text, 'utf8')
      info.skills.push(skill.id)
    }
    for (const file of listedFiles(root, 'agents')) {
      const skill = agentSkill(file, name, root)
      const dest = join(skillsDir(), skill.id)
      mkdirSync(dest, { recursive: true })
      writeFileSync(join(dest, 'SKILL.md'), skill.text, 'utf8')
      info.skills.push(skill.id)
    }
    skillStore.changed()
    const hooksFile = join(root, 'hooks', 'hooks.json')
    if (existsSync(hooksFile)) {
      const theirs = describeHooks(hooksFile, root)
      const mine = loadHooks()
      for (const [event, groups] of Object.entries(theirs) as [HookEvent, NonNullable<HookConfig[HookEvent]>][]) mine[event] = [...(mine[event] ?? []), ...groups]
      saveHooks(mine)
      // Recorded: a hook that runs an inline command or a program on PATH doesn't name the plugin's folder.
      info.hooks = theirs
    }
    const mcpRaw = readJson<{ mcpServers?: Record<string, unknown> }>(join(root, '.mcp.json'), {}).mcpServers ?? {}
    for (const [server, cfg] of Object.entries(mcpRaw)) {
      const config = configFromDirectoryEntry(`${name}:${server}`, JSON.parse(withRoot(JSON.stringify(cfg), root)))
      if (existingServer(config)) continue
      await deps.addMcpServer(config)
      info.mcpServers.push(config.name)
    }
    writeJson(indexPath(), [...listBundles().filter((b) => b.name !== name), info])
    return info
  } finally {
    rmSync(s.tmp, { recursive: true, force: true })
  }
}

function describeHooks(file: string, root: string): HookConfig {
  const raw = (readJson<{ hooks?: Record<string, unknown> }>(file, {}).hooks ?? {}) as Record<string, unknown>
  const known = Object.fromEntries(Object.entries(raw).filter(([e]) => HOOK_EVENTS.includes(e as HookEvent)))
  return validateHooks(JSON.parse(withRoot(JSON.stringify(known), root)))
}

export function listBundles(): BundleInfo[] {
  return readJson<BundleInfo[]>(indexPath(), [])
}

/**
 * A plugin's hooks taken out of hooks.json: those it added (as recorded when it was installed or
 * turned on, one copy each), and any pointing into its folder (plugins installed before that was recorded).
 */
function withoutBundleHooks(hooks: HookConfig, info: BundleInfo): HookConfig {
  const root = info.root.replace(/\\/g, '/')
  for (const event of Object.keys(hooks) as HookEvent[]) {
    const added = (info.hooks?.[event] ?? []).map((g) => JSON.stringify(g))
    hooks[event] = (hooks[event] ?? []).filter((g) => {
      const at = added.indexOf(JSON.stringify(g))
      if (at >= 0) {
        added.splice(at, 1)
        return false
      }
      return !g.hooks.some((h) => h.command.includes(root) || h.command.includes(info.root))
    })
    if (!hooks[event]?.length) delete hooks[event]
  }
  return hooks
}

/** Turns a plugin off or on: its skills (commands and agents too), hooks and MCP servers with it. */
export async function setBundleEnabled(name: string, enabled: boolean, deps: BundleDeps): Promise<void> {
  const list = listBundles()
  const info = list.find((b) => b.name === name)
  if (!info) throw new Error(`No Claude Code plugin called ${name}`)
  const disabled = { ...settings.get('skillsDisabled') }
  // What the user had turned off on its own stays off when the plugin comes back on.
  if (!enabled && info.enabled !== false) {
    const offServers = new Set(loadMcpConfig().filter((s) => s.disabled).map((s) => s.name))
    info.offBefore = { skills: info.skills.filter((id) => disabled[id]), mcpServers: info.mcpServers.filter((n) => offServers.has(n)) }
  }
  const keepOff = enabled ? info.offBefore : undefined
  for (const id of info.skills) {
    if (enabled) {
      if (!keepOff?.skills.includes(id)) delete disabled[id]
    } else disabled[id] = true
  }
  settings.set({ skillsDisabled: disabled })
  skillStore.changed()
  const hooks = withoutBundleHooks(loadHooks(), info)
  const hooksFile = join(info.root, 'hooks', 'hooks.json')
  if (enabled && existsSync(hooksFile)) {
    const theirs = describeHooks(hooksFile, info.root)
    for (const [event, groups] of Object.entries(theirs) as [HookEvent, NonNullable<HookConfig[HookEvent]>][]) hooks[event] = [...(hooks[event] ?? []), ...groups]
    info.hooks = theirs
  }
  saveHooks(hooks)
  for (const server of info.mcpServers) {
    if (enabled && keepOff?.mcpServers.includes(server)) continue
    await deps.setMcpServerEnabled?.(server, enabled).catch(() => {})
  }
  info.enabled = enabled
  if (enabled) delete info.offBefore
  writeJson(indexPath(), list)
}

/** Removes a plugin and everything it added: its skills (commands and agents too), hooks (those pointing into its folder) and MCP servers. */
export async function removeBundle(name: string, deps: BundleDeps): Promise<void> {
  const info = listBundles().find((b) => b.name === name)
  if (!info) return
  for (const id of info.skills) rmSync(join(skillsDir(), id), { recursive: true, force: true })
  skillStore.changed()
  saveHooks(withoutBundleHooks(loadHooks(), info))
  for (const server of info.mcpServers) await deps.removeMcpServer(server).catch(() => {})
  rmSync(info.root, { recursive: true, force: true })
  writeJson(indexPath(), listBundles().filter((b) => b.name !== name))
}
