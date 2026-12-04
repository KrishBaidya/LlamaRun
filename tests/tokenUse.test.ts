import { writeFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { McpToolInfo } from '../src/shared/types'

/**
 * Input tokens per request on a realistic chat with many MCP tools: 200 tools
 * from six servers, twelve typed turns, each using two or three tools whose
 * results range from a line to tens of thousands of characters. The whole chat
 * pipeline runs (tool list, prompt, history, compaction, tool rounds); only
 * the server is fake, and it records every request body it is sent. Tokens are
 * estimated at four characters each. Set TOKEN_REPORT to a path to write the numbers.
 */

const bodies = vi.hoisted(() => [] as Record<string, unknown>[])
const script = vi.hoisted(() => ({ turn: 0, round: 0 }))

vi.mock('../src/main/server/client', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/server/client')>()
  return {
    ...real,
    request: async (_path: string, options: { body?: Record<string, unknown> }) => {
      const body = JSON.parse(JSON.stringify(options.body!)) as Record<string, unknown>
      bodies.push(body)
      return streamFor(body)
    }
  }
})

// Self-repair's reading of the user's words isn't part of this, and its module can't load midway through a chat here.
vi.mock('../src/main/plugins/selfRepair', async (importOriginal) => ({ ...(await importOriginal<object>()), noteUserWords: () => undefined }))

const { chatService } = await import('../src/main/chats/service')
const { mcp } = await import('../src/main/mcp/manager')
const { pluginHost } = await import('../src/main/plugins/host')
const { auth } = await import('../src/main/auth')

const SERVERS: [string, number, string[]][] = [
  ['notion', 25, ['search', 'fetch', 'create-pages', 'update-page', 'move-pages', 'duplicate-page', 'create-database', 'update-database', 'query-database', 'get-comments', 'create-comment', 'get-users', 'get-teams']],
  ['canva', 30, ['generate-design', 'export-design', 'search-designs', 'get-assets', 'resize-design', 'create-folder', 'list-folder-items', 'comment-on-design', 'list-brand-kits']],
  ['github', 40, ['search_code', 'get_file_contents', 'create_issue', 'list_issues', 'create_pull_request', 'list_commits', 'get_pull_request', 'merge_pull_request', 'create_branch']],
  ['slack', 20, ['post_message', 'list_channels', 'get_channel_history', 'search_messages', 'get_user_profile', 'add_reaction']],
  ['gmail', 25, ['search_threads', 'get_thread', 'create_draft', 'send_message', 'list_labels', 'label_thread', 'trash_thread']],
  ['vercel', 60, ['list_deployments', 'get_deployment', 'get_runtime_logs', 'list_projects', 'get_project', 'create_deployment', 'list_domains', 'get_domain', 'list_env', 'edit_env']]
]

/** A tool definition about the size real MCP servers send (several parameters, each described). */
function makeTool(server: string, verb: string, i: number): McpToolInfo {
  const name = `${server}-${verb}${i >= 0 ? `-${i}` : ''}`
  const props: Record<string, unknown> = {}
  const n = 4 + (name.length % 6)
  for (let p = 0; p < n; p++) {
    props[`param_${p}`] =
      p % 3 === 0
        ? { type: 'string', description: `The ${verb.replace(/[-_]/g, ' ')} target's identifier, as returned by an earlier list or search call. Use the full id, not a title.` }
        : p % 3 === 1
          ? { type: 'string', enum: ['asc', 'desc', 'relevance', 'created', 'updated'], description: 'How to order what comes back.' }
          : { type: 'object', description: 'Optional filters.', properties: { from: { type: 'string', description: 'ISO date, inclusive.' }, to: { type: 'string', description: 'ISO date, exclusive.' }, limit: { type: 'integer', description: 'Most items (1-100).' } } }
  }
  return {
    name,
    server,
    description: `${verb.replace(/[-_]/g, ' ')} in ${server}. ${'Returns the matching items with their ids, titles, owners and timestamps; results are paginated, pass the cursor from a previous call to read on. Requires the connected account to have access. '.repeat(1 + (i % 2))}`,
    inputSchema: { type: 'object', properties: props, required: ['param_0'] }
  }
}

const TOOLS: McpToolInfo[] = SERVERS.flatMap(([server, count, verbs]) => Array.from({ length: count }, (_, i) => makeTool(server, verbs[i % verbs.length], i < verbs.length ? -1 : i)))

/** Result sizes in characters, by call: small lookups, medium pages, one large dump per turn. */
const RESULT_SIZES = [1500, 9000, 32000]

function resultText(size: number, name: string): string {
  const rows: Record<string, unknown>[] = []
  let length = 2
  for (let i = 0; length < size; i++) {
    const row = { id: `${name}-${i}`, title: `Item ${i} from ${name}`, owner: 'someone@example.com', updated: '2026-11-30T10:00:00Z', summary: 'A short summary of what this item holds. '.repeat(2) }
    rows.push(row)
    length += JSON.stringify(row).length + 1
  }
  return JSON.stringify(rows)
}

/** What each turn asks for: the tools it uses, in order. */
const TURNS = [
  ['notion-search', 'notion-fetch'],
  ['github-list_issues', 'github-get_file_contents', 'github-search_code'],
  ['slack-get_channel_history', 'slack-post_message'],
  ['gmail-search_threads', 'gmail-get_thread', 'gmail-create_draft'],
  ['vercel-list_deployments', 'vercel-get_runtime_logs'],
  ['canva-search-designs', 'canva-export-design'],
  ['notion-query-database', 'notion-update-page', 'notion-create-comment'],
  ['github-list_commits', 'github-get_pull_request'],
  ['vercel-get_project', 'vercel-list_env', 'vercel-list_domains'],
  ['gmail-search_threads', 'gmail-get_thread'],
  ['notion-search', 'notion-create-pages', 'canva-generate-design'],
  ['slack-search_messages', 'github-create_issue']
]

const enc = new TextEncoder()
function stream(parts: unknown[]): Response {
  return new Response(new ReadableStream({ start: (c) => (c.enqueue(enc.encode(parts.map((p) => JSON.stringify(p)).join(''))), c.close()) }), { status: 200 })
}

/** The fake model: loads tools with tool_search when it has to, calls this turn's tools one per round, then answers. */
function streamFor(body: Record<string, unknown>): Response {
  const usage = { text: { type: 'usage', inputTokens: Math.ceil(JSON.stringify(body).length / 4), outputTokens: 150 } }
  // A compaction (or other side request) has no tools: answer with a summary.
  if (typeof body.system === 'string' && body.system.startsWith('You are compacting')) {
    return stream([{ text: { type: 'text-delta', text: `## Work done so far\n${'Looked things up across Notion, GitHub, Slack, Gmail, Vercel and Canva. '.repeat(20)}` } }, usage])
  }
  const tools = ((body.Tools as { name: string }[] | undefined) ?? []).map((t) => t.name)
  const want = TURNS[script.turn]?.[script.round]
  if (want) {
    if (!tools.includes(want) && tools.includes('tool_search')) {
      return stream([{ text: { type: 'tool-call', toolCallId: `s${script.turn}-${script.round}`, toolName: 'tool_search', input: { query: `select:${TURNS[script.turn].join(',')}` } } }, usage])
    }
    script.round++
    return stream([{ text: { type: 'tool-call', toolCallId: `c${script.turn}-${script.round}`, toolName: want, input: { param_0: 'abc123' } } }, usage])
  }
  return stream([{ text: { type: 'text-delta', text: `Here is what I found. ${'The details, summarised for you with the ids you will need next. '.repeat(10)}` } }, usage])
}

interface Split {
  total: number
  tools: number
  system: number
  messages: number
}

const tokens = (value: unknown): number => (value === undefined ? 0 : Math.ceil(JSON.stringify(value).length / 4))
const split = (b: Record<string, unknown>): Split => ({ total: tokens(b), tools: tokens(b.Tools), system: tokens(b.system), messages: tokens(b.messages ?? b.prompt) })

/** Tokens a provider could read from its cache: the start each request shares with the one before (system, tools, then messages). */
function cacheable(prev: Record<string, unknown> | undefined, cur: Record<string, unknown>): number {
  if (!prev) return 0
  const order = (b: Record<string, unknown>): string => JSON.stringify([b.system, b.Tools, b.messages ?? b.prompt])
  const a = order(prev)
  const c = order(cur)
  let i = 0
  while (i < a.length && i < c.length && a.charCodeAt(i) === c.charCodeAt(i)) i++
  return Math.floor(i / 4)
}

describe('input tokens on a chat with 200 MCP tools', () => {
  it('measures every request of a twelve-turn chat', async () => {
    vi.spyOn(mcp, 'tools').mockReturnValue(TOOLS)
    vi.spyOn(mcp, 'ensureStarted').mockImplementation(() => undefined)
    vi.spyOn(mcp, 'callTool').mockImplementation(async (name: string) => {
      const size = RESULT_SIZES[(script.round - 1 + RESULT_SIZES.length) % RESULT_SIZES.length]
      return { content: [{ type: 'text', text: resultText(size, name) }] }
    })
    vi.spyOn(pluginHost, 'modelTools').mockReturnValue([])
    vi.spyOn(auth, 'validToken').mockResolvedValue('test-token')

    let chatId: string | null = null
    for (let turn = 0; turn < TURNS.length; turn++) {
      script.turn = turn
      script.round = 0
      const run = chatService.ask(chatId, `Task ${turn + 1}: use ${TURNS[turn].join(', ')} and tell me what you find.`, { model: 'gemini-2.5-flash' })
      chatId = run.chatId
      const reply = await run.done
      expect(reply.status).toBe('done')
    }

    const rows = bodies.map((b, i) => ({ ...split(b), cacheable: cacheable(bodies[i - 1], b) }))
    const sum = (k: keyof (typeof rows)[number]): number => rows.reduce((n, r) => n + r[k], 0)
    const report = {
      requests: rows.length,
      totalInput: sum('total'),
      perRequest: Math.round(sum('total') / rows.length),
      tools: sum('tools'),
      system: sum('system'),
      messages: sum('messages'),
      cacheableShare: Math.round((sum('cacheable') / sum('total')) * 100),
      uncached: sum('total') - sum('cacheable'),
      largestRequest: Math.max(...rows.map((r) => r.total)),
      firstRequest: rows[0]
    }
    console.log(JSON.stringify(report, null, 1))
    if (process.env.TOKEN_REPORT) writeFileSync(process.env.TOKEN_REPORT, JSON.stringify({ report, rows }, null, 1))
    // The definitions of 200 tools no longer go with every request.
    expect(report.firstRequest.tools).toBeLessThan(10_000)
  }, 120_000)
})
