import { BASE_SERVER_URL } from '@shared/constants'

/**
 * The one way the app talks to the LlamaRun server: the base URL, the account's
 * Bearer token, timeouts, and errors the UI can tell apart. A 401 refreshes the
 * access token once (with the refresh token) and retries.
 */

export type ServerErrorCode = 'UNAUTHORIZED' | 'PLAN_REQUIRED' | 'QUOTA_EXCEEDED' | 'NOT_FOUND' | 'BAD_REQUEST' | 'OFFLINE' | 'SERVER'

export class ServerError extends Error {
  constructor(
    message: string,
    readonly code: ServerErrorCode,
    readonly status = 0,
    readonly body?: unknown
  ) {
    super(message)
    this.name = 'ServerError'
  }
}

/** Where the account's tokens come from: set by auth.ts, so this module needn't import it. */
export interface TokenSource {
  /** The access token to send (refreshed first when it's about to expire), or '' when signed out. */
  token(): Promise<string>
  /** Gets a new access token after a 401; false when that isn't possible (signed out). */
  refresh(): Promise<boolean>
  /** Which sign-in is current: it changes at every sign-in and sign-out (a refresh keeps it). */
  session?(): number
}

/** The sign-in that is current now, for a request (or a reply of several requests) that must stay with it. */
export function currentSession(): number | undefined {
  return tokens?.session?.()
}

let tokens: TokenSource | null = null

/** The account signed in or out while a request that belongs to the earlier one was on its way. */
export class SessionChangedError extends Error {
  constructor() {
    super('Signed in as someone else, or signed out, while this was on its way.')
    this.name = 'SessionChangedError'
  }
}

export function setTokenSource(source: TokenSource | null): void {
  tokens = source
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  /** Sent as JSON. */
  body?: unknown
  /** Send the account's token: "required" fails at once when signed out; "optional" sends one when there is one. */
  auth?: 'required' | 'optional' | 'none'
  /** Use this token for the first try instead of asking the token source (a 401 still refreshes). */
  token?: string
  signal?: AbortSignal
  /** Give up after this long (ms). Streams pass none. */
  timeoutMs?: number
  headers?: Record<string, string>
  /**
   * The request belongs to one account's session (a sync round): checked right before every send,
   * the retry after a 401 included, so it never goes out with another account's token.
   */
  still?: () => boolean
  /** The sign-in (currentSession()) the request belongs to; by default the one current when it starts. */
  session?: number
}

export const serverUrl = (path: string): string => `${BASE_SERVER_URL}${path}`

/** The response, whatever its status; network failures throw OFFLINE. Callers that stream read the body themselves. */
export async function request(path: string, options: RequestOptions = {}): Promise<Response> {
  const auth = options.auth ?? 'optional'
  const send = async (token: string): Promise<Response> => {
    // Stopped while the token was being read or refreshed: nothing goes out.
    if (options.signal?.aborted) throw options.signal.reason ?? new DOMException('This operation was aborted', 'AbortError')
    if (options.still && !options.still()) throw new SessionChangedError()
    const headers: Record<string, string> = { Accept: 'application/json', ...options.headers }
    if (options.body !== undefined) headers['Content-Type'] = 'application/json'
    if (auth !== 'none' && token) headers.Authorization = `Bearer ${token}`
    if (auth === 'required' && !token) throw new ServerError('Sign in to use this.', 'UNAUTHORIZED', 401)
    // The caller's stop and the timeout end the request the same way (a timer, so tests can fake it).
    const controller = new AbortController()
    const stop = (): void => controller.abort()
    options.signal?.addEventListener('abort', stop, { once: true })
    let timedOut = false
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true
          controller.abort()
        }, options.timeoutMs)
      : undefined
    try {
      return await fetch(serverUrl(path), {
        method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: options.signal || timer ? controller.signal : undefined
      })
    } catch (err) {
      options.signal?.removeEventListener('abort', stop)
      // A stop the caller asked for is theirs to handle, not "offline".
      if (options.signal?.aborted) throw err
      throw new ServerError(timedOut ? 'The LlamaRun server took too long to answer.' : `Could not reach the LlamaRun server: ${(err as Error)?.message ?? err}`, 'OFFLINE')
    } finally {
      // The timeout covers getting an answer. The caller's stop keeps reaching the body that follows
      // (a stream), so Stop ends it there too and not only before the headers arrive.
      clearTimeout(timer)
    }
  }
  // The sign-in the request belongs to: the one current when it started, or the caller's (a reply of
  // several rounds). A 401 refreshes and retries only while it is still current, so a retry never
  // goes out with the token of someone who signed in since.
  const session = options.session ?? currentSession()
  const same = (): boolean => session === undefined || currentSession() === session
  if (auth !== 'none' && !same()) throw new SessionChangedError()
  const first = auth === 'none' ? '' : (options.token ?? (await tokens?.token()) ?? '')
  const res = await send(first)
  if (res.status !== 401 || auth === 'none' || !tokens || !same()) return res
  if (!(await tokens.refresh()) || !same()) return res
  return send(await tokens.token())
}

/** The error a non-OK response stands for, from its status and the body's `code`. */
export async function errorOf(res: Response): Promise<ServerError> {
  const text = await res.text().catch(() => '')
  let body: { code?: unknown; error?: unknown; message?: unknown } | undefined
  try {
    body = JSON.parse(text)
  } catch {
    // not JSON
  }
  const detail = typeof body?.error === 'string' ? body.error : typeof body?.message === 'string' ? body.message : text.slice(0, 200)
  const code = typeof body?.code === 'string' ? body.code : undefined
  if (res.status === 401 || res.status === 403 || code === 'UNAUTHORIZED') return new ServerError(detail || 'Signed out: sign in again.', 'UNAUTHORIZED', res.status, body)
  if (res.status === 402 || code === 'PLAN_REQUIRED') return new ServerError(detail || 'This needs LlamaRun Pro.', 'PLAN_REQUIRED', res.status, body)
  if (res.status === 429 || code === 'QUOTA_EXCEEDED') return new ServerError(detail || 'You have used all of this month’s cloud model requests.', 'QUOTA_EXCEEDED', res.status, body)
  if (res.status === 404) return new ServerError(detail || 'Not found on the LlamaRun server.', 'NOT_FOUND', res.status, body)
  if (res.status === 400) return new ServerError(detail || 'The LlamaRun server refused the request.', 'BAD_REQUEST', res.status, body)
  return new ServerError(`LlamaRun server returned HTTP ${res.status}${detail ? `: ${detail}` : ''}`, 'SERVER', res.status, body)
}

/** A JSON answer; anything but 2xx throws its ServerError. */
export async function requestJson<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const res = await request(path, options)
  if (!res.ok) throw await errorOf(res)
  return (await res.json()) as T
}
