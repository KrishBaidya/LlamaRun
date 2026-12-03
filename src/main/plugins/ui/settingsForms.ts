import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import type { PluginSettingsView, UiNode } from '@shared/types'
import { readJson, writeJson } from '../../jsonFile'
import { pluginDataDir } from '../../paths'
import { clampTunable, type Tunable } from '../manifest'

type Values = Record<string, unknown>

function walk(nodes: UiNode[], fn: (n: UiNode) => void): void {
  for (const n of nodes) {
    fn(n)
    if (n.children) walk(n.children, fn)
  }
}

export function tunableDefaults(tunables: Record<string, Tunable>): Values {
  return Object.fromEntries(Object.entries(tunables).map(([k, t]) => [k, t.default]))
}

/** Form fields for declared settings: a switch, or a slider within the bounds. */
export function tunableSchema(tunables: Record<string, Tunable>): UiNode[] {
  return Object.entries(tunables).map(([name, t]) =>
    t.type === 'boolean'
      ? { type: 'Switch', props: { name, label: t.label, default: t.default, description: t.description } }
      : { type: 'Slider', props: { name, label: t.label, default: t.default, min: t.min, max: t.max, step: t.type === 'integer' ? Math.max(1, Math.round(t.step ?? 1)) : (t.step ?? 1), description: t.description } }
  )
}

/** Field names declared in a schema and their defaults. */
export function fieldDefaults(schema: UiNode[]): Values {
  const out: Values = {}
  walk(schema, (n) => {
    const name = n.props?.name
    if (typeof name === 'string') out[name] = n.props?.default ?? null
  })
  return out
}

/**
 * Settings forms that plugins declare with ui.settings(). The app owns the
 * values (PluginData/<module>/settings.json) so they survive updates and can
 * be edited while the plugin is busy.
 */
class PluginSettingsForms extends EventEmitter<{ changed: [string] }> {
  private schemas = new Map<string, UiNode[]>()

  private path(module: string): string {
    return join(pluginDataDir(), module, 'settings.json')
  }

  values(module: string): Values {
    return readJson<Values>(this.path(module), {})
  }

  register(pluginId: string, module: string, schema: UiNode[]): Values {
    this.schemas.set(pluginId, schema)
    this.emit('changed', pluginId)
    return this.values(module)
  }

  /** Values set by the plugin itself (llamarun.settings.set). */
  setFromPlugin(pluginId: string, module: string, patch: Values): void {
    writeJson(this.path(module), { ...this.values(module), ...patch })
    this.emit('changed', pluginId)
  }

  /** Values saved by the user (or a tunable Llama Run moved). Returns the keys that actually changed. */
  save(pluginId: string, module: string, patch: Values, tunables: Record<string, Tunable> = {}): Values {
    const schema = this.schemas.get(pluginId)
    const known = { ...(schema ? fieldDefaults(schema) : {}), ...tunableDefaults(tunables) }
    const current = { ...known, ...this.values(module) }
    const changed: Values = {}
    for (const [key, raw] of Object.entries(patch)) {
      if ((schema || Object.keys(tunables).length) && !(key in known)) continue
      // Declared settings stay within their type and bounds.
      const value = key in tunables ? clampTunable(tunables[key], raw) : raw
      if (value === null) continue
      if (JSON.stringify(current[key]) !== JSON.stringify(value)) changed[key] = value
    }
    if (Object.keys(changed).length) {
      writeJson(this.path(module), { ...this.values(module), ...changed })
      this.emit('changed', pluginId)
    }
    return changed
  }

  /** Forgets saved values, so those settings follow their defaults again. */
  unset(pluginId: string, module: string, keys: string[]): void {
    const values = this.values(module)
    for (const k of keys) delete values[k]
    writeJson(this.path(module), values)
    this.emit('changed', pluginId)
  }

  forget(pluginId: string): void {
    if (this.schemas.delete(pluginId)) this.emit('changed', pluginId)
  }

  has(pluginId: string, tunables: Record<string, Tunable> = {}): boolean {
    return this.schemas.has(pluginId) || Object.keys(tunables).length > 0
  }

  /** Tunable values as the plugin sees them: the declared defaults, then what's saved (kept in bounds). */
  effective(module: string, tunables: Record<string, Tunable>): Values {
    const saved = this.values(module)
    const out: Values = {}
    for (const [key, t] of Object.entries(tunables)) out[key] = key in saved ? (clampTunable(t, saved[key]) ?? t.default) : t.default
    return out
  }

  view(pluginId: string, module: string, tunables: Record<string, Tunable> = {}): PluginSettingsView {
    const own = this.schemas.get(pluginId) ?? null
    const declared = tunableSchema(tunables)
    const schema = own || declared.length ? [...(own ?? []), ...declared] : null
    return { pluginId, schema, values: { ...(own ? fieldDefaults(own) : {}), ...this.values(module), ...this.effective(module, tunables) } }
  }
}

export const pluginSettings = new PluginSettingsForms()
