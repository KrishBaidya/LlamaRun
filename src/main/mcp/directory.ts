import type { McpDirectoryPage, McpDirectoryQuery, McpDirectoryServer } from '@shared/types'
import { MCP_DIRECTORY_URL } from '@shared/constants'
import { readJson, writeJson } from '../jsonFile'
import { userDataPath } from '../paths'

const DIRECTORY_PAGE_SIZE = 12
/** Pages younger than this are served without asking the server again. */
const FRESH_MS = 10 * 60_000
/** Entries older than this are dropped from the disk cache. */
const MAX_AGE_MS = 7 * 24 * 60 * 60_000
const MAX_ENTRIES = 200

interface Entry<T> {
  at: number
  value: T
}

/**
 * Directory responses cached in memory and on disk (userData/cache/mcp-directory.json).
 * Fresh entries are returned directly; stale ones are returned with `stale: true`
 * so the page can show them instantly and refresh in the background.
 */
class DirectoryCache {
  private entries: Map<string, Entry<unknown>> | null = null
  private saveTimer: NodeJS.Timeout | null = null

  private get path(): string {
    return userDataPath('cache', 'mcp-directory.json')
  }

  private all(): Map<string, Entry<unknown>> {
    if (this.entries) return this.entries
    const now = Date.now()
    const stored = readJson<Record<string, Entry<unknown>>>(this.path, {})
    this.entries = new Map(Object.entries(stored).filter(([, e]) => e && now - e.at < MAX_AGE_MS))
    return this.entries
  }

  get<T>(key: string): Entry<T> | undefined {
    return this.all().get(key) as Entry<T> | undefined
  }

  set<T>(key: string, value: T): void {
    const entries = this.all()
    entries.delete(key) // re-insert so Map order tracks recency
    entries.set(key, { at: Date.now(), value })
    while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value!)
    this.scheduleSave()
  }

  clear(): void {
    this.all().clear()
    this.scheduleSave()
  }

  private scheduleSave(): void {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      writeJson(this.path, Object.fromEntries(this.all()))
    }, 500)
  }
}

const cache = new DirectoryCache()
const inflight = new Map<string, Promise<unknown>>()

/** Dedupes concurrent requests for the same key. */
function once<T>(key: string, load: () => Promise<T>): Promise<T> {
  const running = inflight.get(key) as Promise<T> | undefined
  if (running) return running
  const promise = load().finally(() => inflight.delete(key))
  inflight.set(key, promise)
  return promise
}

async function fetchJson<T>(url: URL): Promise<T> {
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error(`MCP directory returned HTTP ${res.status}`)
  return (await res.json()) as T
}

export async function listDirectory(query: McpDirectoryQuery): Promise<McpDirectoryPage> {
  const search = query.search?.trim() ?? ''
  const key = `page:${search.toLowerCase()}:${query.cursor ?? ''}`
  const cached = cache.get<McpDirectoryPage>(key)
  if (cached && !query.fresh) {
    const stale = Date.now() - cached.at > FRESH_MS
    return { ...cached.value, cachedAt: cached.at, stale }
  }

  return once(key, async () => {
    const url = new URL('/api/servers', MCP_DIRECTORY_URL)
    url.searchParams.set('limit', String(DIRECTORY_PAGE_SIZE))
    if (search) url.searchParams.set('search', search)
    if (query.cursor) url.searchParams.set('cursorId', query.cursor)
    try {
      const body = await fetchJson<Partial<McpDirectoryPage>>(url)
      const page: McpDirectoryPage = { servers: body.servers ?? [], nextCursor: body.nextCursor ?? null }
      cache.set(key, page)
      for (const server of page.servers) cache.set(`server:${server.id}`, server)
      return { ...page, cachedAt: Date.now(), stale: false }
    } catch (err) {
      // Offline: an old copy beats an error.
      if (cached) return { ...cached.value, cachedAt: cached.at, stale: true }
      throw err
    }
  })
}

export async function getDirectoryServer(id: string): Promise<McpDirectoryServer> {
  const key = `server:${id}`
  const cached = cache.get<McpDirectoryServer>(key)
  const load = (): Promise<McpDirectoryServer> => once(key, async () => {
    try {
      const body = await fetchJson<McpDirectoryServer | { server: McpDirectoryServer }>(
        new URL(`/api/servers/${encodeURIComponent(id)}`, MCP_DIRECTORY_URL)
      )
      const server = 'server' in body ? body.server : body
      cache.set(key, server)
      return server
    } catch (err) {
      if (cached) return cached.value
      throw err
    }
  })
  if (!cached) return load()
  // A stale copy is answered right away and refreshed in the background.
  if (Date.now() - cached.at >= FRESH_MS) void load().catch(() => {})
  return cached.value
}

export function clearDirectoryCache(): void {
  cache.clear()
}

const MAX_README_CHARS = 200_000
const readmes = new Map<string, string | null>()

const attr = (tag: string, name: string): string => new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'i').exec(tag)?.[1] ?? ''

/**
 * The HTML READMEs mix in (centered logos, badges in links, <br>), as Markdown the app renders
 * safely; other tags are dropped and their text kept. Code blocks are left alone.
 */
export function readmeHtmlToMarkdown(markdown: string): string {
  return markdown
    .split(/(```[\s\S]*?```)/)
    .map((part, i) =>
      i % 2
        ? part
        : part
            .replace(/<!--[\s\S]*?-->/g, '')
            .replace(/<img\b[^>]*>/gi, (tag) => (attr(tag, 'src') ? `![${attr(tag, 'alt')}](${attr(tag, 'src')})` : ''))
            .replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_m, attrs: string, text: string) => (attr(attrs, 'href') ? `[${text.trim()}](${attr(attrs, 'href')})` : text))
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<\/?(?:div|p|span|picture|source|center|details|summary|sup|sub|b|strong|em|i|u|kbd|h[1-6])\b[^>]*>/gi, '')
    )
    .join('')
}

/** Relative links and images in a README, made to point at the repository on GitHub. */
export function absolutizeReadme(markdown: string, owner: string, repo: string): string {
  return readmeHtmlToMarkdown(markdown).replace(/(!?)\[([^\]]*)\]\((?!https?:|#|mailto:|data:)<?([^)\s>]+)>?([^)]*)\)/g, (_m, bang: string, text: string, path: string, rest: string) => {
    const clean = path.replace(/^\.?\//, '')
    const url = bang ? `https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${clean}` : `https://github.com/${owner}/${repo}/blob/HEAD/${clean}`
    return `${bang}[${text}](${url}${rest})`
  })
}

/**
 * A directory server's README as Markdown, read from its GitHub repository, so the app can show it
 * in its own theme. Null when the repository isn't on GitHub or has no README.
 */
export async function directoryReadme(id: string): Promise<string | null> {
  if (readmes.has(id)) return readmes.get(id)!
  return once(`readme:${id}`, async () => {
    const server = await getDirectoryServer(id)
    const m = /github\.com\/([\w.-]+)\/([\w.-]+)/i.exec(server.repositoryUrl ?? '')
    if (!m) {
      readmes.set(id, null)
      return null
    }
    const owner = m[1]
    const repo = m[2].replace(/\.git$/i, '')
    const sources: { url: string; headers: Record<string, string> }[] = [
      { url: `https://api.github.com/repos/${owner}/${repo}/readme`, headers: { Accept: 'application/vnd.github.raw' } },
      { url: `https://raw.githubusercontent.com/${owner}/${repo}/HEAD/README.md`, headers: {} }
    ]
    for (const source of sources) {
      try {
        const res = await fetch(source.url, { headers: source.headers, signal: AbortSignal.timeout(15_000) })
        if (!res.ok) continue
        const markdown = absolutizeReadme((await res.text()).slice(0, MAX_README_CHARS), owner, repo)
        readmes.set(id, markdown)
        return markdown
      } catch {
        // try the next source
      }
    }
    // Not cached: offline now may be online later.
    return null
  })
}

