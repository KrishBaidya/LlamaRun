import { describe, expect, it, vi } from 'vitest'

/**
 * A mapped network drive: Z:\ is \\server\share, Z:\proj exists, and Z:\other is a link to another computer.
 * Windows resolves Z: paths to the share (realpathSync.native), so they are faked here; everything else is real.
 */
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  const existing = ['z:\\', 'z:\\proj', 'z:\\other']
  const onZ = (p: string): boolean => /^z:/i.test(String(p))
  const native = (p: string): string => {
    if (!onZ(p)) return fs.realpathSync.native(p)
    const lower = String(p).toLowerCase().replace(/\\$/, '') || 'z:'
    if (lower === 'z:\\other' || lower.startsWith('z:\\other\\')) return `\\\\other\\share${String(p).slice(8)}`
    return `\\\\server\\share${String(p).slice(2)}`.replace(/\\$/, '')
  }
  const lstatSync = ((p: string, options?: { throwIfNoEntry?: boolean }) => {
    if (!onZ(p)) return fs.lstatSync(p, options)
    const key = String(p).toLowerCase()
    return existing.includes(key) || existing.includes(`${key}\\`) ? ({} as never) : undefined
  }) as typeof fs.lstatSync
  return { ...fs, default: { ...fs, lstatSync }, lstatSync, realpathSync: Object.assign((p: string) => native(p), { native }) }
})

const { isInside, realPath } = await import('../src/main/paths')

describe.runIf(process.platform === 'win32')('mapped network drives', () => {
  it('count as local while a path stays on the drive', () => {
    expect(realPath('Z:\\proj\\notes.txt')).toBe('\\\\server\\share\\proj\\notes.txt')
    // A chat folder on Z: works: both sides are compared resolved.
    expect(isInside('Z:\\proj\\notes.txt', 'Z:\\proj')).toBe(true)
    expect(isInside('Z:\\proj\\new\\deeper.txt', 'Z:\\proj')).toBe(true)
    expect(isInside('Z:\\elsewhere.txt', 'Z:\\proj')).toBe(false)
  })

  it('still ask when written as a network path, or when a link leads to another computer', () => {
    expect(realPath('\\\\server\\share\\proj\\notes.txt')).toBeNull()
    expect(realPath('Z:\\other\\x.txt')).toBeNull()
    expect(isInside('Z:\\other\\x.txt', 'Z:\\')).toBe(false)
  })
})
