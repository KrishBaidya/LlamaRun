import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { PluginAppPermission, PluginPermission } from '@shared/types'
import { isPermission } from './permissions'

/** SDK version this app provides. Keep in sync with llamarun.__version__ and sdk/python/pyproject.toml. */
export const SDK_VERSION = '1.10'

export const APP_PERMISSION_IDS = ['always_on_top', 'shortcut', 'notifications', 'tray'] as const satisfies readonly PluginAppPermission[]

/** An Electron accelerator with at least one modifier, so an app can't take a plain key. */
export const ACCELERATOR =
  /^(?:(?:CommandOrControl|CmdOrCtrl|Command|Cmd|Control|Ctrl|Alt|Option|AltGr|Shift|Super|Meta)\+)+(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Space|Tab|Backspace|Delete|Insert|Enter|Return|Up|Down|Left|Right|Home|End|PageUp|PageDown|Esc|Escape|Plus|[-=[\];',./`\\])$/i

const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/
const versionRange = /^\s*(>=|>|<=|<|==|=|\^|~)?\s*\d+(\.\d+){0,2}\s*$/

const text = (field: string) =>
  z.string({ error: `"${field}" is required and must be a non-empty string` }).trim().min(1, `"${field}" must not be empty`)

const schema = z.object({
  name: text('name'),
  description: text('description'),
  version: text('version').regex(/^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/, '"version" must look like 1.2.0: letters, digits, dots, +, - and _ only').refine((v) => !v.includes('..'), '"version" must not contain ".."'),
  author: text('author'),
  sdk_version: text('sdk_version'),
  entry: z.object(
    {
      module: z.string().regex(identifier, '"entry.module" must be a valid Python identifier'),
      class: z.string().regex(identifier, '"entry.class" must be a valid Python identifier')
    },
    { error: '"entry" is required and must be an object with "module" and "class"' }
  ),
  actions: z.record(z.string(), z.string().regex(identifier, 'action methods must be Python identifiers')).optional(),
  permissions: z.array(z.string()).optional(),
  dependencies: z
    .record(z.string().regex(identifier, 'dependency names must be module names'), z.string().regex(versionRange, 'use a version like ">=1.0"'))
    .optional(),
  shared: z.object({ writers: z.array(z.string()).optional() }).optional(),
  /** What the plugin adds, shown before it installs (SDK 1.7): names per kind. */
  contributes: z
    .object({
      commands: z.array(z.string()).optional(),
      tools: z.array(z.string()).optional(),
      mcpServers: z.array(z.string()).optional(),
      skills: z.array(z.string()).optional(),
      surfaces: z.array(z.string()).optional()
    })
    .optional(),
  /**
   * Settings the plugin declares up front (SDK 1.8): typed and bounded. `autonomous` ones Llama Run may
   * move by itself, a `step` at a time toward `max`, when failures named in `raise_on` keep happening.
   */
  tunables: z
    .record(
      z.string().regex(identifier, 'tunable names must be identifiers'),
      z
        .object({
          type: z.enum(['integer', 'number', 'boolean']),
          default: z.union([z.number(), z.boolean()]),
          min: z.number().optional(),
          max: z.number().optional(),
          step: z.number().positive().optional(),
          label: z.string().min(1).max(80),
          description: z.string().max(300).optional(),
          autonomous: z.boolean().default(false),
          raise_on: z.array(z.string().regex(identifier)).max(10).optional()
        })
        .refine((t) => (t.type === 'boolean') === (typeof t.default === 'boolean'), 'a tunable\'s default must match its type')
        .refine((t) => t.type === 'boolean' || (t.min !== undefined && t.max !== undefined && t.min <= t.max), 'number tunables need "min" and "max"')
        .refine((t) => t.type === 'boolean' || (typeof t.default === 'number' && t.default >= t.min! && t.default <= t.max!), 'a tunable\'s default must be within its bounds')
        .refine((t) => !t.autonomous || (t.type !== 'boolean' && t.step !== undefined && !!t.raise_on?.length), 'autonomous tunables need a "step" and "raise_on"')
    )
    .optional(),
  /** Installable as an app of its own (SDK 1.9): Start menu and desktop shortcuts that open its window. */
  app: z
    .object({
      name: z.string().trim().min(1).max(60).optional(),
      icon: z
        .string()
        .regex(/\.(png|ico)$/i, '"app.icon" must be a .png or .ico file')
        .refine((p) => !/^([a-zA-Z]:|[\\/])/.test(p) && !p.split(/[\\/]/).includes('..'), '"app.icon" must be a path inside the plugin folder')
        .optional(),
      width: z.number().int().min(280).max(1600).optional(),
      height: z.number().int().min(200).max(1200).optional(),
      action: z.string().min(1).optional(),
      permissions: z.array(z.enum(APP_PERMISSION_IDS, { error: 'app permissions are "always_on_top", "shortcut", "notifications" and "tray"' })).optional(),
      shortcut: z.string().regex(ACCELERATOR, '"app.shortcut" must be a key with at least one modifier, like "Ctrl+Alt+N"').optional()
    })
    .refine((a) => !a.permissions?.includes('shortcut') || !!a.shortcut, 'the "shortcut" app permission needs "app.shortcut"')
    .optional(),
  ui: z
    .object({
      panels: z
        .record(z.string().regex(identifier, 'panel names must be identifiers'), z.string().regex(/\.(tsx|jsx|ts|js)$/, 'panel files must be .tsx, .jsx, .ts or .js'))
        .optional()
    })
    .optional()
})

export interface PluginManifest {
  name: string
  description: string
  version: string
  author: string
  sdkVersion: string
  module: string
  className: string
  actions: Record<string, string>
  /** ['unrestricted'] for legacy manifests without a "permissions" field. */
  permissions: PluginPermission[]
  legacy: boolean
  dependencies: Record<string, string>
  sharedWriters: string[]
  panels: Record<string, string>
  /** What it says it adds (SDK 1.7): commands, tools, mcpServers, skills, surfaces. */
  contributes: Record<string, string[]>
  /** Declared settings (SDK 1.8). */
  tunables: Record<string, Tunable>
  /** Its app (SDK 1.9), when it declares one. */
  app?: PluginAppManifest
}

/** The "app" entry of plugin.json: how the plugin looks and behaves installed as an app. */
export interface PluginAppManifest {
  name?: string
  /** Path of a .png or .ico inside the plugin folder. */
  icon?: string
  width?: number
  height?: number
  /** The action (a label in "actions") that opens its window, for plugins that create it there. */
  action?: string
  permissions: PluginAppPermission[]
  shortcut?: string
}

export interface Tunable {
  type: 'integer' | 'number' | 'boolean'
  default: number | boolean
  min?: number
  max?: number
  step?: number
  label: string
  description?: string
  autonomous: boolean
  /** Failure types (a signature's `type`) that mean "move it a step toward max". */
  raiseOn: string[]
}

/** A value for a tunable, kept to its type and bounds (null when it can't be one). */
export function clampTunable(t: Tunable, value: unknown): number | boolean | null {
  if (t.type === 'boolean') return typeof value === 'boolean' ? value : null
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  if (!Number.isFinite(n)) return null
  const v = Math.min(t.max!, Math.max(t.min!, t.type === 'integer' ? Math.round(n) : n))
  return v
}

class ManifestError extends Error {}

/** Compatible when majors match and the plugin's minor is not newer than ours. */
export function checkSdkVersion(wanted: string, host = SDK_VERSION): void {
  const parse = (v: string): [number, number] => {
    const [major, minor = '0'] = v.split('.')
    return [Number(major), Number(minor)]
  }
  const [wMajor, wMinor] = parse(wanted)
  const [hMajor, hMinor] = parse(host)
  if (!Number.isInteger(wMajor) || !Number.isInteger(wMinor)) {
    throw new ManifestError(`"sdk_version" must look like "1.1", got "${wanted}"`)
  }
  if (wMajor !== hMajor || wMinor > hMinor) {
    throw new ManifestError(`plugin targets SDK ${wanted}, but this Llama Run provides SDK ${host}`)
  }
}

export function validateManifest(data: unknown): PluginManifest {
  const result = schema.safeParse(data)
  if (!result.success) {
    const issue = result.error.issues[0]
    const path = issue.path.join('.')
    const message = issue.message.startsWith('"') || !path ? issue.message : `"${path}": ${issue.message}`
    throw new ManifestError(`plugin.json: ${message}`)
  }
  const m = result.data
  checkSdkVersion(m.sdk_version)
  const unknown = (m.permissions ?? []).filter((p) => !isPermission(p) || p === 'unrestricted')
  if (unknown.length) {
    throw new ManifestError(`plugin.json: unknown permission${unknown.length > 1 ? 's' : ''} ${unknown.map((p) => `"${p}"`).join(', ')}`)
  }
  const legacy = m.permissions === undefined
  if (legacy && m.sdk_version.split('.')[1] !== '0') {
    throw new ManifestError('plugin.json: "permissions" is required from SDK 1.1 (use [] if the plugin needs none)')
  }
  if (m.app?.action && !(m.app.action in (m.actions ?? {}))) {
    throw new ManifestError(`plugin.json: "app.action" must be one of "actions" (got "${m.app.action}")`)
  }
  return {
    name: m.name,
    description: m.description,
    version: m.version,
    author: m.author,
    sdkVersion: m.sdk_version,
    module: m.entry.module,
    className: m.entry.class,
    actions: m.actions ?? {},
    permissions: legacy ? ['unrestricted'] : ([...new Set(m.permissions)] as PluginPermission[]),
    legacy,
    dependencies: m.dependencies ?? {},
    sharedWriters: m.shared?.writers ?? [],
    panels: m.ui?.panels ?? {},
    contributes: Object.fromEntries(Object.entries(m.contributes ?? {}).filter(([, names]) => names?.length).map(([kind, names]) => [kind, names!.slice(0, 50)])),
    tunables: Object.fromEntries(
      Object.entries(m.tunables ?? {}).map(([name, t]) => [
        name,
        { type: t.type, default: t.default, min: t.min, max: t.max, step: t.step, label: t.label, description: t.description, autonomous: t.autonomous, raiseOn: t.raise_on ?? [] }
      ])
    ),
    ...(m.app
      ? {
          app: {
            name: m.app.name,
            icon: m.app.icon,
            width: m.app.width,
            height: m.app.height,
            action: m.app.action,
            permissions: [...new Set(m.app.permissions ?? [])],
            shortcut: m.app.shortcut
          }
        }
      : {})
  }
}

export function readManifest(folder: string): PluginManifest {
  const path = join(folder, 'plugin.json')
  if (!existsSync(path)) throw new ManifestError(`No plugin.json found in ${folder}`)
  let data: unknown
  try {
    data = JSON.parse(readFileSync(path, 'utf8').replace(/^﻿/, ''))
  } catch (err) {
    throw new ManifestError(`plugin.json is not valid JSON: ${(err as Error).message}`)
  }
  return validateManifest(data)
}

/** Does `version` satisfy a range like ">=1.2", "^1.0", "1.4"? */
export function satisfies(version: string, range: string): boolean {
  const match = /^\s*(>=|>|<=|<|==|=|\^|~)?\s*(.+?)\s*$/.exec(range)
  if (!match) return false
  const [, op = '>=', want] = match
  const nums = (v: string): number[] => v.split(/[.+-]/).slice(0, 3).map((p) => Number.parseInt(p, 10) || 0)
  const a = nums(version)
  const b = nums(want)
  while (a.length < 3) a.push(0)
  while (b.length < 3) b.push(0)
  const cmp = a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
  switch (op) {
    case '>':
      return cmp > 0
    case '<':
      return cmp < 0
    case '<=':
      return cmp <= 0
    case '=':
    case '==':
      return cmp === 0
    case '^':
      return a[0] === b[0] && cmp >= 0
    case '~':
      return a[0] === b[0] && a[1] === b[1] && cmp >= 0
    default:
      return cmp >= 0
  }
}

export interface OrderInput {
  id: string
  module: string
  dependencies: Record<string, string>
}

/**
 * Orders plugins so dependencies come first, ties broken by module name (the
 * pre-1.1 order). Returns the order and, per plugin id, why it can't run
 * (a missing dependency or a cycle).
 */
export function orderPlugins<T extends OrderInput>(plugins: T[], versions: Record<string, string>): { order: T[]; problems: Map<string, string> } {
  const byModule = new Map(plugins.map((p) => [p.module, p]))
  const problems = new Map<string, string>()
  for (const p of plugins) {
    for (const [dep, range] of Object.entries(p.dependencies)) {
      if (!byModule.has(dep)) problems.set(p.id, `Requires the "${dep}" plugin (${range.trim()}), which isn't installed`)
      else if (versions[dep] && !satisfies(versions[dep], range)) {
        problems.set(p.id, `Requires "${dep}" ${range.trim()}, but version ${versions[dep]} is installed`)
      }
    }
  }
  const order: T[] = []
  const state = new Map<string, 'visiting' | 'done'>()
  const sorted = [...plugins].sort((a, b) => a.module.localeCompare(b.module) || a.id.localeCompare(b.id))
  const visit = (p: T, stack: string[]): void => {
    const s = state.get(p.module)
    if (s === 'done') return
    if (s === 'visiting') {
      const cycle = [...stack.slice(stack.indexOf(p.module)), p.module].join(' → ')
      for (const m of stack.slice(stack.indexOf(p.module))) {
        const q = byModule.get(m)
        if (q) problems.set(q.id, `Dependency cycle: ${cycle}`)
      }
      return
    }
    state.set(p.module, 'visiting')
    for (const dep of Object.keys(p.dependencies).sort()) {
      const q = byModule.get(dep)
      if (q) visit(q, [...stack, p.module])
    }
    state.set(p.module, 'done')
    order.push(p)
  }
  for (const p of sorted) visit(p, [])
  return { order, problems }
}
