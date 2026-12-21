import { describe, expect, it, vi } from 'vitest'
import { generateCloud, textOf, toolInputOf } from '../src/main/llm/cloud'
import type { ToolDraft } from '../src/main/llm/types'
import { DraftArgs, LABEL_KEYS, draftLabel } from '../src/shared/toolDraft'

function streamResponse(parts: unknown[]): Response {
  return new Response(parts.map((p) => JSON.stringify(p)).join(''), { status: 200 })
}

/** What DraftArgs keeps of this JSON text, read in pieces of `size` characters. */
function read(text: string, size = Infinity, keep?: ReadonlySet<string>): Record<string, string> {
  const args = new DraftArgs(keep)
  for (let i = 0; i < text.length; i += size) args.push(text.slice(i, i + size))
  return args.values
}

describe('tool calls being written', () => {
  it('reads string arguments out of JSON that is still arriving', () => {
    expect(read('')).toEqual({})
    expect(read('{"pa')).toEqual({})
    expect(read('{"path": "C:\\\\Users\\\\me\\\\stud')).toEqual({ path: 'C:\\Users\\me\\stud' })
    expect(read('{"path": "a.txt", "old_string": "x\\')).toEqual({ path: 'a.txt', old_string: 'x' })
    expect(read('{"path": "a.txt", "content": "line\\nnext')).toEqual({ path: 'a.txt', content: 'line\nnext' })
    // Only top-level strings: numbers and nested values are skipped.
    expect(read('{"path": "a.txt", "n": 3, "mode": "w"}')).toEqual({ path: 'a.txt', mode: 'w' })
    expect(read('{"path": "a.txt", "opts": {"path": "inner"')).toEqual({ path: 'a.txt' })
    expect(read('{"opts": {"path": "inner", "list": ["a", {"b": "c"}]}, "path": "outer"}')).toEqual({ path: 'outer' })
  })

  it('reads the same however the text is cut into pieces', () => {
    const args = { path: 'C:\\Users\\me\\café "draft".txt', content: 'line\nnext\ttab \u2713 \ud83d\ude00 end', n: 3, opts: { path: 'x' } }
    const text = JSON.stringify(args)
    for (const size of [1, 2, 3, 5, 7, 64]) expect(read(text, size)).toEqual({ path: args.path, content: args.content })
    expect(read('{"path": "caf\\u00e9.txt"}', 1)).toEqual({ path: 'café.txt' })
  })

  it('keeps only what the label needs, and says when that changed', () => {
    expect(read('{"content": "big", "path": "a.txt"}', Infinity, LABEL_KEYS)).toEqual({ path: 'a.txt' })
    const args = new DraftArgs(LABEL_KEYS)
    expect(args.push('{"content": "')).toBe(false)
    expect(args.push('x'.repeat(1000))).toBe(false)
    expect(args.push('", "path": "a')).toBe(true)
    expect(args.push('.txt"}')).toBe(true)
    expect(args.values).toEqual({ path: 'a.txt' })
  })

  it('says what the call is about to do', () => {
    expect(draftLabel('edit_file', { path: 'C:\\x\\composer-studio\\studio.py' })).toBe('Editing studio.py')
    expect(draftLabel('write_file', { path: 'notes/example.txt' })).toBe('Writing example.txt')
    expect(draftLabel('edit_file', {})).toBe('Editing')
    expect(draftLabel('file_grep', { pattern: 'text button', path: 'composer-studio' })).toBe('Searching for text button')
    expect(draftLabel('plugin_source', { plugin: 'Composer Studio' })).toBe('Reading Composer Studio')
    expect(draftLabel('run_code', { code: 'print(1)' })).toBe('Writing code')
    expect(draftLabel('create_issue', {}, 'github')).toBe('Preparing github › create_issue')
  })

  it('reads the AI SDK tool-input events, and nothing else', () => {
    expect(toolInputOf({ text: { type: 'tool-input-start', id: 'c1', toolName: 'edit_file' } })).toEqual({ id: 'c1', name: 'edit_file', delta: '' })
    expect(toolInputOf({ text: { type: 'tool-input-delta', id: 'c1', delta: '{"pa' } })).toEqual({ id: 'c1', name: undefined, delta: '{"pa' })
    expect(toolInputOf({ text: { type: 'tool-call-streaming-start', toolCallId: 'c2', toolName: 'read_file' } })).toEqual({ id: 'c2', name: 'read_file', delta: '' })
    expect(toolInputOf({ text: { type: 'tool-call-delta', toolCallId: 'c2', argsTextDelta: '{}' } })).toEqual({ id: 'c2', name: undefined, delta: '{}' })
    expect(toolInputOf({ text: { type: 'text-delta', id: 'c1', text: 'hi' } })).toBeNull()
    // A tool's argument text is never mistaken for reply text.
    expect(textOf({ text: { type: 'tool-input-delta', id: 'c1', delta: 'x' } })).toBe('')
  })

  it('reports the call as its arguments stream in', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        streamResponse([
          { text: { type: 'text-delta', text: 'Fixing it.' } },
          { text: { type: 'tool-input-start', id: 'c1', toolName: 'edit_file' } },
          { text: { type: 'tool-input-delta', id: 'c1', delta: '{"path": "comp' } },
          { text: { type: 'tool-input-delta', id: 'c1', delta: 'oser/studio.py", "old_string": "a' } },
          { done: 'True' }
        ])
      )
    )
    const drafts: ToolDraft[] = []
    const out = await generateCloud('Hello', { model: 'gemini-3.8-flash', token: 't', onToolDraft: (d) => drafts.push(d) })
    vi.unstubAllGlobals()
    expect(out).toBe('Fixing it.')
    expect(drafts.map((d) => draftLabel(d.name, d.args))).toEqual(['Editing', 'Editing comp', 'Editing studio.py'])
  })

  it('reads a whole file in an argument once, however many pieces it comes in', async () => {
    // 5 MB in 1,000-character pieces, the path last: each piece was read again from the start before.
    const content = 'x'.repeat(5_000_000)
    const pieces = (JSON.stringify({ content, path: 'big.txt' }).match(/[\s\S]{1,1000}/g) ?? []).map((delta) => ({ text: { type: 'tool-input-delta', id: 'c1', delta } }))
    vi.stubGlobal('fetch', vi.fn(async () => streamResponse([{ text: { type: 'tool-input-start', id: 'c1', toolName: 'write_file' } }, ...pieces, { done: 'True' }])))
    const drafts: ToolDraft[] = []
    const started = performance.now()
    await generateCloud('Hello', { model: 'gemini-3.8-flash', token: 't', onToolDraft: (d) => drafts.push(d) })
    const took = performance.now() - started
    vi.unstubAllGlobals()
    // Told when it starts and as the path arrives, not for every piece of the file.
    expect(drafts.map((d) => draftLabel(d.name, d.args))).toEqual(['Writing', 'Writing big.txt'])
    expect(took).toBeLessThan(5_000)
  })
})
