import { describe, expect, it, vi } from 'vitest'
import { generateCloud, textOf, toolInputOf } from '../src/main/llm/cloud'
import type { ToolDraft } from '../src/main/llm/types'
import { draftLabel, partialArgs } from '../src/shared/toolDraft'

function streamResponse(parts: unknown[]): Response {
  return new Response(parts.map((p) => JSON.stringify(p)).join(''), { status: 200 })
}

describe('tool calls being written', () => {
  it('reads string arguments out of JSON that is still arriving', () => {
    expect(partialArgs('')).toEqual({})
    expect(partialArgs('{"pa')).toEqual({})
    expect(partialArgs('{"path": "C:\\\\Users\\\\me\\\\stud')).toEqual({ path: 'C:\\Users\\me\\stud' })
    expect(partialArgs('{"path": "a.txt", "old_string": "x\\')).toEqual({ path: 'a.txt', old_string: 'x' })
    expect(partialArgs('{"path": "a.txt", "content": "line\\nnext')).toEqual({ path: 'a.txt', content: 'line\nnext' })
    expect(partialArgs('{"path": "a.txt", "n": 3}')).toEqual({ path: 'a.txt', n: 3 })
    expect(partialArgs('{"path": "a.txt", "opts": {"path": "inner"')).toEqual({ path: 'a.txt' })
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
})
