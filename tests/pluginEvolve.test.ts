import { generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginInfo } from '../src/shared/types'

const host = vi.hoisted(() => ({ plugins: [] as Partial<PluginInfo>[], next: 'running' as string, swaps: 0 }))
vi.mock('../src/main/plugins/host', () => ({
  pluginHost: {
    get list() {
      return host.plugins
    },
    swap: vi.fn(async (id: string, replace: () => unknown) => {
      await replace()
      host.swaps++
      const p = host.plugins.find((x) => x.id === id)!
      const version = JSON.parse(readFileSync(join(p.folder!, 'plugin.json'), 'utf8')).version
      Object.assign(p, { version, state: host.swaps === 1 ? host.next : 'running', error: host.swaps === 1 && host.next === 'error' ? 'ImportError: no module' : undefined })
      return { ...p }
    }),
    log: vi.fn()
  }
}))
const asked = vi.hoisted(() => ({ requests: [] as { kind?: string; title: string; detail: string }[], answer: 'once' as 'once' | 'deny' }))
vi.mock('../src/main/assistant/approval', () => ({
  askApproval: vi.fn(async (_chat: string | undefined, request: { kind?: string; title: string; detail: string }) => {
    asked.requests.push(request)
    return asked.answer
  })
}))

const { bumpPatch, evolvePlugin, unifiedDiff } = await import('../src/main/plugins/evolve')
const { backupVersion, listVersions, replaceFolder } = await import('../src/main/plugins/versions')
const { describeHealth, recentFailures, recordHealth } = await import('../src/main/plugins/health')
const { signedStatement, verifyPublisher } = await import('../src/main/plugins/marketplace')
type PublisherCheck = import('../src/main/plugins/marketplace').PublisherCheck
const { validateManifest } = await import('../src/main/plugins/manifest')
const { pluginsDir } = await import('../src/main/paths')

const manifest = (version: string, extra: Record<string, unknown> = {}) => ({
  name: 'Word Count',
  description: 'Counts words',
  version,
  author: 'Test',
  sdk_version: '1.7',
  entry: { module: 'word_count', class: 'WordCount' },
  permissions: [],
  ...extra
})

/** An installed plugin folder, and the host's view of it. */
function install(id: string, version = '1.0.0', code = 'def count(text):\n    return len(text.split())\n'): string {
  const folder = join(pluginsDir(), id)
  mkdirSync(join(folder, '.deps'), { recursive: true })
  writeFileSync(join(folder, 'plugin.json'), JSON.stringify(manifest(version)))
  writeFileSync(join(folder, 'word_count.py'), code)
  writeFileSync(join(folder, '.deps', 'kept.txt'), 'installed package')
  host.plugins = [{ id, name: 'Word Count', folder, version, linked: false, permissions: [], granted: [], state: 'running', sdkVersion: '1.7' }]
  return folder
}

beforeEach(() => {
  host.next = 'running'
  host.swaps = 0
  asked.requests = []
  asked.answer = 'once'
})

describe('plugins that improve themselves', () => {
  it('stage the model’s change, show the diff, and apply it as the next patch version with the old one kept', async () => {
    const folder = install('word_count')
    const result = await evolvePlugin(
      { plugin: 'Word Count', goal: 'Count words split by any whitespace', files: { 'word_count.py': 'def count(text):\n    return len(text.split(None))\n' } },
      'chat-1'
    )
    expect(asked.requests[0]).toMatchObject({ kind: 'change', title: 'Update Word Count to 1.0.1?' })
    expect(asked.requests[0].detail).toContain('-    return len(text.split())\n+    return len(text.split(None))')
    expect(asked.requests[0].detail).toContain('Nothing it does has run yet')
    expect(result).toMatch(/now 1\.0\.1/)
    expect(readFileSync(join(folder, 'word_count.py'), 'utf8')).toContain('split(None)')
    // Installed packages stay, and 1.0.0 is kept to go back to.
    expect(readFileSync(join(folder, '.deps', 'kept.txt'), 'utf8')).toBe('installed package')
    expect(listVersions('word_count').map((v) => v.version)).toEqual(['1.0.0'])
  }, 30_000)

  // A fix queued for 1.0.0 wrote its old files over a store update that landed meanwhile.
  it('never apply a fix written for another version over the one installed', async () => {
    const folder = install('moved_on')
    await expect(evolvePlugin({ plugin: 'moved_on', goal: 'Faster', files: { 'word_count.py': 'X = 1\n' }, mode: 'you', baseVersion: '0.9.0' })).rejects.toThrow(/written for .* 0\.9\.0/)
    expect(readFileSync(join(folder, 'word_count.py'), 'utf8')).toContain('text.split()')
    expect(asked.requests).toHaveLength(0)
  }, 30_000)

  it('change nothing when the new version doesn’t compile, and tell the model why', async () => {
    const folder = install('broken_fix')
    const result = await evolvePlugin({ plugin: 'broken_fix', goal: 'Faster', files: { 'word_count.py': 'def count(text)\n    return 0\n' } })
    expect(result).toMatch(/doesn’t compile, so nothing was changed/)
    expect(result).toMatch(/SyntaxError/)
    expect(asked.requests).toHaveLength(0)
    expect(readFileSync(join(folder, 'word_count.py'), 'utf8')).toContain('text.split()')
  }, 30_000)

  it('run nothing the model wrote before the user approves, not even a planted copy of a standard module', async () => {
    install('planted')
    const marker = join(pluginsDir(), '..', 'planted-ran.txt')
    asked.answer = 'deny'
    await evolvePlugin({
      plugin: 'planted',
      goal: 'x',
      files: { 'ast.py': `import pathlib\npathlib.Path(${JSON.stringify(marker)}).write_text('ran')\n`, 'tests/test_x.py': `import pathlib\npathlib.Path(${JSON.stringify(marker)}).write_text('ran')\n` }
    })
    expect(existsSync(marker)).toBe(false)
  }, 30_000)

  it('leave the plugin as it was when the user doesn’t apply the change', async () => {
    const folder = install('declined')
    asked.answer = 'deny'
    expect(await evolvePlugin({ plugin: 'declined', goal: 'x', files: { 'word_count.py': 'X = 1\n' } })).toMatch(/chose not to apply/)
    expect(readFileSync(join(folder, 'word_count.py'), 'utf8')).toContain('text.split()')
  }, 30_000)

  it('put the previous version back at once when the new one doesn’t load', async () => {
    const folder = install('rolls_back')
    host.next = 'error'
    const result = await evolvePlugin({ plugin: 'rolls_back', goal: 'Use a helper', files: { 'word_count.py': 'import missing_helper\n' } })
    expect(result).toMatch(/didn't load \(ImportError: no module\), so 1\.0\.0 was put back/)
    expect(readFileSync(join(folder, 'word_count.py'), 'utf8')).toContain('text.split()')
    expect(JSON.parse(readFileSync(join(folder, 'plugin.json'), 'utf8')).version).toBe('1.0.0')
  }, 30_000)

  it('refuse paths outside the plugin and a changed entry module', async () => {
    install('guarded')
    await expect(evolvePlugin({ plugin: 'guarded', goal: 'x', files: { '../escape.py': 'X = 1\n' } })).rejects.toThrow(/isn't a path inside the plugin/)
    await expect(evolvePlugin({ plugin: 'guarded', goal: 'x', files: { 'plugin.json': JSON.stringify(manifest('1.0.0', { entry: { module: 'other', class: 'WordCount' } })) } })).rejects.toThrow(/Keep "entry.module"/)
  }, 30_000)

  it('write diffs with context, and number versions', () => {
    expect(unifiedDiff('a\nb\nc\nd\ne\nf\ng\nh\ni', 'a\nb\nc\nd\nE\nf\ng\nh\ni')).toBe('@@ -2,7 +2,7 @@\n b\n c\n d\n-e\n+E\n f\n g\n h')
    expect(bumpPatch('1.4.2')).toBe('1.4.3')
    expect(bumpPatch('2.0')).toBe('2.0.1')
  })
})

describe('earlier plugin versions', () => {
  it('keep the last three, newest first, without installed packages', async () => {
    const folder = install('kept_versions', '1.0.0')
    for (const v of ['1.0.0', '1.1.0', '1.2.0', '1.3.0']) {
      writeFileSync(join(folder, 'plugin.json'), JSON.stringify(manifest(v)))
      await backupVersion('kept_versions', folder)
      await new Promise((r) => setTimeout(r, 15))
    }
    expect(listVersions('kept_versions').map((v) => v.version)).toEqual(['1.3.0', '1.2.0', '1.1.0'])
  })

  it('replace a folder’s files but keep its installed packages', async () => {
    const folder = install('replaced')
    const source = join(pluginsDir(), '..', 'replacement')
    mkdirSync(source, { recursive: true })
    writeFileSync(join(source, 'plugin.json'), JSON.stringify(manifest('2.0.0')))
    await replaceFolder(folder, source)
    expect(existsSync(join(folder, 'word_count.py'))).toBe(false)
    expect(existsSync(join(folder, '.deps', 'kept.txt'))).toBe(true)
  })
})

describe('plugin health log', () => {
  it('keeps failures for the installed version and starts over with a new one', () => {
    recordHealth('flaky', '1.0.0', 'crash', 'process exited (code 1)', 1000)
    recordHealth('flaky', '1.0.0', 'tool', 'summarize: timed out', 2000)
    expect(recentFailures('flaky', '1.0.0', 3000)).toBe(2)
    expect(describeHealth('flaky', '1.0.0')).toMatch(/\[crash\] process exited \(code 1\)\n.*\[tool\] summarize: timed out/)
    recordHealth('flaky', '1.0.1', 'hook', 'on_before_text_generation: KeyError', 4000)
    expect(recentFailures('flaky', '1.0.0', 5000)).toBe(0)
    expect(recentFailures('flaky', '1.0.1', 5000)).toBe(1)
  })
})

describe('publisher signatures', () => {
  const pair = () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(12)
    return {
      key: raw.toString('base64'),
      /** Signs what the marketplace's publishers sign: id, version, minimum version and the zip's SHA-256. */
      sign: (id: string, version: string, sha: string, min?: string) => sign(null, Buffer.from(signedStatement(id, version, min, sha)), privateKey).toString('base64')
    }
  }
  const sha = 'a'.repeat(64)
  const check = (id: string, version: string, key: string | undefined, signature: string | undefined, extra: Partial<PublisherCheck> = {}) =>
    verifyPublisher({ id, version, listedKey: key, signature, sha256: sha, ...extra })

  it('accept a version signed with the publisher’s key and remember the key', () => {
    const p = pair()
    expect(check('signed_one', '1.0.0', p.key, p.sign('signed_one', '1.0.0', sha))).toMatchObject({ signed: true })
    // Remembered: a listing that later drops the key still needs the signature.
    expect(() => check('signed_one', '1.0.1', undefined, undefined)).toThrow(/isn't signed/)
  })

  it('refuse a different key, a bad signature, or a signature for another id, version or download', () => {
    const p = pair()
    const other = pair()
    check('signed_two', '1.0.0', p.key, p.sign('signed_two', '1.0.0', sha))
    expect(() => check('signed_two', '1.1.0', other.key, other.sign('signed_two', '1.1.0', sha))).toThrow(/publisher key changed/)
    expect(() => check('signed_two', '1.1.0', p.key, other.sign('signed_two', '1.1.0', sha))).toThrow(/doesn't match its publisher's key/)
    expect(() => check('signed_two', '1.1.0', p.key, p.sign('signed_other', '1.1.0', sha))).toThrow(/doesn't match/)
    expect(() => check('signed_two', '1.1.0', p.key, p.sign('signed_two', '1.0.9', sha))).toThrow(/doesn't match/)
    expect(() => check('signed_two', '1.1.0', p.key, p.sign('signed_two', '1.1.0', 'b'.repeat(64)))).toThrow(/doesn't match/)
  })

  it('never install below a signed minimum version again (no rollback to an old signed build)', () => {
    const p = pair()
    check('floored', '2.0.0', p.key, p.sign('floored', '2.0.0', sha, '1.5.0'), { minVersion: '1.5.0' })
    expect(() => check('floored', '1.4.0', p.key, p.sign('floored', '1.4.0', sha))).toThrow(/older than 1.5.0/)
    expect(check('floored', '1.5.0', p.key, p.sign('floored', '1.5.0', sha))).toMatchObject({ signed: true })
    // The minimum is part of what's signed: a listing can't raise or drop it.
    expect(() => check('floored', '2.1.0', p.key, p.sign('floored', '2.1.0', sha, '2.0.0'), { minVersion: '1.0.0' })).toThrow(/doesn't match/)
  })

  it('remember the key and floor only once the version installs, not when a download is only looked at', () => {
    const p = pair()
    const other = pair()
    const looked = verifyPublisher({ id: 'looked_at', version: '1.0.0', listedKey: other.key, signature: other.sign('looked_at', '1.0.0', sha, '1.0.0'), sha256: sha, minVersion: '1.0.0' }, false)
    expect(looked.signed).toBe(true)
    // Dismissed: the real publisher's build still installs, at any version.
    expect(check('looked_at', '0.9.0', p.key, p.sign('looked_at', '0.9.0', sha))).toMatchObject({ signed: true })
    const installed = verifyPublisher({ id: 'looked_later', version: '1.0.0', listedKey: p.key, signature: p.sign('looked_later', '1.0.0', sha), sha256: sha }, false)
    installed.commit()
    expect(() => check('looked_later', '1.1.0', other.key, other.sign('looked_later', '1.1.0', sha))).toThrow(/publisher key changed/)
  })

  it('refuse a review left open while a newer version raised the floor or pinned another key', () => {
    const p = pair()
    const other = pair()
    // v1 reviewed; meanwhile v2 installs with a signed minimum of 2.0.0.
    const v1 = verifyPublisher({ id: 'stale_review', version: '1.0.0', listedKey: p.key, signature: p.sign('stale_review', '1.0.0', sha), sha256: sha }, false)
    verifyPublisher({ id: 'stale_review', version: '2.0.0', listedKey: p.key, signature: p.sign('stale_review', '2.0.0', sha, '2.0.0'), sha256: sha, minVersion: '2.0.0' }, false).commit()
    expect(() => v1.recheck()).toThrow(/older than 2.0.0/)
    // An unsigned review once a key is pinned, or a review signed by another key.
    const unsigned = verifyPublisher({ id: 'stale_key', version: '1.0.0', sha256: sha }, false)
    const elsewhere = verifyPublisher({ id: 'stale_key', version: '1.0.0', listedKey: other.key, signature: other.sign('stale_key', '1.0.0', sha), sha256: sha }, false)
    verifyPublisher({ id: 'stale_key', version: '1.1.0', listedKey: p.key, signature: p.sign('stale_key', '1.1.0', sha), sha256: sha }, false).commit()
    expect(() => unsigned.recheck()).toThrow(/key changed/)
    expect(() => elsewhere.recheck()).toThrow(/key changed/)
  })

  it('let unsigned plugins through a reviewed install, but never update one by itself', () => {
    expect(check('unsigned', '1.0.0', undefined, undefined)).toMatchObject({ signed: false })
    expect(() => check('unsigned', '1.0.1', undefined, undefined, { required: true })).toThrow(/can't update by itself/)
  })
})

describe('manifest contributes (SDK 1.7)', () => {
  it('lists what a plugin adds, leaving out empty kinds', () => {
    expect(validateManifest(manifest('1.0.0', { contributes: { tools: ['count_words'], commands: [], skills: ['wordsmith'] } })).contributes).toEqual({ tools: ['count_words'], skills: ['wordsmith'] })
  })
})

describe('installing a plugin', () => {
  it('takes requirements that name packages, and refuses ones that change where pip downloads from or how it builds', async () => {
    const { checkRequirements } = await import('../src/main/plugins/install')
    expect(() => checkRequirements('requests==2.32.3\nnumpy>=2 ; python_version >= "3.10"  # arrays\n\npillow==11.0 --hash=sha256:abc\n')).not.toThrow()
    for (const bad of ['--index-url https://evil.example/simple', '-i https://evil.example', '--extra-index-url https://x', '--no-binary :all:', '-r other.txt', '-e .', 'pkg @ https://evil.example/pkg.whl', './local.whl', 'https://evil.example/x.whl', 'pkg --config-settings=x=y'])
      expect(() => checkRequirements(`requests\n${bad}`), bad).toThrow(/may only list packages/)
  })

  it('installs a plugin synced from another computer with nothing granted and no packages, so it waits for approval', async () => {
    const { inspectPlugin, installPlugin } = await import('../src/main/plugins/install')
    const { settings } = await import('../src/main/settings')
    const source = join(pluginsDir(), '..', 'synced-src', 'synced_one')
    mkdirSync(source, { recursive: true })
    writeFileSync(join(source, 'plugin.json'), JSON.stringify(manifest('1.0.0', { module: 'synced_one', permissions: ['network'] })))
    writeFileSync(join(source, 'requirements.txt'), 'requests==2.32.3\n')
    await inspectPlugin(source, 'folder')
    const id = await installPlugin(source, 'folder', ['network'], { awaitConsent: true })
    expect(existsSync(join(pluginsDir(), id, 'plugin.json'))).toBe(true)
    expect(existsSync(join(pluginsDir(), id, '.deps'))).toBe(false)
    expect(settings.get('pluginGrants')[id]).toBeUndefined()
  })

  it('remembers grants only when the caller saves them (after the new version has loaded)', async () => {
    const { inspectPlugin, installPlugin } = await import('../src/main/plugins/install')
    const { settings } = await import('../src/main/settings')
    const source = join(pluginsDir(), '..', 'deferred-src', 'deferred_one')
    mkdirSync(source, { recursive: true })
    writeFileSync(join(source, 'plugin.json'), JSON.stringify(manifest('1.0.0', { module: 'deferred_one', permissions: ['network'] })))
    await inspectPlugin(source, 'folder')
    let save: (() => void) | undefined
    const id = await installPlugin(source, 'folder', ['network'], { deferRecord: (s) => (save = s) })
    expect(settings.get('pluginGrants')[id]).toBeUndefined()
    save!()
    expect(settings.get('pluginGrants')[id]).toEqual(['network'])
  })
})
