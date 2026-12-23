// electron-builder's afterPack hook: compiles the packaged Python standard library and plugin SDK to bytecode.
//
// Plugin hosts run with -B (they never write into the install folder), so without this every plugin start
// compiles about 90 standard-library modules again: 450 ms of imports instead of 110.
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const OS = { win32: 'win', darwin: 'mac' }

/** Folders whose modules nothing imports at startup: site-packages compile on first use, the rest barely run. */
const LEFT_OUT = 'site-packages|ensurepip|pydoc_data|venv'

/** The interpreter for the computer doing the build. Bytecode is the same for every architecture. */
function hostPython() {
  const dir = join(root, 'resources', 'python', `${OS[process.platform] ?? process.platform}-${process.arch}`)
  return process.platform === 'win32' ? join(dir, 'python.exe') : join(dir, 'bin', 'python3')
}

/** The standard library in a packaged python/<os>-<arch> folder: Lib on Windows, lib/python3.x elsewhere. */
function standardLibrary(python) {
  if (existsSync(join(python, 'Lib', 'os.py'))) return join(python, 'Lib')
  const lib = join(python, 'lib')
  const version = existsSync(lib) && readdirSync(lib).find((name) => existsSync(join(lib, name, 'os.py')))
  return version ? join(lib, version) : null
}

export default async function afterPack(context) {
  const resources = context.packager.getResourcesDir(context.appOutDir)
  const pythons = join(resources, 'python')
  const libraries = existsSync(pythons) ? readdirSync(pythons).map((name) => standardLibrary(join(pythons, name))) : []
  const folders = [...libraries, join(resources, 'sdk')].filter((folder) => folder && existsSync(folder))
  if (!libraries.some(Boolean)) throw new Error('[after-pack] this build has no Python: run `npm run fetch-python` for its architecture first')

  // unchecked-hash: the files keep working whatever dates the installer gives them, and Python doesn't re-read the
  // sources to check. -s takes the build folder's path out of the compiled files.
  const args = ['-I', '-m', 'compileall', '-q', '-j', '0', '--invalidation-mode', 'unchecked-hash', '-s', resources, '-x', LEFT_OUT, ...folders]
  const run = spawnSync(hostPython(), args, { stdio: 'inherit' })
  if (run.status !== 0) throw new Error(`[after-pack] compiling the bundled Python failed (${run.error?.message ?? `exit code ${run.status}`})`)
  console.log(`[after-pack] compiled ${folders.length} Python folders`)
}
