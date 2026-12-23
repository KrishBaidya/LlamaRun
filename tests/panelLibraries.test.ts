import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

vi.mock('../src/renderer/src/theme-inline.css?raw', () => ({ default: '' }))

const tmp = mkdtempSync(join(tmpdir(), 'llamarun-panel-libs-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

const write = (file: string, text: string): void => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}
const pkg = (folder: string, name: string, files: Record<string, string>, main = 'index.js'): void => {
  write(join(folder, 'node_modules', name, 'package.json'), JSON.stringify({ name, main }))
  for (const [file, text] of Object.entries(files)) write(join(folder, 'node_modules', name, file), text)
}

describe('compilePanel with npm packages', () => {
  it("bundles packages from the plugin's own node_modules, with one shared React and their CSS", async () => {
    const { compilePanel, HOST_REACT_ABI } = await import('../src/main/plugins/ui/compile')
    const folder = join(tmp, 'libs')
    pkg(folder, 'fancy-chart', {
      'index.js': `import { useState } from 'react'\nimport { createRoot } from 'react-dom/client'\nimport './chart.css'\nexport function useChart() { return [useState(1), createRoot, process.env.NODE_ENV] }\n`,
      'chart.css': '.fancy-chart { color: red; }\n'
    })
    // A copy of React in node_modules is never used: the host's is.
    pkg(folder, 'react', { 'index.js': 'module.exports = "SECOND_REACT"\n' })
    write(join(folder, 'ui', 'Chart.tsx'), `import { useChart } from 'fancy-chart'\nexport default function Chart() { useChart(); return <div className="p-2" /> }\n`)
    const out = await compilePanel(folder, 'ui/Chart.tsx', join(tmp, 'cache-libs'))
    // Production bundles are minified: window.__llamarun.react or window.__llamarun["react"].
    expect(out.js).toMatch(/window\.__llamarun(\.react\b|\["react"\])/)
    expect(out.js).toContain('window.__llamarun["react-dom/client"]')
    expect(out.js).not.toContain('SECOND_REACT')
    expect(out.js).toContain('"production"')
    expect(out.css).toContain('.fancy-chart')
    expect(out.css).toContain('.p-2')
    expect(HOST_REACT_ABI).toMatch(/^react@\d+\./)
  }, 60_000)

  it("refuses packages from outside the plugin, through junctions, React's other subpaths and missing ones", async () => {
    const { compilePanel } = await import('../src/main/plugins/ui/compile')
    const workspace = join(tmp, 'workspace')
    const folder = join(workspace, 'plugin')
    const cache = join(tmp, 'cache-ws')
    // Installed in a parent folder, not the plugin: esbuild would normally find it there.
    pkg(workspace, 'parent-lib', { 'index.js': 'export const x = 1\n' })
    write(join(folder, 'ui', 'Parent.tsx'), `import { x } from 'parent-lib'\nexport default () => <div>{x}</div>\n`)
    await expect(compilePanel(folder, 'ui/Parent.tsx', cache)).rejects.toThrow(/outside the plugin folder|isn't installed/)

    write(join(workspace, 'secret', 'package.json'), JSON.stringify({ name: 'linked', main: 'index.js' }))
    write(join(workspace, 'secret', 'index.js'), 'export const y = 2\n')
    mkdirSync(join(folder, 'node_modules'), { recursive: true })
    symlinkSync(join(workspace, 'secret'), join(folder, 'node_modules', 'linked'), 'junction')
    write(join(folder, 'ui', 'Linked.tsx'), `import { y } from 'linked'\nexport default () => <div>{y}</div>\n`)
    await expect(compilePanel(folder, 'ui/Linked.tsx', cache)).rejects.toThrow(/outside the plugin folder/)

    write(join(folder, 'ui', 'Sub.tsx'), `import x from 'react-dom/server'\nexport default () => <div>{String(x)}</div>\n`)
    await expect(compilePanel(folder, 'ui/Sub.tsx', cache)).rejects.toThrow(/share Llama Run's React/)

    write(join(folder, 'ui', 'Missing.tsx'), `import z from 'not-installed'\nexport default () => <div>{String(z)}</div>\n`)
    await expect(compilePanel(folder, 'ui/Missing.tsx', cache)).rejects.toThrow(/npm install not-installed/)

    // "events" is a Node module name, but a browser package of that name is fine.
    pkg(folder, 'events', { 'index.js': 'export const EventEmitter = "BROWSER_EVENTS"\n' })
    write(join(folder, 'ui', 'Events.tsx'), `import { EventEmitter } from 'events'\nexport default () => <div>{EventEmitter}</div>\n`)
    expect((await compilePanel(folder, 'ui/Events.tsx', cache)).js).toContain('BROWSER_EVENTS')

    // Absolute, network and climbing paths are refused before esbuild looks for them.
    for (const [i, path] of ['C:/Windows/win.ini', '//server/share/x.js', '\\\\\\\\server\\\\share\\\\x.js', '../../outside.js'].entries()) {
      write(join(folder, 'ui', `Abs${i}.tsx`), `import x from '${path}'\nexport default () => <div>{String(x)}</div>\n`)
      await expect(compilePanel(folder, `ui/Abs${i}.tsx`, cache)).rejects.toThrow(/inside the plugin folder/)
    }

    // A stylesheet's data: and #fragment urls stay as they are; web urls are refused.
    pkg(folder, 'themed', { 'index.js': "import './theme.css'\n", 'theme.css': '.bg { background: url("data:image/svg+xml,<svg/>"); mask: url(#m); }\n' })
    write(join(folder, 'ui', 'Themed.tsx'), `import 'themed'\nexport default () => <div className="bg" />\n`)
    expect((await compilePanel(folder, 'ui/Themed.tsx', cache)).css).toContain('data:image/svg+xml')
    pkg(folder, 'webfont', { 'index.js': "import './font.css'\n", 'font.css': '@font-face { font-family: X; src: url(https://example.com/x.woff2); }\n' })
    write(join(folder, 'ui', 'Web.tsx'), `import 'webfont'\nexport default () => <div />\n`)
    await expect(compilePanel(folder, 'ui/Web.tsx', cache)).rejects.toThrow(/can't load from the network/)
  }, 60_000)

  it('rebuilds when a package changes and shares concurrent compiles', async () => {
    const { compilePanel } = await import('../src/main/plugins/ui/compile')
    const folder = join(tmp, 'rebuild')
    const cache = join(tmp, 'cache-rebuild')
    pkg(folder, 'greet', { 'index.js': 'export const hi = "HELLO_ONE"\n' })
    write(join(folder, 'ui', 'P.tsx'), `import { hi } from 'greet'\nexport default () => <div>{hi}</div>\n`)
    const [a, b] = await Promise.all([compilePanel(folder, 'ui/P.tsx', cache), compilePanel(folder, 'ui/P.tsx', cache)])
    expect(a).toBe(b)
    expect(a.js).toContain('HELLO_ONE')
    // An update that points at a new file and leaves the old one as it was.
    write(join(folder, 'node_modules', 'greet', 'next.js'), 'export const hi = "HELLO_TWO"\n')
    write(join(folder, 'node_modules', 'greet', 'package.json'), JSON.stringify({ name: 'greet', main: 'next.js', version: '2.0.0' }))
    const c = await compilePanel(folder, 'ui/P.tsx', cache)
    expect(c.js).toContain('HELLO_TWO')
  }, 60_000)
})

describe('panel packages', () => {
  it('copies node_modules without links, native files or command shims', async () => {
    const { copyPackages } = await import('../src/main/plugins/panelPackages')
    const from = join(tmp, 'pkg-from')
    const to = join(tmp, 'pkg-to')
    write(join(from, 'node_modules', 'lib', 'index.js'), 'ok')
    write(join(from, 'node_modules', 'lib', 'addon.node'), 'native')
    write(join(from, 'node_modules', 'lib', 'tool.exe'), 'program')
    write(join(from, 'node_modules', '.bin', 'lib.cmd'), 'shim')
    mkdirSync(join(tmp, 'elsewhere'), { recursive: true })
    symlinkSync(join(tmp, 'elsewhere'), join(from, 'node_modules', 'escape'), 'junction')
    mkdirSync(to, { recursive: true })
    await copyPackages(from, to)
    expect(readFileSync(join(to, 'node_modules', 'lib', 'index.js'), 'utf8')).toBe('ok')
    expect(existsSync(join(to, 'node_modules', 'lib', 'addon.node'))).toBe(false)
    expect(existsSync(join(to, 'node_modules', 'lib', 'tool.exe'))).toBe(false)
    expect(existsSync(join(to, 'node_modules', '.bin'))).toBe(false)
    expect(existsSync(join(to, 'node_modules', 'escape'))).toBe(false)
  })
})

describe('openablePath', () => {
  it('opens only real paths inside the data folder, and programs only with subprocess', async () => {
    const { openablePath } = await import('../src/main/plugins/permissions')
    const data = join(tmp, 'open-data')
    const outside = join(tmp, 'open-outside')
    write(join(data, 'report.pdf'), 'x')
    write(join(data, 'run.bat'), 'x')
    write(join(outside, 'secret.txt'), 'x')
    symlinkSync(outside, join(data, 'jump'), 'junction')
    expect(typeof openablePath(join(data, 'report.pdf'), data, false, false)).toBe('string')
    expect(openablePath(join(data, 'jump', 'secret.txt'), data, false, false)).toEqual({ denied: expect.stringMatching(/data folder/) })
    expect(typeof openablePath(join(data, 'jump', 'secret.txt'), data, true, false)).toBe('string')
    expect(openablePath(join(data, 'run.bat'), data, true, false)).toEqual({ denied: expect.stringMatching(/subprocess/) })
    expect(typeof openablePath(join(data, 'run.bat'), data, false, true)).toBe('string')
    expect(openablePath(`${join(data, 'report.pdf')}:hidden`, data, true, true)).toEqual({ denied: expect.stringMatching(/data streams/) })
    expect(openablePath('\\\\server\\share\\x.txt', data, true, true)).toEqual({ denied: expect.stringMatching(/network/) })
  })

  it('opens folders and documents freely, and anything that could run only with subprocess', async () => {
    const { openablePath } = await import('../src/main/plugins/permissions')
    const data = join(tmp, 'open-kinds')
    for (const name of ['notes.md', 'tool.py', 'page.html', 'thing.unknown', join('..drafts', 'a.txt')]) write(join(data, name), 'x')
    // The data folder itself, and a child whose name starts with two dots.
    expect(typeof openablePath(data, data, false, false)).toBe('string')
    expect(typeof openablePath(join(data, '..drafts'), data, false, false)).toBe('string')
    expect(typeof openablePath(join(data, 'notes.md'), data, false, false)).toBe('string')
    // .py runs through the Python Launcher; HTML can reach the web; unknown types may be anything.
    for (const name of ['tool.py', 'page.html', 'thing.unknown']) {
      expect(openablePath(join(data, name), data, true, false)).toEqual({ denied: expect.stringMatching(/subprocess/) })
      expect(typeof openablePath(join(data, name), data, false, true)).toBe('string')
    }
  })
})

describe('openTarget', () => {
  it("opens anything an app could fetch from the internet with in the offline viewer, for a plugin without network", async () => {
    const { openTarget, opensAsDocument } = await import('../src/main/plugins/permissions')
    const data = join(tmp, 'open-targets')
    for (const name of ['report.xml', 'page.html', 'notes.md', 'table.csv', 'doc.pdf', 'photo.png', 'song.mp3', 'clip.mp4', 'readme.txt', 'list.m3u', 'tool.py', 'thing.exe'])
      write(join(data, name), 'x')
    const at = (name: string) => join(data, name)
    // What opens is the real path (8.3 names expanded, links followed), whatever form it was given in.
    const real = (path: string) => realpathSync.native(path)
    // Without network: a browser opening XML fetches its stylesheet; Excel can fetch from a CSV; a page loads what it likes.
    for (const name of ['report.xml', 'page.html', 'notes.md', 'table.csv', 'doc.pdf', 'list.m3u', 'tool.py', 'thing.exe'])
      expect(openTarget(at(name), data, [])).toEqual({ viewer: real(at(name)) })
    for (const name of ['photo.png', 'song.mp3', 'clip.mp4', 'readme.txt']) expect(openTarget(at(name), data, [])).toEqual({ app: real(at(name)) })
    expect(openTarget(data, data, [])).toEqual({ app: real(data) })
    // With network, as before: documents open in their apps, and what runs needs subprocess.
    expect(openTarget(at('report.xml'), data, ['network'])).toEqual({ app: real(at('report.xml')) })
    expect(openTarget(at('page.html'), data, ['network'])).toEqual({ denied: expect.stringMatching(/subprocess/) })
    expect(openTarget(at('page.html'), data, ['subprocess'])).toEqual({ app: real(at('page.html')) })
    // Still only inside its data folder, and never a network path.
    expect(openTarget(join(tmp, 'elsewhere.xml'), data, [])).toEqual({ denied: expect.any(String) })
    expect(openTarget('\\\\server\\share\\a.xml', data, ['filesystem'])).toEqual({ denied: expect.stringMatching(/network/) })
    // The viewer offers to open documents in their apps, never programs.
    expect(opensAsDocument(at('report.xml'))).toBe(true)
    expect(opensAsDocument(at('tool.py'))).toBe(false)
    expect(opensAsDocument(at('thing.exe'))).toBe(false)
  })

  it('shows text as text, and pages and pictures with nothing in them running', async () => {
    const { viewerType } = await import('../src/main/plugins/ui/viewer')
    for (const name of ['a.xml', 'a.md', 'a.csv', 'a.json', 'a.py', 'a.txt']) expect(viewerType(name)).toBe('text/plain; charset=utf-8')
    expect(viewerType('a.html')).toBe('text/html; charset=utf-8')
    expect(viewerType('a.SVG')).toBe('image/svg+xml')
    expect(viewerType('a.png')).toBe('image/png')
    expect(viewerType('a.pdf')).toBeNull()
    expect(viewerType('a.exe')).toBeNull()
  })
})

describe('partitionFor', () => {
  it("keeps every plugin's browser storage where released versions put it", async () => {
    vi.doMock('electron', () => ({ app: { isPackaged: false }, protocol: {}, session: {}, ipcMain: {}, Menu: {}, nativeImage: {}, nativeTheme: {}, net: {}, screen: {}, systemPreferences: {}, BrowserWindow: class {} }))
    const { partitionFor } = await import('../src/main/plugins/ui/panels')
    expect(partitionFor('notes')).toBe('persist:llamarun-plugin-notes')
    expect(partitionFor('MyNotes')).toBe('persist:llamarun-plugin-MyNotes')
    expect(partitionFor('notes.pro')).toBe('persist:llamarun-plugin-notes_pro')
    // Ids that would meet in one partition also share a data folder: they can't be installed together.
    const { pluginDataKey } = await import('../src/main/paths')
    for (const [a, b] of [['notes.pro', 'notes_pro'], ['Notes', 'notes']])
      if (partitionFor(a).toLowerCase() === partitionFor(b).toLowerCase()) expect(pluginDataKey(a)).toBe(pluginDataKey(b))
  })
})
