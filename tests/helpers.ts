import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ChatMessage } from '../src/shared/types'

/** This test file's app data folder: what app.getPath returns (set up in tests/setup.ts). */
export const userData = process.env.LLAMARUN_TEST_USERDATA!

/** A new empty folder under the system temp folder. */
export const tempDir = (label = 'tmp'): string => mkdtempSync(join(tmpdir(), `llamarun-${label}-`))

/** Writes `text` to `root/rel`, creating folders on the way. */
export function putFile(root: string, rel: string, text: string): string {
  const file = join(root, rel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  return file
}

let messageCount = 0
/** A finished chat message. */
export const msg = (role: ChatMessage['role'], content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id: `m${++messageCount}`,
  role,
  content,
  status: 'done',
  createdAt: 0,
  ...extra
})

/** A fetch Response with a JSON body. */
export const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
