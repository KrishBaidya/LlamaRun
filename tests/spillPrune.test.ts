import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import './helpers'

const { spillResult, spillRoot } = await import('../src/main/chats/spill')

const outside = mkdtempSync(join(tmpdir(), 'llamarun-outside-'))
afterAll(() => rmSync(outside, { recursive: true, force: true }))

describe('pruning saved tool results', () => {
  it('removes old results but never follows a junction out of the results folder', () => {
    const old = (Date.now() - 10 * 24 * 60 * 60 * 1000) / 1000
    // Someone's folder, with an old file in it, linked into the results folder.
    writeFileSync(join(outside, 'keep.txt'), 'not a tool result')
    utimesSync(join(outside, 'keep.txt'), old, old)
    mkdirSync(spillRoot(), { recursive: true })
    symlinkSync(outside, join(spillRoot(), 'linked'), 'junction')
    // A real chat folder with an old result.
    mkdirSync(join(spillRoot(), 'chat-1'), { recursive: true })
    writeFileSync(join(spillRoot(), 'chat-1', 'old.txt'), 'stale')
    utimesSync(join(spillRoot(), 'chat-1', 'old.txt'), old, old)

    // Saving a result prunes first.
    const out = spillResult({ content: [{ type: 'text', text: 'x'.repeat(9000) }] }, 'tool', 'chat-2')
    expect((out.content[0] as { text: string }).text).toMatch(/file_grep \(path: this file\)/)
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true)
    expect(existsSync(join(spillRoot(), 'chat-1', 'old.txt'))).toBe(false)
  })
})
