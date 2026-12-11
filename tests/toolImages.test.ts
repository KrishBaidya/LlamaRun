import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '../src/shared/types'
import { withoutImageMarks } from '../src/shared/text'

const userData = mkdtempSync(join(tmpdir(), 'llamarun-toolimages-'))

/** A fake decoded image: big ones get scaled down and come back as JPEG. */
const fake = vi.hoisted(() => ({ width: 800, height: 600 }))
vi.mock('electron', () => {
  const image = (width: number, height: number): unknown => ({
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    resize: ({ width: w, height: h }: { width: number; height: number }) => image(w, h),
    toJPEG: () => Buffer.from('jpeg')
  })
  return {
    app: { getPath: () => userData, isPackaged: false, getAppPath: () => '.', getVersion: () => '0' },
    nativeImage: { createFromBuffer: () => image(fake.width, fake.height) }
  }
})

const { keepToolImages, pruneToolImages, removeToolImages, toolImageData, toolImageIds } = await import('../src/main/chats/toolImages')

afterAll(() => rmSync(userData, { recursive: true, force: true }))

const png = Buffer.from('small png').toString('base64')
const folder = join(userData, 'Tool images')

describe('tool images', () => {
  it('keeps small images as sent and scales big ones down', () => {
    fake.width = 800
    fake.height = 600
    const [small] = keepToolImages({ content: [{ type: 'text', text: 'ok' }, { type: 'image', data: png, mimeType: 'image/png' }] })
    expect(small).toEqual({ id: expect.any(String), width: 800, height: 600 })
    expect(toolImageData(small.id)).toBe(`data:image/png;base64,${png}`)

    fake.width = 3200
    fake.height = 1600
    const [big] = keepToolImages({ content: [{ type: 'image', data: png, mimeType: 'image/png' }] })
    expect(big).toMatchObject({ width: 1600, height: 800 })
    expect(toolImageData(big.id)).toBe(`data:image/jpeg;base64,${Buffer.from('jpeg').toString('base64')}`)
  })

  it('keeps at most four per call and nothing for text-only results', () => {
    fake.width = 100
    fake.height = 100
    const many = Array.from({ length: 6 }, () => ({ type: 'image', data: png, mimeType: 'image/png' }))
    expect(keepToolImages({ content: many })).toHaveLength(4)
    expect(keepToolImages({ content: [{ type: 'text', text: 'hi' }] })).toEqual([])
    expect(keepToolImages(null)).toEqual([])
  })

  it('reads only plain ids', () => {
    expect(toolImageData('../chats/x')).toBeNull()
    expect(toolImageData('missing')).toBeNull()
  })

  it('finds the images a chat refers to, edited versions included, and deletes the unused ones', () => {
    const [a, b] = keepToolImages({ content: [{ type: 'image', data: png, mimeType: 'image/png' }, { type: 'image', data: png, mimeType: 'image/png' }] })
    const tool = (id: string) => ({ type: 'tool' as const, id: 't', name: 'shot', server: 's', status: 'done' as const, images: [{ id, width: 1, height: 1 }] })
    const messages: ChatMessage[] = [
      {
        id: 'u',
        role: 'user',
        content: 'hi',
        status: 'done',
        createdAt: 0,
        versions: [{ content: 'old', createdAt: 0, tail: [{ id: 'm0', role: 'assistant', content: '', status: 'done', createdAt: 0, parts: [tool(b.id)] }] }]
      } as ChatMessage,
      { id: 'm', role: 'assistant', content: '', status: 'done', createdAt: 0, parts: [tool(a.id)] }
    ]
    expect(toolImageIds(messages)).toEqual(new Set([a.id, b.id]))
    removeToolImages([a.id, b.id], new Set([b.id]))
    expect(toolImageData(a.id)).toBeNull()
    expect(toolImageData(b.id)).not.toBeNull()
  })

  it('prunes images no chat uses once they are a day old', () => {
    const [old, recent, used] = keepToolImages({ content: Array.from({ length: 3 }, () => ({ type: 'image', data: png, mimeType: 'image/png' })) })
    const dayAndABitAgo = (Date.now() - 25 * 60 * 60 * 1000) / 1000
    for (const id of [old.id, used.id]) utimesSync(join(folder, `${id}.png`), dayAndABitAgo, dayAndABitAgo)
    pruneToolImages(new Set([used.id]))
    const left = readdirSync(folder)
    expect(left).not.toContain(`${old.id}.png`)
    expect(left).toContain(`${recent.id}.png`)
    expect(left).toContain(`${used.id}.png`)
    expect(existsSync(folder)).toBe(true)
  })

  it('drops the stand-in lines from the text shown with the images', () => {
    expect(withoutImageMarks('Took a screenshot.\n[image image/png]\nWindow: Notepad')).toBe('Took a screenshot.\n\nWindow: Notepad')
    expect(withoutImageMarks('[image image/jpeg]')).toBe('')
    expect(withoutImageMarks('a [image] inside a line stays')).toBe('a [image] inside a line stays')
  })
})
