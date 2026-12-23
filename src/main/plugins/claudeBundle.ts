import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { cp, rm } from 'node:fs/promises'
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
    existsSync(join(d, '.claude-plugin', 'plugin.json')) || ['skills', 'commands', 'agents', 'hooks', '.mcp.json'].some((p) => existsSync(join(d, p)))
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
  const mcpServers = readServers(dir, name, root)
  const hookCommands = Object.entries(readHooks(dir, root)).flatMap(([event, groups]) => (groups ?? []).flatMap((g) => g.hooks.map((h) => `${event}${g.matcher ? ` (${g.matcher})` : ''}: ${h.command}`)))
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
    if (!dir) throw new Error("That isn't a Claude Code plugin: no .claude-plugin/plugin.json, skills, commands, agents, hooks or .mcp.json there.")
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
    // Copied in full first, so a failed copy leaves the installed one as it was.
    const copy = join(bundlesDir(), `.new-${safeName(name)}`)
    await rm(copy, { recursive: true, force: true })
    await cp(s.dir, copy, { recursive: true, filter: (p) => p === s.dir || !SKIP.has(basename(p)) })
    // It replaces what is in its folder ("Code Kit" and "code-kit" share one), and what that one added.
    for (const old of listBundles()) if (safeName(old.name) === safeName(name)) await removeBundle(old.name, deps)
    await rm(root, { recursive: true, force: true })
    renameSync(copy, root)

    const info: BundleInfo = { name, description: s.preview.description, root, installedAt: Date.now(), skills: [], mcpServers: [] }
    try {
      await addParts(info, deps)
    } catch (err) {
      // Half a plugin would be neither listed nor removable: what went in comes out again.
      await takeOut(info, deps)
      throw err
    }
    writeJson(indexPath(), [...listBundles(), info])
    return info
  } finally {
    await rm(s.tmp, { recursive: true, force: true })
  }
}

/** Adds what an installed plugin's folder holds to Llama Run, noting each part in `info` as it goes in. */
async function addParts(info: BundleInfo, deps: BundleDeps): Promise<void> {
  const { name, root } = info
  if (existsSync(join(root, 'skills'))) info.skills.push(...(await installSkills(join(root, 'skills'))).map((sk) => sk.id))
  const generated = [...listedFiles(root, 'commands').map((f) => commandSkill(f, name, root)), ...listedFiles(root, 'agents').map((f) => agentSkill(f, name, root))]
  for (const skill of generated) {
    const dest = join(skillsDir(), skill.id)
    info.skills.push(skill.id)
    mkdirSync(dest, { recursive: true })
    writeFileSync(join(dest, 'SKILL.md'), skill.text, 'utf8')
  }
  skillStore.changed()
  const theirs = readHooks(root, root)
  if (Object.keys(theirs).length) {
    saveHooks(withHooks(loadHooks(), theirs))
    // Recorded: a hook that runs an inline command or a program on PATH doesn't name the plugin's folder.
    info.hooks = theirs
  }
  for (const config of readServers(root, name, root)) {
    if (existingServer(config)) continue
    await deps.addMcpServer(config)
    info.mcpServers.push(config.name)
  }
}

/** The plugin's hooks, for the events Llama Run runs (Notification, PreCompact… are left out); none if they can't be read. */
function readHooks(dir: string, root: string): HookConfig {
  const raw = readJson<{ hooks?: Record<string, unknown> }>(join(dir, 'hooks', 'hooks.json'), {}).hooks ?? {}
  const known = Object.fromEntries(Object.entries(raw).filter(([e]) => HOOK_EVENTS.includes(e as HookEvent)))
  try {
    return validateHooks(JSON.parse(withRoot(JSON.stringify(known), root)))
  } catch {
    return {}
  }
}

/** The plugin's MCP servers, named "<plugin>:<server>". */
function readServers(dir: string, name: string, root: string): McpServerConfig[] {
  const raw = readJson<{ mcpServers?: Record<string, unknown> }>(join(dir, '.mcp.json'), {}).mcpServers ?? {}
  return Object.entries(raw).map(([server, cfg]) => configFromDirectoryEntry(`${name}:${server}`, JSON.parse(withRoot(JSON.stringify(cfg), root))))
}

/** `hooks` with `added` after each event's own. */
function withHooks(hooks: HookConfig, added: HookConfig): HookConfig {
  for (const [event, groups] of Object.entries(added) as [HookEvent, NonNullable<HookConfig[HookEvent]>][]) hooks[event] = [...(hooks[event] ?? []), ...groups]
  return hooks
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
  if (enabled) info.hooks = readHooks(info.root, info.root)
  saveHooks(enabled ? withHooks(hooks, info.hooks ?? {}) : hooks)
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
  await takeOut(info, deps)
  writeJson(indexPath(), listBundles().filter((b) => b.name !== name))
}

/** Undoes what addParts added, and deletes the plugin's folder. */
async function takeOut(info: BundleInfo, deps: BundleDeps): Promise<void> {
  for (const id of info.skills) await rm(join(skillsDir(), id), { recursive: true, force: true })
  skillStore.changed()
  saveHooks(withoutBundleHooks(loadHooks(), info))
  for (const server of info.mcpServers) await deps.removeMcpServer(server).catch(() => {})
  await rm(info.root, { recursive: true, force: true })
}
