import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { nativeImage } from 'electron'
import type { ChatMessage, ToolImage } from '@shared/types'
import type { McpToolResult } from '../mcp/manager'
import { userDataPath } from '../paths'

/**
 * Images a tool returned (a screenshot, a generated picture), kept as files so
 * the chat can show them; the chat itself holds only their ids. Big ones are
 * scaled down. They go when no saved chat refers to them any more.
 */

const MAX_PER_CALL = 4
const MAX_SIDE = 1600
/** Smaller than this and not too large in pixels: kept exactly as the tool sent it. */
const KEEP_BYTES = 600_000
const ID = /^[\w-]{1,64}$/
const TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }
const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }

const folder = (): string => userDataPath('Tool images')

/** Saves the images in a tool result and returns what the chat keeps of them. */
export function keepToolImages(result: McpToolResult | null): ToolImage[] {
  if (!result) return []
  const items = result.content
    .map((c) => c as { type?: string; data?: unknown; mimeType?: unknown })
    .filter((c) => c.type === 'image' && typeof c.data === 'string' && c.data.length > 0)
    .slice(0, MAX_PER_CALL)
  const kept: ToolImage[] = []
  for (const item of items) {
    try {
      const bytes = Buffer.from(item.data as string, 'base64')
      let image = nativeImage.createFromBuffer(bytes)
      if (image.isEmpty()) continue
      const { width, height } = image.getSize()
      const scale = Math.min(1, MAX_SIDE / Math.max(width, height))
      const mime = typeof item.mimeType === 'string' ? item.mimeType : ''
      const id = randomUUID()
      mkdirSync(folder(), { recursive: true })
      if (scale === 1 && bytes.length <= KEEP_BYTES && EXT[mime]) {
        writeFileSync(join(folder(), `${id}.${EXT[mime]}`), bytes)
        kept.push({ id, width, height })
        continue
      }
      if (scale < 1) image = image.resize({ width: Math.round(width * scale), height: Math.round(height * scale), quality: 'good' })
      const size = image.getSize()
      writeFileSync(join(folder(), `${id}.jpg`), image.toJPEG(85))
      kept.push({ id, width: size.width, height: size.height })
    } catch {
      // An image that won't decode is left out; the call's text result still shows.
    }
  }
  return kept
}

function fileOf(id: string): string | null {
  if (!ID.test(id)) return null
  for (const ext of Object.keys(TYPES)) {
    const file = join(folder(), `${id}.${ext}`)
    if (existsSync(file)) return file
  }
  return null
}

/** A kept image as a data: URL for the chat window, or null when it's gone (or never was on this PC). */
export function toolImageData(id: string): string | null {
  const file = fileOf(String(id))
  if (!file) return null
  const ext = file.slice(file.lastIndexOf('.') + 1)
  return `data:${TYPES[ext]};base64,${readFileSync(file).toString('base64')}`
}

/** Ids of every tool image the messages refer to, edited versions' replies included. */
export function toolImageIds(messages: ChatMessage[]): Set<string> {
  const ids = new Set<string>()
  const pending = [...messages]
  while (pending.length) {
    const m = pending.pop()!
    for (const p of m.parts ?? []) if (p.type === 'tool') for (const i of p.images ?? []) ids.add(i.id)
    for (const v of m.versions ?? []) pending.push(...(v.tail ?? []))
  }
  return ids
}

/** Deletes the given images that no other chat refers to. */
export function removeToolImages(ids: Iterable<string>, stillUsed: Set<string>): void {
  for (const id of ids) {
    if (stillUsed.has(id)) continue
    const file = fileOf(id)
    if (file) rmSync(file, { force: true })
  }
}

/**
 * Deletes images no saved chat refers to: from chats that were never saved (a
 * plugin's `save=False` chat) or that went away while the app was closed. Only
 * files older than a day, so a reply still running keeps its own.
 */
export function pruneToolImages(used: Set<string>): void {
  let names: string[]
  try {
    names = readdirSync(folder())
  } catch {
    return
  }
  const dayAgo = Date.now() - 24 * 60 * 60 * 1000
  for (const name of names) {
    const id = name.slice(0, name.lastIndexOf('.'))
    if (used.has(id)) continue
    const file = join(folder(), name)
    try {
      if (statSync(file).mtimeMs < dayAgo) rmSync(file, { force: true })
    } catch {
      // Gone already.
    }
  }
}
