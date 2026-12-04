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

  // A reply's retry after a 401 took the token of whoever was signed in by then.
  it('retry a 401 only while the sign-in it started under is current', async () => {
    const sent: (string | undefined)[] = []
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      sent.push((init.headers as Record<string, string>).Authorization)
      return new Response('{}', { status: 401 })
    })
    let session = 1
    let token = 'alice'
    setTokenSource({
      token: async () => token,
      refresh: async () => {
        // Alice signed out and Bob signed in while her request was out.
        session = 2
        token = 'bob'
        return true
      },
      session: () => session
    })
    const res = await request('/api/v1/llm/generate', { body: {}, auth: 'optional', session: 1 })
    expect(res.status).toBe(401)
    expect(sent).toEqual(['Bearer alice'])
    // A later round of Alice's reply, now that Bob is signed in, sends nothing.
    await expect(request('/api/v1/llm/generate', { body: {}, auth: 'optional', session: 1 })).rejects.toBeInstanceOf(SessionChangedError)
    expect(sent).toHaveLength(1)
    setTokenSource(null)
  })
})
