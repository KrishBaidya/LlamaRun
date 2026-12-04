import { describe, expect, it } from 'vitest'
import { wentToCloud } from '../src/shared/chatSync'
import type { ChatMessage } from '../src/shared/types'

const cloud = (model: string): boolean => model.startsWith('cloud/')
const reply = (m: Partial<ChatMessage>): ChatMessage => ({ id: 'a', role: 'assistant', content: '', status: 'done', model: 'cloud/big', createdAt: 0, ...m }) as ChatMessage

describe('which chats count as already sent to a cloud model', () => {
  // A local chat switched to a cloud model for one offline attempt was then uploaded whole.
  it('never counts a cloud attempt the server didn’t take', () => {
    expect(wentToCloud(reply({ status: 'error', error: 'Could not reach LlamaRun server: offline' }), cloud)).toBe(false)
    expect(wentToCloud(reply({ status: 'error', error: 'Plan required', errorCode: 'PLAN_REQUIRED' }), cloud)).toBe(false)
    expect(wentToCloud(reply({ status: 'cancelled', note: 'Cancelled by a hook' }), cloud)).toBe(false)
  })

  it('counts a request the server took, even if the reply then failed', () => {
    expect(wentToCloud(reply({ status: 'error', error: 'stream broke', reachedCloud: true }), cloud)).toBe(true)
    expect(wentToCloud(reply({ content: 'Hello', reachedCloud: true }), cloud)).toBe(true)
  })

  it('counts an older reply only if the cloud model wrote something, and never a local model', () => {
    expect(wentToCloud(reply({ content: 'Hello' }), cloud)).toBe(true)
    expect(wentToCloud(reply({ status: 'error', error: 'broke', parts: [{ type: 'text', text: 'Half' }] }), cloud)).toBe(true)
    expect(wentToCloud(reply({ model: 'llama3', content: 'Hello', reachedCloud: true }), cloud)).toBe(false)
  })
})

describe('what the Sync buttons say', () => {
  // Clicking Sync offline (or mid-reply) said the chat was synced.
  it('says synced only for chats the account has, and why the rest wait', async () => {
    const { syncOutcome } = await import('../src/shared/syncOutcome')
    expect(syncOutcome({ state: 'idle', requested: { synced: 1, waiting: 0, tooLarge: 0 } })).toEqual({ ok: true, message: 'Chat synced to your account' })
    expect(syncOutcome({ state: 'error', error: 'Could not reach LlamaRun server', requested: { synced: 0, waiting: 1, tooLarge: 0 } })).toEqual({
      ok: false,
      message: 'Not synced yet: Could not reach LlamaRun server; it’ll sync on its own once it can'
    })
    expect(syncOutcome({ state: 'idle', requested: { synced: 2, waiting: 0, tooLarge: 1 } }).message).toBe('2 chats synced · 1 chat too large to sync')
  })
})
