import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { readManifest } from '../src/main/plugins/manifest'

const root = join(__dirname, '..', 'plugins')
const ids = readdirSync(root, { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(join(root, d.name, 'plugin.json')))
  .map((d) => d.name)

describe('plugins kept in this repository', () => {
  it.each(ids)('%s has a manifest the app accepts, and its entry module', (id) => {
    const manifest = readManifest(join(root, id))
    const module = join(root, id, ...manifest.module.split('.'))
    expect(existsSync(`${module}.py`) || existsSync(join(module, '__init__.py'))).toBe(true)
  })

  it('ships every one of them in the installer', () => {
    const script = readFileSync(join(__dirname, '..', 'scripts', 'bundle-plugins.mjs'), 'utf8')
    const listed = [...(script.match(/const PLUGINS = \[([^\]]*)\]/)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1])
    expect([...listed].sort()).toEqual([...ids].sort())
  })
})
