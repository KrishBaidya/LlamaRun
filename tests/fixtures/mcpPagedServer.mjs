// An MCP server that pages its tools and prompts, or offers prompts only, for tests/mcpDiscovery.test.ts.
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListPromptsRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const name = process.argv[2]
const promptsOnly = process.argv[3] === 'prompts'
const server = new Server({ name, version: '1.0.0' }, { capabilities: promptsOnly ? { prompts: {} } : { tools: {}, prompts: {} } })
if (!promptsOnly) {
  server.setRequestHandler(ListToolsRequestSchema, async (req) =>
    req.params?.cursor === 'page2'
      ? { tools: [{ name: 'search', description: `${name} search`, inputSchema: { type: 'object' } }] }
      : { tools: [{ name: `${name}_first`, description: 'first page', inputSchema: { type: 'object' } }], nextCursor: 'page2' }
  )
  server.setRequestHandler(CallToolRequestSchema, async (req) => ({ content: [{ type: 'text', text: `${name}:${req.params.name}` }] }))
}
server.setRequestHandler(ListPromptsRequestSchema, async (req) =>
  req.params?.cursor === 'p2' ? { prompts: [{ name: `${name}_two` }] } : { prompts: [{ name: `${name}_one` }], nextCursor: 'p2' }
)
await server.connect(new StdioServerTransport())
