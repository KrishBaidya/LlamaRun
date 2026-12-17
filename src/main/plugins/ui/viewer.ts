import { randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { basename, extname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { net } from 'electron'
import { opensAsDocument } from '../permissions'

/**
 * LlamaRun's viewer shows a file in a window on its plugin's own session, which reaches nothing but
 * LlamaRun itself (see pluginSession in panels.ts). Here: what it shows a file as, and the file
 * itself. Nothing in it runs, it loads nothing but the file, and its links and forms go nowhere.
 */
const POLICY =
  "default-src 'none'; img-src llamarun-plugin: data:; media-src llamarun-plugin:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; sandbox"

/** Shown as plain text, whatever is in them: markup, a stylesheet line or a formula is only text here. */
const TEXT = new Set(
  'txt log md markdown csv tsv json jsonl ndjson xml yaml yml toml ini cfg conf py pyw js mjs cjs ts tsx jsx css scss sql sh bat cmd ps1 psm1 rs go java kt c h cpp hpp cs rb php lua r swift srt vtt'.split(
    ' '
  )
)
const SHOWN: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif',
  // Scripts, outside links and forms are off (the policy above, and no JavaScript in the window).
  svg: 'image/svg+xml',
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm'
}

/** What the viewer shows a file as, or null when it can't show it here (a PDF, an Office file, a program). */
export function viewerType(file: string): string | null {
  const ext = extname(file).slice(1).toLowerCase()
  return TEXT.has(ext) ? 'text/plain; charset=utf-8' : (SHOWN[ext] ?? null)
}

/** Files open in a viewer window, by the token in its address. */
const viewed = new Map<string, { pluginId: string; file: string }>()

/** Lets `pluginId`'s session serve `file` (a real path, already checked) until the window closes. */
export function addViewed(pluginId: string, file: string): { token: string; release: () => void } {
  const token = randomUUID()
  viewed.set(token, { pluginId, file })
  return { token, release: () => void viewed.delete(token) }
}

const escape = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

function note(text: string): string {
  return `<!doctype html><meta charset="utf-8"><title>${escape(text)}</title><body style="font:14px system-ui,sans-serif;margin:32px;line-height:1.5">${escape(text)}</body>`
}

/** The file behind a token, in the session of the plugin that showed it, and only while it's the same file. */
export async function viewerResponse(pluginId: string, token: string): Promise<Response> {
  const entry = viewed.get(token)
  if (!entry || entry.pluginId !== pluginId) return new Response('not found', { status: 404 })
  const headers = { 'content-security-policy': POLICY, 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' }
  const html = { ...headers, 'content-type': 'text/html; charset=utf-8' }
  const name = basename(entry.file)
  let same = false
  try {
    same = realpathSync.native(entry.file) === entry.file && statSync(entry.file).isFile()
  } catch {
    // Gone.
  }
  if (!same) return new Response(note(`${name} isn't there any more.`), { headers: html })
  const type = viewerType(entry.file)
  if (!type) {
    const where = opensAsDocument(entry.file) ? 'open it in its own app or show it in its folder' : 'show it in its folder'
    return new Response(note(`LlamaRun can't show ${name} here. The menu above can ${where}.`), { headers: html })
  }
  const file = await net.fetch(pathToFileURL(entry.file).toString())
  return new Response(file.body, { status: file.status, headers: { ...headers, 'content-type': type } })
}
