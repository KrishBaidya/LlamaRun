import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { tempDir } from './helpers'

const { pythonExecutable } = await import('../src/main/paths')
const { UNMET_SCRIPT } = await import('../src/main/plugins/libraryUpgrade')
const hasPython = existsSync(pythonExecutable())

/** A package installed in the plugin's .deps folder, as pip leaves its metadata. */
function installed(deps: string, name: string, version: string): void {
  const info = join(deps, `${name}-${version}.dist-info`)
  mkdirSync(info, { recursive: true })
  writeFileSync(join(info, 'METADATA'), `Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n`)
}

describe.skipIf(!hasPython)('what a newer library release needs', () => {
  // A .deps tree missing a package the candidate requires passed as if it were met.
  it('reports a required package that is missing, as well as one at the wrong version', () => {
    const dir = tempDir('unmet')
    const deps = join(dir, 'deps')
    installed(deps, 'charset_normalizer', '2.0.0')
    const report = join(dir, 'report.json')
    const requires = ['charset-normalizer>=3', 'idna>=2.5', 'pysocks; extra == "socks"']
    writeFileSync(report, JSON.stringify({ install: [{ metadata: { name: 'requests', requires_dist: requires } }] }))
    const script = join(dir, 'unmet.py')
    writeFileSync(script, UNMET_SCRIPT)
    const run = spawnSync(pythonExecutable(), ['-I', script, report, deps, 'requests'], { encoding: 'utf8' })
    expect(run.status, run.stderr).toBe(0)
    expect(JSON.parse(run.stdout)).toEqual(['charset-normalizer>=3 (has 2.0.0)', 'idna>=2.5 (missing)'])
  })
})
