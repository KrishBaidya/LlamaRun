import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
    expect(out.js).toContain('window.__llamarun["react"]')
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
    copyPackages(from, to)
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
})

describe('partitionFor', () => {
  it('gives every plugin id its own browser storage, and keeps plain ids where they were', async () => {
    vi.doMock('electron', () => ({ app: { isPackaged: false }, protocol: {}, session: {}, ipcMain: {}, Menu: {}, nativeImage: {}, nativeTheme: {}, net: {}, screen: {}, systemPreferences: {}, BrowserWindow: class {} }))
    const { partitionFor } = await import('../src/main/plugins/ui/panels')
    expect(partitionFor('notes')).toBe('persist:llamarun-plugin-notes')
    expect(partitionFor('notes.pro')).not.toBe(partitionFor('notes_pro'))
    expect(partitionFor('notes.pro')).toMatch(/^persist:llamarun-plugin~[0-9a-f]{32}$/)
  })
})
