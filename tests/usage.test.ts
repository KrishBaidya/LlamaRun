import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { userData } from './helpers'

const { describeAccount, describeDays, describeUsage, usageStore } = await import('../src/main/usage')
const { usageOf } = await import('../src/main/llm/cloud')

describe('usage counting', () => {
  it("reads the server's usage parts", () => {
    expect(usageOf({ done: false, text: { type: 'usage', inputTokens: 900, outputTokens: 40, cachedInputTokens: 800, reasoningTokens: 12 } } as never)).toEqual({
      inputTokens: 900,
      outputTokens: 40,
      cachedInputTokens: 800,
      reasoningTokens: 12
    })
    expect(usageOf({ done: false, text: { type: 'text-delta', text: 'hi' } } as never)).toBeNull()
  })

  it('adds up per chat and per day and model, and forgets deleted chats', () => {
    const day = new Date(2026, 10, 18, 12).getTime()
    usageStore.record('c1', 'gemini-a', { inputTokens: 1000, outputTokens: 50, cachedInputTokens: 600 }, day)
    usageStore.record('c1', 'gemini-a', { inputTokens: 1200, outputTokens: 70 }, day)
    usageStore.record('c2', 'gemma4', { inputTokens: 300, outputTokens: 30 }, day)
    usageStore.record('c2', 'gemma4', { inputTokens: 0, outputTokens: 0 }, day)
    expect(usageStore.forChat('c1')).toEqual({ inputTokens: 2200, outputTokens: 120, cachedInputTokens: 600, reasoningTokens: 0, requests: 2 })
    const days = usageStore.days(30, day)
    expect(days).toHaveLength(1)
    expect(days[0].models['gemma4'].requests).toBe(1)
    expect(describeUsage(usageStore.forChat('c1'))).toBe('This chat: 2.2k tokens in (600 read from the cache), 120 out, over 2 requests.')
    expect(describeDays(days)).toContain('- gemini-a: 2.2k in, 120 out, 2 requests')
    usageStore.forgetChat('c1')
    expect(usageStore.forChat('c1')).toBeUndefined()
    usageStore.flush()
    expect(JSON.parse(readFileSync(join(userData, 'usage.json'), 'utf8')).days['2026-11-18'].gemma4.inputTokens).toBe(300)
  })
})

describe('usage across the account', () => {
  it('lists what the account used on every device, per model, for /usage', () => {
    expect(describeAccount([{ model: 'gemini-4-neon', in: 26_000_000, out: 169_000, cached: 0, thinking: 0, requests: 193 }])).toBe(
      'Cloud models on all your devices, last 30 days:\n- gemini-4-neon: 26.0M in, 169.0k out, 193 requests'
    )
    expect(describeAccount([])).toBe('')
  })

  it('sends a plugin’s source with its cloud requests, so the account’s usage shows which plugin asked', async () => {
    const { vi } = await import('vitest')
    const { generateCloud } = await import('../src/main/llm/cloud')
    const bodies: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => (bodies.push(JSON.parse(String(init.body))), new Response(JSON.stringify({ text: { type: 'text-delta', text: 'ok' } }) + JSON.stringify({ done: 'True' })))))
    await generateCloud('hi', { model: 'm', token: 't', source: 'plugin:notes' })
    vi.unstubAllGlobals()
    expect(bodies[0].source).toBe('plugin:notes')
  })
})
