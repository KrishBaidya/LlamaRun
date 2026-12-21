import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '../src/shared/types'

const { readSavedTurn } = await import('../src/main/llm/cloud')
const { applySavedTurn } = await import('../src/main/chats/parts')

// What the server keeps: the turn's stream, as the app would have read it.
const WIRE = [
  { done: false, text: { type: 'reasoning-delta', text: 'Checking the tests.' } },
  { done: false, text: { type: 'text-delta', text: 'The tests ' } },
  { done: false, text: { type: 'text-delta', text: 'pass. Now the build:' } },
  { done: false, text: { type: 'tool-call', toolCallId: 'c1', toolName: 'run_command', input: { command: 'npm run build' } } },
  { done: true, text: null }
]
  .map((p) => JSON.stringify(p))
  .join('')

describe('a turn the server finished after the app closed', () => {
  it('reads as the live stream would', () => {
    expect(readSavedTurn(WIRE)).toEqual({
      text: 'The tests pass. Now the build:',
      thinking: 'Checking the tests.',
      toolCalls: [{ id: 'c1', name: 'run_command', args: { command: 'npm run build' } }]
    })
  })

  it("stops at the model's error, which the live reply would have failed with", () => {
    const wire = [{ done: false, text: { type: 'text-delta', text: 'Half' } }, { error: 'Overloaded', code: 'PROVIDER_ERROR' }, { done: false, text: { type: 'text-delta', text: ' more' } }]
      .map((p) => JSON.stringify(p))
      .join('')
    expect(readSavedTurn(wire)).toEqual({ text: 'Half', thinking: '', toolCalls: [], error: 'Overloaded' })
  })

  it("takes the place of what the reply saved of that turn, with its tool calls shown as not run", () => {
    const message: ChatMessage = {
      id: 'm',
      role: 'assistant',
      content: '',
      status: 'cancelled',
      interrupted: true,
      createdAt: 0,
      parts: [
        { type: 'text', text: 'Running the tests.' },
        { type: 'tool', id: 't0', name: 'run_command', server: 'Llama Run', args: { command: 'npm test' }, status: 'done', result: 'ok' },
        // The new turn, saved a moment before the app closed.
        { type: 'thinking', text: 'Check' },
        { type: 'text', text: 'The tests' }
      ],
      round: { id: 'r1', parts: 2, tail: 0 }
    }
    applySavedTurn(message, readSavedTurn(WIRE))
    expect(message.parts!.map((p) => p.type)).toEqual(['text', 'tool', 'thinking', 'text', 'tool'])
    expect(message.parts![3]).toEqual({ type: 'text', text: 'The tests pass. Now the build:' })
    expect(message.parts![4]).toMatchObject({ name: 'run_command', status: 'error', result: 'Tool error: Not run: Llama Run closed first.' })
    expect(message.content).toBe('Running the tests.\n\nThe tests pass. Now the build:')
  })

  it('keeps a tool call that had already run, and says so of one cut off while it ran', () => {
    const wire = [
      { done: false, text: { type: 'text-delta', text: 'Sending all three.' } },
      { done: false, text: { type: 'tool-call', toolCallId: 'toolu_01', toolName: 'send_email', input: { to: 'a' } } },
      { done: false, text: { type: 'tool-call', toolCallId: 'toolu_02', toolName: 'send_email', input: { to: 'b' } } },
      { done: false, text: { type: 'tool-call', toolCallId: 'toolu_03', toolName: 'send_email', input: { to: 'c' } } },
      { done: true, text: null }
    ]
      .map((p) => JSON.stringify(p))
      .join('')
    // As the live reply saved them: the app gives its tool parts its own ids, not the model's. The app closed
    // after the first call ran, while the second ran, before the third came in.
    const sent = randomUUID()
    const sending = randomUUID()
    const message: ChatMessage = {
      id: 'm',
      role: 'assistant',
      content: '',
      status: 'cancelled',
      interrupted: true,
      createdAt: 0,
      parts: [
        { type: 'text', text: 'Earlier.' },
        { type: 'tool', id: randomUUID(), name: 'send_email', server: 'Mail', args: { to: 'a' }, status: 'done', result: 'sent before' },
        // This turn.
        { type: 'text', text: 'Sending all three.' },
        { type: 'tool', id: sent, name: 'send_email', server: 'Mail', args: { to: 'a' }, status: 'done', result: 'sent' },
        { type: 'tool', id: sending, name: 'send_email', server: 'Mail', args: { to: 'b' }, status: 'running' }
      ],
      round: { id: 'r1', parts: 2, tail: 0 }
    }
    applySavedTurn(message, readSavedTurn(wire))
    expect(message.parts!.map((p) => p.type)).toEqual(['text', 'tool', 'text', 'tool', 'tool', 'tool'])
    // Not sent again by Continue: it ran.
    expect(message.parts![3]).toMatchObject({ id: sent, status: 'done', result: 'sent', server: 'Mail' })
    expect(message.parts![4]).toMatchObject({ id: sending, status: 'error' })
    expect((message.parts![4] as { result?: string }).result).toContain('closed while this ran')
    expect(message.parts![5]).toMatchObject({ name: 'send_email', args: { to: 'c' }, status: 'error' })
    expect((message.parts![5] as { result?: string }).result).toContain('Not run')
  })

  it("doesn't take a different call that happens to come in the same place for one that ran", () => {
    const wire = [{ done: false, text: { type: 'tool-call', toolCallId: 'toolu_09', toolName: 'send_email', input: { to: 'z' } } }, { done: true, text: null }]
      .map((p) => JSON.stringify(p))
      .join('')
    const message: ChatMessage = {
      id: 'm',
      role: 'assistant',
      content: '',
      status: 'cancelled',
      interrupted: true,
      createdAt: 0,
      parts: [{ type: 'tool', id: randomUUID(), name: 'send_email', server: 'Mail', args: { to: 'a' }, status: 'done', result: 'sent' }],
      round: { id: 'r2', parts: 0, tail: 0 }
    }
    applySavedTurn(message, readSavedTurn(wire))
    expect(message.parts).toHaveLength(1)
    expect(message.parts![0]).toMatchObject({ args: { to: 'z' }, status: 'error' })
  })
})
