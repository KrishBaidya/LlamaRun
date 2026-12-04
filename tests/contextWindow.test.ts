import { describe, expect, it } from 'vitest'
import type { ModelInfo } from '../src/shared/types'

const { contextWindowFor, estimateParts, estimateTokens, FALLBACK_CONTEXT_TOKENS, OLLAMA_DEFAULT_MAX_CONTEXT } = await import('../src/main/chats/context')
const { contextLengthOf } = await import('../src/main/llm/ollama')

const model = (id: string, extra: Partial<ModelInfo> = {}): ModelInfo => ({ id, name: id, provider: 'gemini', cloud: true, ...extra })
const prefs = { modelContext: {}, autoCompactPercent: 80 }

describe('context window per model', () => {
  it('gives each model its own window, even from the same provider', () => {
    expect(contextWindowFor('flash', model('flash', { contextWindow: 1_048_576 }), prefs)).toMatchObject({ tokens: 1_048_576, source: 'model' })
    expect(contextWindowFor('mini', model('mini', { contextWindow: 128_000 }), prefs)).toMatchObject({ tokens: 128_000, source: 'model' })
  })

  it("uses the user's override for that model only, with its own compact threshold", () => {
    const p = { autoCompactPercent: 80, modelContext: { mini: { contextTokens: 64_000, compactAtPercent: 70 } } }
    expect(contextWindowFor('mini', model('mini', { contextWindow: 128_000 }), p)).toEqual({
      model: 'mini',
      tokens: 64_000,
      source: 'override',
      reported: 128_000,
      compactAtPercent: 70
    })
    expect(contextWindowFor('flash', model('flash', { contextWindow: 1_048_576 }), p).compactAtPercent).toBe(80)
  })

  it('caps big Ollama windows by default and falls back when a model reports nothing', () => {
    const local = model('qwen3:8b', { provider: 'ollama', cloud: false, contextWindow: 131_072 })
    expect(contextWindowFor(local.id, local, prefs)).toMatchObject({ tokens: OLLAMA_DEFAULT_MAX_CONTEXT, reported: 131_072 })
    expect(contextWindowFor('mystery', undefined, prefs)).toMatchObject({ tokens: FALLBACK_CONTEXT_TOKENS, source: 'fallback' })
  })

  it("reads an Ollama model's context_length from its model info", () => {
    expect(contextLengthOf({ 'general.architecture': 'qwen3', 'qwen3.context_length': 40960 })).toBe(40960)
    expect(contextLengthOf(new Map([['llama.context_length', 8192]]))).toBe(8192)
    expect(contextLengthOf(undefined)).toBeUndefined()
  })
})

describe('token estimate', () => {
  it('counts images at a flat cost on top of text', () => {
    const plain = estimateTokens([{ role: 'user', content: 'x'.repeat(400) }])
    expect(plain).toBe(104)
    expect(estimateTokens([{ role: 'user', content: 'x'.repeat(400), images: [{ data: '', mediaType: 'image/png' }] }])).toBe(plain + 1000)
  })

  it('splits the estimate into conversation, instructions and tools, counting tools as they are sent', () => {
    const noisy = {
      name: 'place_part',
      server: 'kicad',
      description: ['  Place a part.', '', '    On the board.  '].join(String.fromCharCode(10)),
      // Schema noise like titles and $schema is stripped before sending, so it isn't counted.
      inputSchema: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', title: 'PlacePart', properties: { ref: { type: 'string', title: 'Ref' } } }
    }
    const parts = estimateParts([{ role: 'user', content: 'x'.repeat(400) }], 'y'.repeat(40), [noisy])
    expect(parts.conversation).toBe(104)
    expect(parts.instructions).toBe(10)
    expect(parts.toolCount).toBe(1)
    const description = ['Place a part.', 'On the board.'].join(String.fromCharCode(10))
    const sent = JSON.stringify([{ name: 'place_part', description, parameters: { type: 'object', properties: { ref: { type: 'string' } } } }])
    expect(parts.tools).toBe(Math.ceil(sent.length / 4))
    expect(estimateTokens([{ role: 'user', content: 'x'.repeat(400) }], 'y'.repeat(40), [noisy])).toBe(parts.conversation + parts.instructions + parts.tools)
  })
})
