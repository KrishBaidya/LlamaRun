/**
 * The parts of the MCP SDK the manager uses, in a module of their own so it loads on the first
 * connection: the SDK is large, and Llama Run is up before any server connects.
 */
export { Client } from '@modelcontextprotocol/sdk/client/index.js'
export { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
export { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
export { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
export { auth, UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js'
export { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
