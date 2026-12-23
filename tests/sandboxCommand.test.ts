import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { userData } from './helpers'

const { encodeCommand, prepareSandbox, spawnSandboxed } = await import('../src/main/assistant/sandbox')

const run = async (command: string, cwd: string, writable: string[]): Promise<{ code: number | null; out: string }> => {
  await prepareSandbox(writable)
  return new Promise((done) => {
    const p = spawnSandboxed(command, cwd, process.env)
    let out = ''
    p.stdout?.on('data', (d) => (out += d))
    p.stderr?.on('data', (d) => (out += d))
    p.on('close', (code) => done({ code, out }))
  })
}

describe('sandboxed command encoding', () => {
  it('encodes commands for -EncodedCommand', () => {
    expect(Buffer.from(encodeCommand('echo "a & b" | x'), 'base64').toString('utf16le')).toBe('echo "a & b" | x')
  })

  it.runIf(process.platform === 'win32')('writes in allowed folders only, and keeps working otherwise', async () => {
    const allowed = join(userData, 'project')
    const other = join(userData, 'elsewhere')
    mkdirSync(allowed)
    mkdirSync(other)
    const { out } = await run(
      `Set-Content -Path '${join(allowed, 'ok.txt')}' -Value 1; try { Set-Content -Path '${join(other, 'bad.txt')}' -Value 1 -ErrorAction Stop; 'WROTE' } catch { 'DENIED' }; "sum=$(2+2)"`,
      allowed,
      [allowed]
    )
    expect(existsSync(join(allowed, 'ok.txt'))).toBe(true)
    expect(existsSync(join(other, 'bad.txt'))).toBe(false)
    expect(out).toContain('DENIED')
    expect(out).toContain('sum=4')
  }, 60_000)
})
