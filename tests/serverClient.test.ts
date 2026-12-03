import { afterEach, describe, expect, it, vi } from 'vitest'
import { request, SessionChangedError, setTokenSource } from '../src/main/server/client'

afterEach(() => vi.unstubAllGlobals())

describe('server requests', () => {
  // Stop stopped reaching a cloud reply once its headers had arrived: the stream kept waiting for the next chunk.
  it('let Stop end a streamed body after the headers arrived', async () => {
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')))
        }
      })
      return new Response(body, { status: 200 })
    })
    const stop = new AbortController()
    const res = await request('/api/v1/llm/generate', { body: {}, auth: 'none', signal: stop.signal })
    const reading = res.body!.getReader().read()
    stop.abort()
    await expect(reading).rejects.toThrow(/aborted/)
  })

  it('send nothing once Stop was pressed while the token was being read, or the account changed', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const stop = new AbortController()
    setTokenSource({
      token: async () => {
        stop.abort()
        return 'access'
      },
      refresh: async () => false
    })
    await expect(request('/api/v1/llm/generate', { body: {}, auth: 'required', signal: stop.signal })).rejects.toThrow(/abort/i)
    setTokenSource({ token: async () => 'access', refresh: async () => false })
    await expect(request('/api/v1/sync/chats', { auth: 'required', still: () => false })).rejects.toBeInstanceOf(SessionChangedError)
    expect(fetchMock).not.toHaveBeenCalled()
    setTokenSource(null)
  })
})
