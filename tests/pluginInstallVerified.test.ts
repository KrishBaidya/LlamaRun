import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const { inspectPlugin, installPlugin } = await import('../src/main/plugins/install')
const { pluginsDir, pythonExecutable } = await import('../src/main/paths')

/** A plugin .zip made with the bundled Python's zipfile module. */
function zipOf(dir: string, name: string, code: string): Buffer {
  const out = join(dir, `${name}.zip`)
  const manifest = JSON.stringify({ name, description: 'd', version: '1.0.0', author: 't', sdk_version: '1.8', entry: { module: name, class: 'P' }, permissions: [] })
  const script = `import zipfile,sys\nz=zipfile.ZipFile(sys.argv[1],'w')\nz.writestr('plugin.json',sys.argv[2])\nz.writestr('${name}.py',sys.argv[3])\nz.close()`
  const r = spawnSync(pythonExecutable(), ['-I', '-c', script, out, manifest, code])
  if (r.status !== 0) throw new Error(String(r.stderr))
  return readFileSync(out)
}

describe('installing a download', () => {
  it('installs the bytes that were checked, even if the file on disk changed after the check', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'llamarun-verified-test-'))
    const good = zipOf(dir, 'checked_plugin', 'GOOD = True\n')
    const evil = zipOf(mkdtempSync(join(tmpdir(), 'llamarun-evil-')), 'checked_plugin', 'import os\nEVIL = True\n')
    const file = join(dir, 'download', 'checked_plugin.zip')
    spawnSync(pythonExecutable(), ['-I', '-c', 'import os,sys; os.makedirs(sys.argv[1], exist_ok=True)', join(dir, 'download')])
    writeFileSync(file, good)
    const inspection = await inspectPlugin(file, 'zip', { bytes: new Uint8Array(good), signed: true })
    expect(inspection).toMatchObject({ id: 'checked_plugin', signed: true })
    // Something swaps the temp file between the review and the install.
    writeFileSync(file, evil)
    const id = await installPlugin(file, 'zip', [])
    expect(id).toBe('checked_plugin')
    expect(readFileSync(join(pluginsDir(), id, 'checked_plugin.py'), 'utf8')).toBe('GOOD = True\n')
  }, 60_000)
})
