import { describe, expect, it } from 'vitest'
import type { ChatAttachment } from '../src/shared/types'
import { msg } from './helpers'

const { historyFor } = await import('../src/main/chats/service')
const { titleFrom } = await import('../src/main/chats/store')
const { documentBlock } = await import('../src/main/attachments/read')

describe('historyFor', () => {
  it('sends plugin-rewritten prompts and skips failed or cancelled replies', () => {
    const history = historyFor([
      msg('user', '/summarize x', { prompt: 'Summarize: x' }),
      msg('assistant', 'summary'),
      msg('user', '/skip'),
      msg('assistant', '', { status: 'cancelled', note: 'Cancelled by Prompt Logger' }),
      msg('user', 'next'),
      msg('assistant', 'partial', { status: 'error', error: 'boom' }),
      msg('user', 'again')
    ])
    expect(history).toEqual([
      { role: 'user', content: 'Summarize: x' },
      { role: 'assistant', content: 'summary' },
      { role: 'user', content: '/skip' },
      { role: 'user', content: 'next' },
      { role: 'user', content: 'again' }
    ])
  })

  it('keeps a reply the app closed on, so Continue carries on from it', () => {
    const history = historyFor([msg('user', 'build it'), msg('assistant', 'Made the folder', { status: 'cancelled', interrupted: true }), msg('user', 'Continue')])
    expect(history.map((m) => m.content)).toEqual(['build it', 'Made the folder', 'Continue'])
  })
})

describe('titleFrom', () => {
  it('uses the first line, collapsed and truncated', () => {
    expect(titleFrom('  hello   world \nsecond line')).toBe('hello world')
    expect(titleFrom('x'.repeat(80))).toHaveLength(60)
    expect(titleFrom('   ')).toBe('New chat')
  })
})

describe('attachments in history', () => {
  it('adds documents as text and passes images separately', () => {
    const doc: ChatAttachment = { id: 'd', kind: 'document', name: 'notes.pdf', mimeType: 'application/pdf', size: 1, text: 'Hello', pages: 2 }
    const image: ChatAttachment = { id: 'i', kind: 'image', name: 'a.png', mimeType: 'image/png', size: 1, dataUrl: 'data:image/png;base64,QUJD' }
    const [turn] = historyFor([msg('user', 'Summarise', { attachments: [doc, image] })])
    expect(turn.content).toBe(`Summarise\n\n${documentBlock(doc)}`)
    expect(turn.content).toContain('<document name="notes.pdf" pages="2">')
    expect(turn.images).toEqual([{ data: 'QUJD', mediaType: 'image/png' }])
    // An image on its own still makes a valid turn.
    expect(historyFor([msg('user', '', { attachments: [image] })])[0].content).toBe('See the attached image.')
  })
})
