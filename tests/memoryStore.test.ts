import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { tempDir } from './helpers'

const { MemoryStore } = await import('../src/main/memory/store')

describe('memory store', () => {
  it('adds, dedupes, updates and forgets facts, and persists them', () => {
    const file = join(tempDir('memory'), 'memory.json')
    const store = new MemoryStore(() => file)
    const a = store.add('Prefers  metric units', 'model')
    expect(a.text).toBe('Prefers metric units')
    expect(store.add('prefers metric units', 'user').id).toBe(a.id)
    store.update(a.id, 'Prefers imperial units', 'user')
    expect(new MemoryStore(() => file).list()).toMatchObject([{ id: a.id, text: 'Prefers imperial units', source: 'user' }])
    expect(store.remove(a.id)).toBe(true)
    expect(store.remove(a.id)).toBe(false)
    expect(() => store.add('   ', 'user')).toThrow()
    expect(() => store.add('x'.repeat(501), 'user')).toThrow()
  })
})
