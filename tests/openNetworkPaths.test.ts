import { describe, expect, it, vi } from 'vitest'

// Z: is a drive mapped to \\nas\share; C:\data\link is a symlink to \\evil\share.
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  const map = (p: string): string => {
    const s = p.replace(/\//g, '\\')
    if (/^z:/i.test(s)) return `\\\\nas\\share${s.slice(2).replace(/\\$/, '')}`
    if (/^c:\\data\\link(\\|$)/i.test(s)) return `\\\\evil\\share${s.slice('c:\\data\\link'.length)}`
    if (/^c:\\data(\\|$)/i.test(s)) return s
    return fs.realpathSync.native(p)
  }
  const realpathSync = Object.assign((p: string) => map(p), { native: (p: string) => map(p) })
  const statSync = (p: string): { isDirectory: () => boolean } =>
    /^\\\\(nas|evil)\\/i.test(p) || /^c:\\data/i.test(p) ? { isDirectory: () => /(\\share|\\data)$/i.test(p) } : fs.statSync(p)
  return { ...fs, realpathSync, statSync, default: { ...fs, realpathSync, statSync } }
})

describe('network paths when a plugin opens a file', () => {
  it('treats a mapped drive as local, and refuses a link that leads to a share', async () => {
    const { openablePath, openTarget } = await import('../src/main/plugins/permissions')
    // A mapped drive is a connection the user made: it opens like a local file (outside the data folder, so with filesystem).
    expect(openablePath('Z:\\docs\\report.pdf', 'C:\\data', true, false)).toBe('\\\\nas\\share\\docs\\report.pdf')
    expect(openTarget('Z:\\docs\\photo.png', 'C:\\data', ['filesystem'])).toEqual({ app: '\\\\nas\\share\\docs\\photo.png' })
    // A link to a share makes Windows contact that host, sign-in included, like a UNC path.
    expect(openablePath('C:\\data\\link\\report.pdf', 'C:\\data', true, true)).toEqual({ denied: expect.stringMatching(/network/) })
    expect(openTarget('C:\\data\\link\\photo.png', 'C:\\data', ['filesystem', 'network'])).toEqual({ denied: expect.stringMatching(/network/) })
    // Written as UNC, as before.
    expect(openablePath('\\\\server\\share\\x.txt', 'C:\\data', true, true)).toEqual({ denied: expect.stringMatching(/network/) })
  })
})
