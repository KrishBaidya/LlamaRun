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
      { done: false, text: { type: 'text-delta', text: 'Sending both.' } },
      { done: false, text: { type: 'tool-call', toolCallId: 'e1', toolName: 'send_email', input: { to: 'a' } } },
      { done: false, text: { type: 'tool-call', toolCallId: 'e2', toolName: 'send_email', input: { to: 'b' } } },
      { done: true, text: null }
    ]
      .map((p) => JSON.stringify(p))
      .join('')
    const message: ChatMessage = {
      id: 'm',
      role: 'assistant',
      content: '',
      status: 'cancelled',
      interrupted: true,
      createdAt: 0,
      parts: [
        { type: 'text', text: 'Sending both.' },
        { type: 'tool', id: 'e1', name: 'send_email', server: 'Mail', args: { to: 'a' }, status: 'done', result: 'sent' },
        { type: 'tool', id: 'e2', name: 'send_email', server: 'Mail', args: { to: 'b' }, status: 'running' }
      ],
      round: { id: 'r1', parts: 0, tail: 0 }
    }
    applySavedTurn(message, readSavedTurn(wire))
    expect(message.parts![1]).toMatchObject({ id: 'e1', status: 'done', result: 'sent', server: 'Mail' })
    expect(message.parts![2]).toMatchObject({ id: 'e2', status: 'error' })
    expect((message.parts![2] as { result?: string }).result).toContain('closed while this ran')
  })
})
