import type { McpToolInfo } from '@shared/types'
import { toolSpecs } from '../llm/toolPayload'

/**
 * Deferred MCP tools, as Claude Code's tool search does it. A user with a few
 * hundred MCP tools (Notion, Canva…) used to send every definition with every
 * request: tens of thousands of tokens before the conversation started. Past a
 * size, the model gets only `tool_search`, whose description lists each MCP
 * tool's name and one line; searching loads the full definitions of the tools
 * that match, and those stay loaded for the rest of the chat. The loaded set
 * only grows, in load order and after the fixed tools, so the request's prefix
 * (and the provider's prompt cache) changes only when the model loads more.
 */

export const TOOL_SEARCH = 'tool_search'

/** MCP tool definitions above this many tokens per request are deferred behind tool_search. */
export const DEFER_MIN_TOKENS = 5000
/** Tools one search loads when it doesn't say. */
const DEFAULT_MATCHES = 5
const MAX_MATCHES = 15
/** Longest one-line description in the catalog. */
const LINE_CHARS = 60

const estimate = (text: string): number => Math.ceil(text.length / 4)

/** Whether these MCP tools are worth deferring: their definitions cost more than a search round trip. */
export function shouldDefer(tools: McpToolInfo[]): boolean {
  return tools.length > 0 && estimate(JSON.stringify(toolSpecs(tools))) > DEFER_MIN_TOKENS
}

/** A description's first sentence, on one line, cut to LINE_CHARS. */
export function oneLine(description: string): string {
  const flat = description.replace(/\s+/g, ' ').trim()
  const sentence = /^(.+?[.!?])(\s|$)/.exec(flat)?.[1] ?? flat
  return sentence.length <= LINE_CHARS ? sentence.replace(/\.$/, '') : `${sentence.slice(0, LINE_CHARS - 1).trimEnd()}…`
}

/** Every deferred tool by server: `name: one line`, one per line. */
export function catalogText(tools: McpToolInfo[]): string {
  const byServer = new Map<string, McpToolInfo[]>()
  for (const t of tools) byServer.set(t.server, [...(byServer.get(t.server) ?? []), t])
  return [...byServer.entries()]
    .map(([server, list]) => `[${server}]\n${list.map((t) => (t.description.trim() ? `${t.name}: ${oneLine(t.description)}` : t.name)).join('\n')}`)
    .join('\n')
}

/** How many tools a tool_search definition lists. */
export function catalogSize(search: McpToolInfo): number {
  const catalog = search.description.split('Tools you can load:\n')[1] ?? ''
  return catalog.split('\n').filter((line) => line && !line.startsWith('[')).length
}

/** The tool_search definition, with the catalog of what it can load. */
export function toolSearchTool(catalog: string): McpToolInfo {
  return {
    name: TOOL_SEARCH,
    server: 'Llama Run',
    readOnly: true,
    description: [
      "Load tools from the user's connected apps before you call them. Only their names are listed below; a search adds the full definitions of the matching tools, which you can call from your next step and which stay loaded for the rest of the chat.",
      'Search with keywords ("notion create page"), or load exact names with "select:name1,name2". Load what the task needs in one search when you can.',
      'run_code scripts can call any of these tools by name (llamarun_tools.call("name", ...)) without loading them.',
      '',
      'Tools you can load:',
      catalog
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords, or "select:" followed by exact tool names separated by commas.' },
        max_results: { type: 'integer', description: `Most tools to load (default ${DEFAULT_MATCHES}, at most ${MAX_MATCHES}).` }
      },
      required: ['query']
    }
  }
}

const words = (text: string): string[] => text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1)

/** The tools a query names or matches best, best first. */
export function searchTools(tools: McpToolInfo[], query: string, max?: number): McpToolInfo[] {
  const asked = max !== undefined && Math.floor(max) > 0
  const limit = Math.max(1, Math.min(MAX_MATCHES, (asked && Math.floor(max!)) || DEFAULT_MATCHES))
  const select = /^\s*select:(.*)$/i.exec(query)
  if (select) {
    const names = select[1].split(',').map((n) => n.trim()).filter(Boolean)
    // Each tool once, and no more than any search returns (or than max_results, when given): the loaded
    // ones stay for the rest of the chat.
    const found = [...new Set(names.map((n) => tools.find((t) => t.name === n) ?? tools.find((t) => t.name.toLowerCase() === n.toLowerCase())).filter((t): t is McpToolInfo => !!t))]
    return found.slice(0, asked ? limit : Math.min(MAX_MATCHES, found.length))
  }
  const terms = words(query)
  if (!terms.length) return []
  const exact = tools.find((t) => t.name.toLowerCase() === query.trim().toLowerCase())
  const scored = tools
    .map((tool, index) => {
      const name = words(tool.name)
      const server = words(tool.server)
      const description = new Set(words(tool.description))
      let score = 0
      for (const term of terms) {
        if (name.includes(term)) score += 4
        else if (name.some((w) => w.startsWith(term) || term.startsWith(w))) score += 2
        if (server.includes(term)) score += 2
        if (description.has(term)) score += 1
      }
      if (tool === exact) score += 100
      return { tool, score, index }
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
  return scored.slice(0, limit).map((s) => s.tool)
}

/** What tool_search tells the model it loaded. */
export function searchResultText(found: McpToolInfo[], alreadyLoaded: Set<string>, query: string): string {
  if (!found.length) return `No tools match "${query}". Try other words, or pick names from the list in tool_search's description.`
  const lines = found.map((t) => `- ${t.name} (${t.server})${alreadyLoaded.has(t.name) ? ' [already loaded]' : ''}: ${oneLine(t.description) || 'no description'}`)
  return `Loaded ${found.length} tool${found.length === 1 ? '' : 's'}; call ${found.length === 1 ? 'it' : 'them'} from your next step:\n${lines.join('\n')}`
}

/**
 * A loaded tool as sent after a compaction: its description's first sentence, and its input schema
 * with each field's description cut the same way and examples and titles left out. Every field, type
 * and required name stays, so calls are as valid as before. tool_search brings the full text back.
 * Applied at a compaction because the prompt cache starts over there anyway.
 */
export function shortForm(tool: McpToolInfo): McpToolInfo {
  return { ...tool, description: oneLine(tool.description), inputSchema: shortSchema(tool.inputSchema) as Record<string, unknown> }
}

const DROPPED = new Set(['examples', 'example', 'title', '$comment'])

function shortSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(shortSchema)
  if (!node || typeof node !== 'object') return node
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (DROPPED.has(key)) continue
    // Under properties (and the like) the keys are field names: a field called "description" or "title" stays.
    if ((key === 'properties' || key === 'patternProperties' || key === '$defs' || key === 'definitions') && value && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([name, v]) => [name, shortSchema(v)]))
    } else if (key === 'description' && typeof value === 'string') {
      out[key] = oneLine(value)
    } else {
      out[key] = shortSchema(value)
    }
  }
  return out
}
