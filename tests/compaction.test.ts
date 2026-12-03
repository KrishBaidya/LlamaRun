import { describe, expect, it } from 'vitest'
import { msg } from './helpers'

const { historyFor } = await import('../src/main/chats/service')
const { splitForCompaction, transcriptOf, SUMMARY_INTRO } = await import('../src/main/chats/compact')

describe('compaction', () => {
  const chat = [
    msg('user', 'I am planning a trip to Goa'),
    msg('assistant', 'Great! When?'),
    msg('user', 'In December, budget 40k'),
    msg('assistant', 'Noted.'),
    msg('user', 'Find hotels'),
    msg('assistant', 'Here are three hotels…')
  ]

  it('summarises everything before the last N user turns', () => {
    const split = splitForCompaction(chat, 2)!
    expect(split.older.map((m) => m.content)).toEqual(['I am planning a trip to Goa', 'Great! When?'])
    expect(split.kept[0].content).toBe('In December, budget 40k')
    expect(splitForCompaction(chat, 3)).toBeNull()
  })

  it('shows the model the summary and only what came after it', () => {
    const compaction = { summary: 'Trip to Goa.', throughMessageId: chat[1].id, createdAt: 0, tokensBefore: 0, tokensAfter: 0 }
    const history = historyFor(chat, compaction)
    expect(history[0]).toEqual({ role: 'user', content: `${SUMMARY_INTRO}\n\nTrip to Goa.` })
    expect(history[1].role).toBe('assistant')
    expect(history.slice(2).map((m) => m.content)).toEqual(['In December, budget 40k', 'Noted.', 'Find hotels', 'Here are three hotels…'])
    // A second compaction only covers messages after the first one.
    expect(splitForCompaction(chat, 1, compaction)!.older.map((m) => m.content)).toEqual(['In December, budget 40k', 'Noted.'])
  })

  it('keeps the newest part of a transcript that is too long, after the earlier summary', () => {
    const text = transcriptOf([msg('user', 'a'.repeat(50)), msg('assistant', 'the end')], 'Before.', 30)
    expect(text.startsWith('Earlier summary:\nBefore.')).toBe(true)
    expect(text).toContain('the end')
    expect(text).toContain('[…earlier part cut…]')
  })

  // A large manual compaction kept only the newest part of what it covered, so the start was lost unread.
  it('splits a stretch too long for one request into parts, oldest first, losing none of it', async () => {
    const { transcriptChunks } = await import('../src/main/chats/compact')
    const messages = ['one', 'two', 'three', 'four'].map((w) => msg('user', w.repeat(10)))
    const parts = transcriptChunks(messages, 70)
    expect(parts.length).toBeGreaterThan(1)
    expect(parts.flat()).toEqual(messages)
  })

  // Only the transcript was budgeted: with a long summary and instructions added, a full part went over.
  it('keeps each whole request (summary so far, instructions and part) within the budget, covering every message', async () => {
    const { nextCompactionRequest } = await import('../src/main/chats/compact')
    const messages = Array.from({ length: 30 }, (_, i) => msg(i % 2 ? 'assistant' : 'user', `message ${i} `.repeat(40)))
    const summary = 'Summary so far. '.repeat(300)
    const max = 8000
    const seen: number[] = []
    for (let from = 0; from < messages.length; ) {
      const { end, request } = nextCompactionRequest(messages, from, summary, 'Focus on the numbers', max)
      expect(request.length).toBeLessThanOrEqual(max)
      expect(end).toBeGreaterThan(from)
      for (let i = from; i < end; i++) seen.push(i)
      from = end
    }
    expect(seen).toEqual(messages.map((_, i) => i))
  })
})
