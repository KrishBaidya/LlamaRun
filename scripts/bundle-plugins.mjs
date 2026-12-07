// Stages the plugins that ship inside the installer into bundled-plugins/<id>/.
// Only their code is shipped: electron-builder copies the folder to
// resources/plugins, and src/main/plugins/bundled.ts installs each plugin's pip
// requirements on first launch.
//
//   node scripts/bundle-plugins.mjs
//
// Every bundled plugin's source lives in this repository (plugins/<id>), so the
// installer ships exactly what is committed, whoever builds it.
import { cpSync, existsSync, lstatSync, readFileSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The plugins under plugins/ that ship inside the installer. */
const PLUGINS = ['plugin_creator', 'edith', 'usage_insights', 'lsp_diagnostics', 'quick_launch']
const SKIP = new Set(['__pycache__', '.deps', '.git', '.venv', 'node_modules', 'tests', '.pytest_cache'])

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const out = join(root, 'bundled-plugins')

rmSync(out, { recursive: true, force: true })
for (const id of PLUGINS) {
  const src = join(root, 'plugins', id)
  if (!existsSync(join(src, 'plugin.json'))) {
    console.error(`[bundle-plugins] ${id}: no plugin.json in ${src}`)
    process.exit(1)
  }
  // Only committed files ship, and node_modules isn't committed: a panel that bundles npm
  // packages would install fine here and then fail to compile for every user.
  const pkg = join(src, 'package.json')
  if (existsSync(pkg) && Object.keys(JSON.parse(readFileSync(pkg, 'utf8')).dependencies ?? {}).length) {
    console.error(`[bundle-plugins] ${id}: its panels use npm packages, which bundled plugins can't ship yet`)
    process.exit(1)
  }
  cpSync(src, join(out, id), {
    recursive: true,
    filter: (p) => {
      if (SKIP.has(basename(p))) return false
      // A link would ship whatever it points at on the builder's computer, not what is committed.
      if (lstatSync(p).isSymbolicLink()) {
        console.error(`[bundle-plugins] ${id}: ${p} is a link; bundled plugins ship only committed files`)
        process.exit(1)
      }
      return true
    }
  })
  console.log(`[bundle-plugins] ${id}: staged`)
}
