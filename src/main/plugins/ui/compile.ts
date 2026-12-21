import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { builtinModules, createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import reactPackage from 'react/package.json'
import themeCss from '../../../renderer/src/theme-inline.css?raw'

/**
 * Modules the panel page provides (see src/renderer/src/plugin-view/main.tsx). A panel and every
 * library it bundles get these, never their own copy: one React, so hooks and context work.
 */
export const PANEL_MODULES = [
  'react',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
  'react-dom',
  'react-dom/client',
  '@llamarun/ui',
  '@llamarun/plugin'
] as const

/**
 * The React panels run against. Libraries must support it (their peer range); it is part of the
 * cache key, so a Llama Run update that changes React rebuilds every panel.
 */
export const HOST_REACT_ABI = `react@${reactPackage.version}`

/** Bumped when compile options change, so old cached bundles are rebuilt. */
const COMPILER_VERSION = 2

/** Files a bundle may carry inline: images, fonts, media, 3D scenes and WebAssembly. */
const INLINE = [
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'svg', 'bmp',
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  'mp3', 'wav', 'ogg', 'm4a', 'flac', 'mp4', 'webm',
  'wasm', 'glb', 'gltf', 'bin', 'hdr', 'ktx2', 'splinecode'
]

export interface CompiledPanel {
  js: string
  css: string
}

export interface CompileOptions {
  /** Development: inline source maps with sources, for readable stack traces while authoring. */
  dev?: boolean
  /** Bumped when the plugin's files change: a compile asked for at a newer revision never joins an older one. */
  revision?: number
}

export class PanelCompileError extends Error {}

type Esbuild = typeof import('esbuild')
let esbuild: Promise<Esbuild> | null = null
const require_ = createRequire(__filename)

/**
 * esbuild's own executable for this computer, named explicitly (never looked up on PATH). The
 * installer ships the one for its own architecture in resources/esbuild (scripts/fetch-esbuild.mjs);
 * in development it's the one npm installed.
 */
export function esbuildBinary(): string {
  // The installed app (its code runs from inside app.asar).
  if (/[\\/]app\.asar[\\/]/.test(__filename)) {
    const path = join(process.resourcesPath, 'esbuild', process.platform === 'win32' ? 'esbuild.exe' : 'esbuild')
    if (!existsSync(path)) throw new Error(`no compiler at ${path}`)
    return path
  }
  return require_.resolve(`@esbuild/${process.platform}-${process.arch}/${process.platform === 'win32' ? 'esbuild.exe' : 'bin/esbuild'}`)
}

function loadEsbuild(): Promise<Esbuild> {
  esbuild ??= (async () => {
    let binary: string
    try {
      binary = esbuildBinary()
    } catch {
      throw new PanelCompileError(`Llama Run can't compile panels on this computer (${process.platform}-${process.arch}): its compiler isn't included.`)
    }
    // Read once, when esbuild loads: set it first.
    process.env.ESBUILD_BINARY_PATH = binary
    const mod = (await import('esbuild')) as Partial<Esbuild> & { default?: Esbuild }
    return (typeof mod.build === 'function' ? mod : mod.default!) as Esbuild
  })()
  esbuild.catch(() => (esbuild = null))
  return esbuild
}

function inside(folder: string, file: string): boolean {
  const rel = relative(folder, file)
  return !!rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** UNC and device paths (\\server\share, \\?\, //server): reaching one can mean the network. */
const remote = (path: string): boolean => /^[\\/]{2}/.test(path)

/** `file` after links and junctions, or null when it can't be resolved. */
function real(file: string): string | null {
  try {
    return realpathSync.native(file)
  } catch {
    return null
  }
}

const isBare = (path: string): boolean => !path.startsWith('.') && !path.startsWith('/') && !isAbsolute(path)
const packageName = (path: string): string => (path.startsWith('@') ? path.split('/').slice(0, 2) : path.split('/').slice(0, 1)).join('/')

/**
 * Bundles one panel. It may import files in the plugin folder, packages installed in the plugin's
 * own node_modules, and PANEL_MODULES. Nothing outside the plugin folder is ever read as code,
 * whatever a link, junction, tsconfig or package.json says.
 */
async function bundle(folder: string, entry: string, options: CompileOptions): Promise<{ js: string; css: string; sources: string[] }> {
  const api = await loadEsbuild()
  const root = real(folder) ?? folder
  // esbuild names every importer after the entry's path, and follows junctions but not 8.3 names
  // (C:\Users\RUNNER~1\... on GitHub's runners, or any folder given by its short name). It gets the
  // real path, as root is, or the panel's own imports look like they climb out of the plugin.
  const start = real(entry) ?? entry
  const result = await api
    .build({
      entryPoints: [start],
      absWorkingDir: root,
      bundle: true,
      write: false,
      outdir: join(root, '.llamarun-out'),
      format: 'iife',
      globalName: '__llamarunPanel',
      platform: 'browser',
      target: 'chrome130',
      jsx: 'automatic',
      minify: !options.dev,
      sourcemap: 'inline',
      sourcesContent: !!options.dev,
      metafile: true,
      logLevel: 'silent',
      // No NODE_PATH, and the plugin's tsconfig is ignored (its "paths" could point anywhere).
      nodePaths: [],
      tsconfigRaw: '{}',
      define: { 'process.env.NODE_ENV': options.dev ? '"development"' : '"production"', global: 'globalThis' },
      // Libraries written for Node often read process.env: give them an empty one.
      banner: { js: 'var process = globalThis.process || { env: {} };' },
      loader: { '.json': 'json', ...Object.fromEntries(INLINE.map((ext) => [`.${ext}`, 'dataurl' as const])) },
      plugins: [
        {
          name: 'llamarun-panel',
          setup(build) {
            build.onResolve({ filter: /.*/ }, async (args) => {
              if (args.pluginData === 'resolving') return undefined
              if ((PANEL_MODULES as readonly string[]).includes(args.path)) return { path: args.path, namespace: 'llamarun-global' }
              if (/^react(-dom)?\//.test(args.path)) {
                return {
                  errors: [
                    {
                      text: `"${args.path}" can't be used in a Llama Run panel: panels share Llama Run's React (${HOST_REACT_ABI}), which provides ${PANEL_MODULES.filter((m) => m.startsWith('react')).join(', ')}.`
                    }
                  ]
                }
              }
              if (args.kind === 'entry-point') return undefined
              // Paths are checked before esbuild looks at the disk for them: an import of an
              // absolute or network path, or one that climbs out of the plugin, is refused unseen.
              if (!isBare(args.path)) {
                const target = resolve(args.resolveDir || root, args.path)
                if (remote(args.path) || remote(target) || isAbsolute(args.path) || args.path.startsWith('/') || !inside(root, target)) {
                  return { errors: [{ text: `panels can only use files inside the plugin folder ("${args.path}")` }] }
                }
                return undefined
              }
              // A url() in a stylesheet: data: URLs and #fragments stay as they are; the web is out of reach.
              if (args.path.startsWith('data:') || args.path.startsWith('#')) return { path: args.path, external: true }
              if (/^(https?:|wss?:|ftp:)/i.test(args.path)) {
                return { errors: [{ text: `panels can't load from the network ("${args.path}"). Install the file in the plugin and import it.` }] }
              }
              const nodeOnly = {
                errors: [{ text: `"${args.path}" is part of Node.js and can't be imported in a Llama Run panel. Do that work in the plugin's Python side and reach it with call().` }]
              }
              if (args.path.startsWith('node:')) return nodeOnly
              const found = await build.resolve(args.path, { kind: args.kind, resolveDir: args.resolveDir, importer: args.importer, pluginData: 'resolving' })
              if (found.errors.length || !found.path) {
                // "events", "buffer"… are fine when a browser version is installed; otherwise they mean Node's.
                if (builtinModules.includes(args.path.split('/')[0])) return nodeOnly
                return {
                  errors: [
                    {
                      text: `"${args.path}" isn't installed in this plugin. Install it in the plugin's folder (npm install ${packageName(args.path)}) and ship its node_modules with the plugin.`
                    }
                  ]
                }
              }
              if (found.namespace === 'file' && !inside(root, real(found.path) ?? found.path)) {
                return { errors: [{ text: `"${args.path}" resolved outside the plugin folder (${found.path}). Install it in the plugin's own node_modules.` }] }
              }
              return { path: found.path, namespace: found.namespace, external: found.external, sideEffects: found.sideEffects, suffix: found.suffix }
            })
            build.onLoad({ filter: /.*/, namespace: 'llamarun-global' }, (args) => ({
              contents: `module.exports = window.__llamarun[${JSON.stringify(args.path)}]`,
              loader: 'js'
            }))
            build.onLoad({ filter: /.*/ }, (args) => {
              const path = real(args.path)
              if (!path || !inside(root, path)) {
                return { errors: [{ text: `panels can only use files inside the plugin folder (${args.path})` }] }
              }
              return undefined
            })
          }
        }
      ]
    })
    .catch((err: { errors?: { text: string; location?: { file: string; line: number; column: number } | null }[] }) => {
      const first = err.errors?.[0]
      const where = first?.location ? `${first.location.file}:${first.location.line}:${first.location.column}: ` : ''
      throw new PanelCompileError(`${where}${first?.text ?? String(err)}`)
    })
  const js = result.outputFiles.find((f) => f.path.endsWith('.js'))?.text ?? ''
  const css = result.outputFiles.find((f) => f.path.endsWith('.css'))?.text ?? ''
  const files = Object.keys(result.metafile!.inputs)
    .filter((input) => !input.includes(':'))
    .map((input) => resolve(root, input))
  // Each package's package.json decides which of its files an import gets ("main", "exports"): a
  // change there must rebuild even when the files used before are unchanged.
  const manifests = new Set<string>()
  for (const file of files) {
    const parts = file.split(/[\\/]/)
    const at = parts.lastIndexOf('node_modules')
    if (at < 0 || at + 1 >= parts.length) continue
    const depth = parts[at + 1].startsWith('@') ? at + 3 : at + 2
    manifests.add(join(parts.slice(0, depth).join(sep), 'package.json'))
  }
  return { js, css, sources: [...files, ...manifests] }
}

/** Tailwind classes that exist in the plugin's own source (not its packages), generated against the app's theme. */
async function utilities(sources: string[]): Promise<string> {
  const candidates = new Set<string>()
  for (const file of sources) {
    if (file.split(/[\\/]/).includes('node_modules') || !/\.(tsx|jsx|ts|js|mdx?|html)$/.test(file)) continue
    for (const token of readFileSync(file, 'utf8').split(/[\s"'`{}()<>;,=]+/)) {
      if (token && token.length < 120 && /^[!-]?[a-z@[]/.test(token)) candidates.add(token)
    }
  }
  const { compile } = (await import('tailwindcss')) as typeof import('tailwindcss')
  const load = async (id: string, base: string): Promise<{ path: string; base: string; content: string }> => {
    const file = id.startsWith('.') ? resolve(base, id) : require_.resolve(id.endsWith('.css') ? id : `${id}.css`)
    return { path: file, base: dirname(file), content: readFileSync(file, 'utf8') }
  }
  const compiler = await compile(
    `@import "tailwindcss/theme.css" layer(theme);\n@import "tailwindcss/utilities.css" layer(utilities);\n${themeCss}`,
    { base: __dirname, loadStylesheet: load }
  )
  return compiler.build([...candidates])
}

const inflight = new Map<string, Promise<CompiledPanel>>()

/**
 * Compiles `entry` (relative to the plugin folder) and caches the result in `cacheDir`. The cache
 * key covers every file the bundle read, the plugin's package.json and lockfile (they decide how
 * imports resolve), the host React and the compiler, so any of them changing rebuilds it.
 * Concurrent compiles of the same panel share one build.
 */
export function compilePanel(folder: string, entry: string, cacheDir: string, options: CompileOptions = {}): Promise<CompiledPanel> {
  const id = `${resolve(folder)}\u0000${entry}\u0000${cacheDir}\u0000${options.dev ? 1 : 0}\u0000${options.revision ?? 0}`
  let running = inflight.get(id)
  if (!running) {
    running = compileNow(folder, entry, cacheDir, options).finally(() => inflight.delete(id))
    inflight.set(id, running)
  }
  return running
}

async function compileNow(folder: string, entry: string, cacheDir: string, options: CompileOptions): Promise<CompiledPanel> {
  const entryPath = resolve(folder, entry)
  if (!inside(folder, entryPath)) throw new PanelCompileError(`panel file ${entry} is outside the plugin folder`)
  if (!existsSync(entryPath)) throw new PanelCompileError(`panel file ${entry} not found`)

  // Injective: different entries never share a cache file.
  const safe = `${entry.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 60)}-${createHash('sha256').update(entry).digest('hex').slice(0, 12)}${options.dev ? '-dev' : ''}`
  const manifestPath = join(cacheDir, `${safe}.sources.json`)
  if (existsSync(manifestPath)) {
    try {
      const cached = JSON.parse(readFileSync(manifestPath, 'utf8')) as { key: string; sources: string[] }
      if (cached.key === cacheKey(folder, cached.sources)) {
        return {
          js: readFileSync(join(cacheDir, `${safe}.js`), 'utf8'),
          css: readFileSync(join(cacheDir, `${safe}.css`), 'utf8')
        }
      }
    } catch {
      // stale or corrupt cache: rebuild
    }
  }

  const started = Date.now()
  const { js, css: libraryCss, sources } = await bundle(folder, entryPath, options)
  const css = `${libraryCss}\n${await utilities(sources)}`
  // A file changed while this built: the bundle may have the old text and the key the new, so
  // it isn't cached (the change brings a fresh compile).
  if (changedSince(started, [...sources, ...packageFiles(folder)])) return { js, css }
  mkdirSync(cacheDir, { recursive: true })
  // Each file lands whole (written aside, then renamed), and the key last: a crash mid-way leaves a miss, not a mix.
  const put = (name: string, text: string): void => {
    const tmp = join(cacheDir, `${name}.${process.pid}.tmp`)
    writeFileSync(tmp, text)
    renameSync(tmp, join(cacheDir, name))
  }
  put(`${safe}.js`, js)
  put(`${safe}.css`, css)
  put(`${safe}.sources.json`, JSON.stringify({ key: cacheKey(folder, sources), sources }))
  return { js, css }
}

/** The files that decide how the plugin's imports resolve. */
const packageFiles = (folder: string): string[] => [join(folder, 'package.json'), join(folder, 'package-lock.json'), join(folder, 'node_modules', '.package-lock.json')]

function changedSince(time: number, files: string[]): boolean {
  return files.some((file) => {
    try {
      return statSync(file).mtimeMs >= time
    } catch {
      return false
    }
  })
}

function cacheKey(folder: string, sources: string[]): string {
  const hash = createHash('sha256')
  hash.update(`${COMPILER_VERSION}\u0000${HOST_REACT_ABI}\u0000`)
  const files = [...sources, ...packageFiles(folder)]
  for (const file of files) {
    hash.update(file)
    try {
      const st = statSync(file)
      // Installed packages are many and rarely change: their size and time are enough. The plugin's own files are hashed.
      if (file.split(/[\\/]/).includes('node_modules')) hash.update(`${st.size}:${st.mtimeMs}`)
      else hash.update(readFileSync(file))
    } catch {
      hash.update('missing')
    }
  }
  return hash.digest('hex')
}
