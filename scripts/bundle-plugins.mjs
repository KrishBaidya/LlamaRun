// Stages the plugins that ship inside the installer into bundled-plugins/<id>/.
// Only their code is shipped: electron-builder copies the folder to
// resources/plugins, and src/main/plugins/bundled.ts installs each plugin's pip
// requirements on first launch.
//
//   node scripts/bundle-plugins.mjs --from <folder with plugin_creator/, edith/>   stage and check against the lock
//   node scripts/bundle-plugins.mjs --from <folder> --write-lock                   stage and record what was staged
//   node scripts/bundle-plugins.mjs --local-only                                   only the plugins in this repository (CI)
//
// The same app commit must ship the same plugin code whoever builds it, so plugins from outside this
// repository are checked against bundled-plugins.lock.json (each plugin's version and a hash of its
// files). --from has no default: the build user's own installed plugins are never picked up silently.
import { createHash } from 'node:crypto'
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGINS = ['plugin_creator', 'edith']
/** Bundled plugins whose source lives in this repository (plugins/<id>). */
const LOCAL_PLUGINS = ['usage_insights', 'lsp_diagnostics']
const SKIP = new Set(['__pycache__', '.deps', '.git', '.venv', 'node_modules', 'tests', '.pytest_cache'])

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const lockPath = join(root, 'bundled-plugins.lock.json')
const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const fromArg = args.indexOf('--from')
const from = fromArg >= 0 ? args[fromArg + 1] : null
const localOnly = flag('--local-only')
const writeLock = flag('--write-lock')
const out = join(root, 'bundled-plugins')

function fail(message) {
  console.error(`[bundle-plugins] ${message}`)
  process.exit(1)
}

/** A hash of a staged plugin's files (paths and bytes, in a fixed order), so two builders can compare. */
function treeHash(dir) {
  const hash = createHash('sha256')
  const visit = (d) => {
    for (const name of readdirSync(d).sort()) {
      const full = join(d, name)
      if (statSync(full).isDirectory()) visit(full)
      else hash.update(`${relative(dir, full).split('\\').join('/')}\0`).update(readFileSync(full).toString('utf8').replace(/\r\n/g, '\n')).update('\0')
    }
  }
  visit(dir)
  return hash.digest('hex')
}

if (!localOnly && !from) fail('say where the plugins come from: --from <folder>, or --local-only for only this repository\'s plugins')

rmSync(out, { recursive: true, force: true })
const staged = {}
if (!localOnly) {
  const lock = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, 'utf8')) : null
  if (!lock && !writeLock) fail(`no ${basename(lockPath)}: stage once with --write-lock and commit it`)
  for (const id of PLUGINS) {
    const src = join(from, id)
    if (!existsSync(join(src, 'plugin.json'))) fail(`${id}: no plugin.json in ${src}`)
    cpSync(src, join(out, id), { recursive: true, filter: (p) => !SKIP.has(basename(p)) })
    const version = JSON.parse(readFileSync(join(out, id, 'plugin.json'), 'utf8')).version
    staged[id] = { version, sha256: treeHash(join(out, id)) }
    const expected = lock?.plugins?.[id]
    if (!writeLock && (!expected || expected.sha256 !== staged[id].sha256)) {
      fail(`${id} ${version} isn't what ${basename(lockPath)} records (${expected ? `${expected.version} ${expected.sha256.slice(0, 12)}` : 'nothing'}, got ${staged[id].sha256.slice(0, 12)}). Stage the recorded code, or update the lock with --write-lock.`)
    }
    console.log(`[bundle-plugins] ${id} ${version}: staged`)
  }
  if (writeLock) {
    writeFileSync(lockPath, `${JSON.stringify({ plugins: staged }, null, 2)}\n`)
    console.log(`[bundle-plugins] wrote ${basename(lockPath)}`)
  }
}
for (const id of LOCAL_PLUGINS) {
  cpSync(join(root, 'plugins', id), join(out, id), { recursive: true, filter: (p) => !SKIP.has(basename(p)) })
  console.log(`[bundle-plugins] ${id}: staged from plugins/`)
}
