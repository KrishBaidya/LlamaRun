// Puts esbuild's executable (it compiles plugin TSX panels) for one platform into
// resources/esbuild/<os>-<arch>/ (os = win | mac | linux, matching electron-builder's ${os}), which
// the installer ships as resources/esbuild/. npm installs only this computer's executable, so the
// arm64 build, made on an x64 machine, needs this to have one at all.
//
//   node scripts/fetch-esbuild.mjs [--platform win32|darwin|linux] [--arch x64|arm64]
//
// This computer's executable is copied from node_modules; any other is downloaded from npm at
// exactly the installed esbuild's version and checked against the registry's integrity hash.
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as tar from 'tar'

const args = process.argv.slice(2)
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : fallback
}
const platform = arg('platform', process.platform)
const arch = arg('arch', process.arch)
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const version = JSON.parse(readFileSync(join(root, 'node_modules', 'esbuild', 'package.json'), 'utf8')).version
const pkg = `@esbuild/${platform}-${arch}`
const exe = platform === 'win32' ? 'esbuild.exe' : 'bin/esbuild'
const dest = join(root, 'resources', 'esbuild', `${{ win32: 'win', darwin: 'mac' }[platform] ?? platform}-${arch}`)
const out = join(dest, platform === 'win32' ? 'esbuild.exe' : 'esbuild')
const stamp = join(dest, '.version')

if (existsSync(out) && existsSync(stamp) && readFileSync(stamp, 'utf8') === version) {
  console.log(`[fetch-esbuild] ${pkg} ${version} already in ${dest}`)
  process.exit(0)
}
rmSync(dest, { recursive: true, force: true })
mkdirSync(dest, { recursive: true })

const local = join(root, 'node_modules', pkg, exe)
const localVersion = existsSync(local) ? JSON.parse(readFileSync(join(root, 'node_modules', pkg, 'package.json'), 'utf8')).version : null
if (localVersion === version) {
  copyFileSync(local, out)
} else {
  const meta = await (await fetch(`https://registry.npmjs.org/${pkg}/${version}`)).json()
  const { tarball, integrity } = meta.dist ?? {}
  if (!tarball || !integrity?.startsWith('sha512-')) throw new Error(`[fetch-esbuild] no tarball for ${pkg}@${version}`)
  console.log(`[fetch-esbuild] downloading ${pkg}@${version}`)
  const bytes = Buffer.from(await (await fetch(tarball)).arrayBuffer())
  const got = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
  if (got !== integrity) throw new Error(`[fetch-esbuild] ${pkg}@${version} failed its integrity check`)
  const archive = join(tmpdir(), `llamarun-esbuild-${platform}-${arch}-${version}.tgz`)
  writeFileSync(archive, bytes)
  const unpacked = join(dest, '.unpacked')
  mkdirSync(unpacked, { recursive: true })
  await tar.x({ file: archive, cwd: unpacked, strip: 1 })
  copyFileSync(join(unpacked, exe), out)
  rmSync(unpacked, { recursive: true, force: true })
  rmSync(archive, { force: true })
}
writeFileSync(stamp, version)
console.log(`[fetch-esbuild] ${pkg} ${version} -> ${out}`)
