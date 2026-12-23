import { EventEmitter } from 'node:events'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { McpAppRef, McpAppResource, McpServerConfig, McpServerStatus, McpToolInfo, SlashCommand } from '@shared/types'
import { cleanCsp, MCP_APP_MIME, MCP_APPS_EXTENSION, toolUiMeta, type McpAppToolMeta } from '@shared/mcpApps'
import { loadMcpConfig, saveMcpConfig } from './config'
import { endpointOf, forgetSignIn, McpOAuthProvider } from './oauth'

/** A server that needs the user to sign in before it can connect. */
class SignInNeeded extends Error {}

const httpStatus = (err: unknown): number | undefined => {
  const code = (err as { code?: unknown })?.code
  return typeof code === 'number' ? code : undefined
}

/** One step of the SDK's OAuth flow (discovery, registration, the browser), for a server found through its metadata. */
async function authorize(provider: McpOAuthProvider, url: URL, resourceMetadataUrl: URL, authorizationCode?: string): Promise<'AUTHORIZED' | 'REDIRECT'> {
  const { auth } = await import('./sdk')
  return auth(provider, { serverUrl: url, resourceMetadataUrl, ...(authorizationCode ? { authorizationCode } : {}) })
}

/**
 * Where a server says it signs in with OAuth (RFC 9728 protected-resource
 * metadata): at /.well-known/oauth-protected-resource plus its path, or at
 * the root. Undefined when it publishes none.
 */
export async function protectedResourceMetadata(url: URL, fetchFn: typeof fetch = fetch): Promise<URL | undefined> {
  const path = url.pathname.replace(/\/+$/, '')
  const candidates = [...(path ? [`${url.origin}/.well-known/oauth-protected-resource${path}`] : []), `${url.origin}/.well-known/oauth-protected-resource`]
  for (const candidate of candidates) {
    try {
      const res = await fetchFn(candidate, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) })
      if (!res.ok) continue
      const body = (await res.json()) as { authorization_servers?: unknown }
      if (Array.isArray(body.authorization_servers) && body.authorization_servers.length) return new URL(candidate)
    } catch {
      /* not there, or not JSON */
    }
  }
  return undefined
}

interface McpPrompt {
  name: string
  description: string
  args: { name: string; required: boolean }[]
}

interface Connection {
  config: McpServerConfig
  client?: Client
  status: McpServerStatus
  /** The tools the model sees (not those only the server's app may call). */
  tools: McpToolInfo[]
  /** Each tool's MCP Apps metadata, app-only tools included. */
  ui?: Map<string, McpAppToolMeta>
  /** Every tool's definition as the server listed it, for apps (toolInfo, tools/list). */
  defs?: Map<string, AppToolDef>
  /** The server's prompts, offered as /server:prompt commands like Claude Code's /mcp__server__prompt. */
  prompts?: McpPrompt[]
  /** The connection attempt that may fill this entry: an older one (turned off, signed in again) never does. */
  attempt?: number
  /** That attempt's client while it's still connecting, so turning the server off closes it at once. */
  connecting?: Client
}

const slug = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '')

/** Keeps the last few KB a server wrote to stderr, to explain why it failed. */
class StderrTail {
  private text = ''
  push(chunk: Buffer | string): void {
    this.text = (this.text + chunk.toString()).slice(-4000)
  }
  /** The last few non-empty lines, ANSI colours removed. */
  lines(count = 3): string {
    return this.text
      .replace(/\x1b\[[0-9;]*m/g, '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-count)
      .join('\n')
  }
}

export interface McpToolResult {
  content: unknown[]
  isError?: boolean
  /**
   * Short text to show instead of this result once a later result that also
   * has one arrives (an old window state, say), so requests stay small.
   */
  superseded?: string
  /** agent_run: the calls the agent made, shown in the tool card. */
  steps?: import('@shared/types').ToolStep[]
  /** agent_run, agent_message: the sub-agent's id, so the card can open it in the side panel. */
  agent?: string
  /** session_*: the sub-session's chat id, so the card can open it. */
  session?: string
  /** The tool has an MCP App: shown with the result. */
  app?: McpAppRef
}

type AppToolDef = NonNullable<McpAppRef['toolDef']> & { _meta?: Record<string, unknown> }

/** Most characters of an app's arguments and structured result kept in the chat file. */
const MAX_APP_DATA = 200_000
const fits = (v: unknown): boolean => {
  try {
    return JSON.stringify(v ?? null).length <= MAX_APP_DATA
  } catch {
    return false
  }
}

/** A model-facing tool name pinned to the server and tool it was offered as. */
export interface McpToolBinding {
  server: string
  tool: string
}

/** A tool call takes as long as it takes (the SDK gives up after a minute): the longest wait a timer holds. */
const NO_TIMEOUT = 2 ** 31 - 1

/** A server that goes away after running at least this long is started again; one that keeps ending at once isn't. */
const STEADY_MS = 30_000

/** Every page of a list a server gives out in pages; a cursor it repeats ends it. */
async function everyPage<T>(read: (page?: { cursor: string }) => Promise<{ items: T[]; next?: string }>): Promise<T[]> {
  const all: T[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  do {
    const { items, next } = await read(cursor ? { cursor } : undefined)
    all.push(...items)
    cursor = next && !seen.has(next) ? next : undefined
    if (cursor) seen.add(cursor)
  } while (cursor)
  return all
}

/** What a connected server offers: its tools, their apps' metadata and definitions, and its prompts. */
async function offeredBy(client: Client, server: string): Promise<Required<Pick<Connection, 'tools' | 'ui' | 'defs' | 'prompts'>>> {
  const caps = client.getServerCapabilities()
  // Tools only from a server that has them: one with prompts only (slash commands) may not answer tools/list at all.
  const listed = caps?.tools || !caps?.prompts ? await everyPage((page) => client.listTools(page).then((r) => ({ items: r.tools, next: r.nextCursor }))) : []
  const ui = new Map<string, McpAppToolMeta>()
  const defs = new Map<string, AppToolDef>()
  for (const t of listed) {
    ui.set(t.name, toolUiMeta(t._meta))
    const schema = (t.inputSchema ?? {}) as Record<string, unknown>
    defs.set(t.name, {
      name: t.name,
      ...(t.title ? { title: t.title } : {}),
      ...(t.description ? { description: t.description } : {}),
      inputSchema: { ...schema, type: 'object' },
      ...(t._meta ? { _meta: t._meta as Record<string, unknown> } : {})
    })
  }
  // Tools only the server's own app may call are kept from the model.
  const tools = listed
    .filter((t) => ui.get(t.name)!.visibility.includes('model'))
    .map((t) => ({
      name: t.name,
      description: t.description ?? '',
      server,
      inputSchema: t.inputSchema as Record<string, unknown>,
      ...(t.annotations?.readOnlyHint === true ? { readOnlyHint: true } : {})
    }))
  const prompts = caps?.prompts
    ? await everyPage((page) =>
        client.listPrompts(page).then(
          (r) => ({ items: r.prompts, next: r.nextCursor }),
          () => ({ items: [] })
        )
      )
    : []
  return {
    tools,
    ui,
    defs,
    prompts: prompts.map((p) => ({
      name: p.name,
      description: p.description ?? '',
      args: (p.arguments ?? []).map((a) => ({ name: a.name, required: Boolean(a.required) }))
    }))
  }
}

/**
 * Keeps one live client per configured server and caches its tool list,
 * so prompts and plugins don't reconnect on every generation.
 */
class McpManager extends EventEmitter<{ changed: [McpServerStatus[]] }> {
  private connections = new Map<string, Connection>()
  private generation = 0
  private attempts = 0
  private started = false

  servers(): McpServerConfig[] {
    return loadMcpConfig()
  }

  statuses(): McpServerStatus[] {
    return [...this.connections.values()].map((c) => c.status)
  }

  /**
   * Every connected server's tools, each name once. When two servers offer the same name (two
   * services with a `search`), the first keeps it and the others go by `<server>_<name>`, so the model
   * can reach each one; models reject repeated names.
   */
  tools(): McpToolInfo[] {
    return this.addressed().map((a) => (a.name === a.tool.name ? a.tool : { ...a.tool, name: a.name }))
  }

  /** Each model-facing tool name with its connection and the server's own name for the tool. */
  private addressed(): { name: string; tool: McpToolInfo; conn: Connection }[] {
    const seen = new Set<string>()
    const out: { name: string; tool: McpToolInfo; conn: Connection }[] = []
    for (const conn of this.connections.values()) {
      for (const tool of conn.tools) {
        let name = tool.name
        if (seen.has(name)) {
          const base = `${tool.server.replace(/[^A-Za-z0-9_-]/g, '_')}_${tool.name}`.slice(0, 64)
          name = base
          for (let n = 2; seen.has(name); n++) name = `${base.slice(0, 64 - String(n).length - 1)}_${n}`
        }
        seen.add(name)
        out.push({ name, tool, conn })
      }
    }
    return out
  }

  /** Connects the configured servers the first time anything needs them (later calls do nothing). */
  ensureStarted(): void {
    if (!this.started) void this.start()
  }

  /**
   * Connect to every configured server, replacing existing connections.
   * `signIn` names a server that may open the browser to sign in (one the
   * user just added, or clicked Sign in on); others only say they need it.
   */
  async start(signIn?: string): Promise<void> {
    this.started = true
    const gen = ++this.generation
    await this.stop()
    // Started again meanwhile: that one connects the servers.
    if (gen !== this.generation) return
    const servers = loadMcpConfig()
    for (const config of servers) {
      this.connections.set(config.name, {
        config,
        tools: [],
        status: { name: config.name, state: config.disabled ? 'disabled' : 'connecting', toolCount: 0 }
      })
    }
    this.emitChanged()
    await Promise.all(servers.filter((s) => !s.disabled).map((s) => this.connect(s, gen, s.name === signIn)))
  }

  /** Turns one server on or off; the others keep running. */
  async setEnabled(name: string, enabled: boolean): Promise<void> {
    const servers = loadMcpConfig()
    const config = servers.find((s) => s.name === name)
    if (!config) throw new Error(`No MCP server called ${name}`)
    if (enabled) delete config.disabled
    else config.disabled = true
    saveMcpConfig(servers)
    if (!this.started) return void this.emitChanged()
    await this.replace(config)
  }

  /** Gives one server a new connection (none while it's turned off); the others stay as they are. */
  private async replace(config: McpServerConfig, interactive = false): Promise<void> {
    await this.close(this.connections.get(config.name))
    this.connections.set(config.name, { config, tools: [], status: { name: config.name, state: config.disabled ? 'disabled' : 'connecting', toolCount: 0 } })
    this.emitChanged()
    if (!config.disabled) await this.connect(config, this.generation, interactive)
  }

  /** Closes a connection on purpose: its client is let go first, so this isn't taken for a server that went away. */
  private async close(conn: Connection | undefined): Promise<void> {
    if (!conn) return
    const clients = [conn.client, conn.connecting]
    conn.client = conn.connecting = undefined
    await Promise.allSettled(clients.map((c) => c?.close()))
  }

  /** Reconnects with the saved config if the servers were started (sync changed mcp.json). */
  async reload(): Promise<void> {
    if (this.started) await this.start()
  }

  async stop(): Promise<void> {
    const old = [...this.connections.values()]
    this.connections.clear()
    await Promise.all(old.map((c) => this.close(c)))
  }

  async saveServer(server: McpServerConfig): Promise<void> {
    const servers = loadMcpConfig().filter((s) => s.name !== server.name)
    servers.push(server)
    saveMcpConfig(servers)
    if (!this.started) return this.start(server.name)
    // Last, as in the file: the order decides which of two tools with one name keeps it.
    const old = this.connections.get(server.name)
    this.connections.delete(server.name)
    await this.close(old)
    await this.replace(server, true)
  }

  async remove(name: string): Promise<void> {
    saveMcpConfig(loadMcpConfig().filter((s) => s.name !== name))
    forgetSignIn(name)
    const old = this.connections.get(name)
    this.connections.delete(name)
    this.emitChanged()
    await this.close(old)
  }

  /** Signs in to one server in the browser and connects it; the others stay as they are. */
  async signIn(name: string): Promise<void> {
    const config = loadMcpConfig().find((s) => s.name === name)
    const conn = this.connections.get(name)
    if (!config || !conn) throw new Error(`No MCP server called ${name}`)
    await this.close(conn)
    conn.status = { name, state: 'connecting', toolCount: 0 }
    this.emitChanged()
    await this.connect(config, this.generation, true)
  }

  /** Forgets a server's sign-in and reconnects that server alone (it then asks to sign in again); the others stay connected. */
  async signOut(name: string): Promise<void> {
    forgetSignIn(name)
    const config = loadMcpConfig().find((s) => s.name === name)
    const conn = this.connections.get(name)
    if (!config || !conn || config.disabled) return
    await this.close(conn)
    conn.tools = []
    conn.status = { name, state: 'connecting', toolCount: 0 }
    this.emitChanged()
    await this.connect(config, this.generation, false)
  }

  /** Which server, and which of its tools, a model-facing name stands for right now. */
  binding(called: string): McpToolBinding | undefined {
    const found = this.addressed().find((a) => a.name === called)
    return found && { server: found.conn.config.name, tool: found.tool.name }
  }

  /**
   * Calls a tool by its model-facing name. With `bound` (what the name stood for when the model was
   * offered it), the call goes to that server's tool or nowhere: names shift when a server is turned
   * off or reconnects, and a call must never reach a different service than the one offered.
   * `signal` (the reply was stopped) ends the call and tells the server.
   */
  async callTool(called: string, args: Record<string, unknown>, bound?: McpToolBinding, signal?: AbortSignal): Promise<McpToolResult> {
    let conn: Connection | undefined
    let name: string
    if (bound) {
      conn = this.connections.get(bound.server)
      if (!conn?.client || !conn.tools.some((t) => t.name === bound.tool)) throw new Error(`${called} isn't available anymore: ${bound.server} was turned off or disconnected.`)
      name = bound.tool
    } else {
      const found = this.addressed().find((a) => a.name === called)
      conn = found?.conn
      if (!found || !conn?.client) throw new Error(`MCP tool not found: ${called}`)
      name = found.tool.name
    }
    const client = conn.client!
    const result = await client.callTool({ name, arguments: args }, undefined, { signal, timeout: NO_TIMEOUT })
    const content = (result.content as unknown[]) ?? []
    const uri = conn.ui?.get(name)?.resourceUri
    if (!uri) return { content, isError: Boolean(result.isError) }
    // The view gets the arguments and the full result, structuredContent included (the model only sees content).
    const appResult = { content, isError: Boolean(result.isError), ...(result.structuredContent !== undefined && fits(result.structuredContent) ? { structuredContent: result.structuredContent } : {}) }
    const def = conn.defs?.get(name)
    const app: McpAppRef = {
      server: conn.config.name,
      uri,
      tool: name,
      ...(def ? { toolDef: { name: def.name, ...(def.title ? { title: def.title } : {}), ...(def.description ? { description: def.description } : {}), inputSchema: def.inputSchema } } : {}),
      args: fits(args) ? args : {}, result: fits(appResult) ? appResult : { content: [], isError: appResult.isError } }
    // The model gets the result as text plus one fact: the user is looking at it in the app.
    const shown = { type: 'text', text: `[The user can see this result in the ${conn.config.name} app shown in the chat.]` }
    return { content: [...content, shown], isError: Boolean(result.isError), app }
  }

  private appConnection(server: string): Connection & { client: Client } {
    const conn = this.connections.get(server)
    if (!conn?.client) throw new Error(`${server} is not connected`)
    return conn as Connection & { client: Client }
  }

  /** An app's interface: its ui:// resource's HTML and what it may load. */
  async appResource(server: string, uri: string): Promise<McpAppResource> {
    if (!uri.startsWith('ui://')) throw new Error('Not an MCP App resource')
    const conn = this.appConnection(server)
    const read = await conn.client.readResource({ uri })
    const item = (read.contents ?? []).find((c) => c.uri === uri) ?? read.contents?.[0]
    if (!item) throw new Error(`${server} returned nothing for ${uri}`)
    if (item.mimeType && !item.mimeType.startsWith('text/html')) throw new Error(`${uri} is ${item.mimeType}, not an MCP App page`)
    const html = 'text' in item && typeof item.text === 'string' ? item.text : 'blob' in item && typeof item.blob === 'string' ? Buffer.from(item.blob, 'base64').toString('utf8') : ''
    if (!html) throw new Error(`${uri} has no HTML`)
    const ui = ((item._meta as { ui?: Record<string, unknown> } | undefined)?.ui ?? {}) as { csp?: McpAppResource['csp']; permissions?: Record<string, unknown>; prefersBorder?: unknown }
    const csp = cleanCsp(ui.csp)
    // The policy each app runs under, for anyone checking what an app may reach.
    console.info(`MCP App ${server} ${uri}: csp ${JSON.stringify(csp)}`)
    return {
      html,
      csp,
      permissions: Object.keys(ui.permissions ?? {}).filter((p) => ['camera', 'microphone', 'geolocation', 'clipboardWrite'].includes(p)),
      ...(typeof ui.prefersBorder === 'boolean' ? { prefersBorder: ui.prefersBorder } : {})
    }
  }

  /** A tool call from a server's own app: only that server's tools, and only those open to apps. */
  async appCallTool(server: string, name: string, args: Record<string, unknown>): Promise<{ content: unknown[]; structuredContent?: unknown; isError?: boolean }> {
    const conn = this.appConnection(server)
    const meta = conn.ui?.get(name)
    if (!meta) throw new Error(`${server} has no tool called ${name}`)
    if (!meta.visibility.includes('app')) throw new Error(`${name} is not available to apps`)
    const result = await conn.client.callTool({ name, arguments: args }, undefined, { timeout: NO_TIMEOUT })
    return { content: (result.content as unknown[]) ?? [], isError: Boolean(result.isError), ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}) }
  }

  /** tools/list for a server's own app: the tools open to apps. */
  appListTools(server: string): { tools: AppToolDef[] } {
    const conn = this.appConnection(server)
    return { tools: [...(conn.defs?.values() ?? [])].filter((d) => conn.ui?.get(d.name)?.visibility.includes('app')) }
  }

  /** resources/list for a server's own app. */
  async appListResources(server: string): Promise<unknown> {
    return this.appConnection(server).client.listResources()
  }

  /** resources/read for a server's own app. */
  async appReadResource(server: string, uri: string): Promise<unknown> {
    return this.appConnection(server).client.readResource({ uri })
  }

  /** Every connected server's prompts as / commands. */
  commands(): SlashCommand[] {
    return [...this.connections.values()].flatMap((c) =>
      (c.prompts ?? []).map((p) => ({
        name: `${slug(c.config.name)}:${slug(p.name)}`,
        description: p.description || `${p.name} from ${c.config.name}`,
        kind: 'mcp' as const,
        plugin: `MCP · ${c.config.name}`,
        ...(p.args.length ? { args: p.args.map((a) => (a.required ? `<${a.name}>` : `[${a.name}]`)).join(' ') } : {})
      }))
    )
  }

  /**
   * A typed "/server:prompt args": the prompt's text from the server, with
   * the words after the command given to its arguments in order (the last
   * one gets the rest). Null when no server has that prompt.
   */
  async runPrompt(text: string): Promise<{ name: string; text: string } | null> {
    const m = /^\/([\w.-]+):([\w.-]+)(?:\s+([\s\S]*))?$/.exec(text.trim())
    if (!m) return null
    const conn = [...this.connections.values()].find((c) => c.client && slug(c.config.name) === m[1].toLowerCase())
    const prompt = conn?.prompts?.find((p) => slug(p.name) === m[2].toLowerCase())
    if (!conn?.client || !prompt) return null
    const words = (m[3] ?? '').trim() ? (m[3] ?? '').trim().split(/\s+/) : []
    const args: Record<string, string> = {}
    prompt.args.forEach((a, i) => {
      const value = i === prompt.args.length - 1 ? words.slice(i).join(' ') : words[i]
      if (value) args[a.name] = value
    })
    const missing = prompt.args.filter((a) => a.required && !args[a.name])
    if (missing.length) throw new Error(`/${m[1]}:${m[2]} needs ${missing.map((a) => a.name).join(', ')}`)
    const result = await conn.client.getPrompt({ name: prompt.name, arguments: args })
    const parts = result.messages.map((msg) => {
      const c = msg.content as { type: string; text?: string; resource?: { text?: string; uri?: string } }
      const body = c.type === 'text' ? (c.text ?? '') : c.type === 'resource' ? (c.resource?.text ?? c.resource?.uri ?? '') : `[${c.type}]`
      return msg.role === 'assistant' ? `(Assistant:) ${body}` : body
    })
    return { name: `${m[1]}:${m[2]}`, text: parts.filter(Boolean).join('\n\n') }
  }

  private async connect(config: McpServerConfig, gen: number, interactive = false): Promise<void> {
    // This attempt owns the entry until another starts or the entry is replaced (the server turned off).
    const attempt = ++this.attempts
    const entry = this.connections.get(config.name)
    if (entry) entry.attempt = attempt
    const current = (): Connection | undefined => {
      const conn = this.connections.get(config.name)
      return gen === this.generation && conn && conn === entry && conn.attempt === attempt ? conn : undefined
    }
    const { Client, StdioClientTransport, getDefaultEnvironment, SSEClientTransport, StreamableHTTPClientTransport, ToolListChangedNotificationSchema, UnauthorizedError } = await import('./sdk')
    // Replaced while the SDK loaded: the newer attempt, or the server being off, has the entry now.
    if (!current()) return
    // Says Llama Run can show MCP Apps, so servers send their tools' interfaces.
    const client = new Client({ name: 'LlamaRun', version: '1.0.0' }, { capabilities: { extensions: { [MCP_APPS_EXTENSION]: { mimeTypes: [MCP_APP_MIME] } } } })
    if (entry) entry.connecting = client
    let status: McpServerStatus
    let offered: Awaited<ReturnType<typeof offeredBy>> | undefined
    const stderr = new StderrTail()
    try {
      if (config.mcpType === 'STDIO') {
        if (!config.data.Command) throw new Error('No command configured')
        const transport = new StdioClientTransport({
          command: config.data.Command,
          args: config.data.Arguments ?? [],
          env: { ...getDefaultEnvironment(), ...(config.data.EnvironmentVariables ?? {}) },
          stderr: 'pipe'
        })
        // Must be read, or a chatty server blocks once the pipe buffer fills.
        transport.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk))
        await client.connect(transport)
      } else {
        if (!config.data.URL) throw new Error('No URL configured')
        const url = new URL(config.data.URL)
        const auth = new McpOAuthProvider(config.name, interactive, undefined, endpointOf(config.data.URL))
        // Waits for the browser, then finishes signing in on the transport that asked.
        const finish = async (transport: { finishAuth(code: string): Promise<void> }): Promise<void> => {
          if (!interactive || !auth.code) throw new SignInNeeded('Sign in to use this server.')
          this.setStatus(current(), { name: config.name, state: 'signin', toolCount: 0, error: 'Finish signing in in your browser.' })
          await transport.finishAuth(await auth.code)
        }
        const streamable = new StreamableHTTPClientTransport(url, { authProvider: auth })
        try {
          await client.connect(streamable)
        } catch (err) {
          const status = httpStatus(err)
          // Some servers (Adobe's) answer a client that hasn't signed in with 403 instead of 401, so the
          // SDK never starts signing in. If the server publishes OAuth metadata, sign in the standard way.
          const metadata = status === 403 || status === 401 ? await protectedResourceMetadata(url) : undefined
          if (err instanceof UnauthorizedError) {
            await finish(streamable)
            await client.connect(new StreamableHTTPClientTransport(url, { authProvider: auth }))
          } else if (metadata && auth.tokens()) {
            throw new Error(`${config.name} refused Llama Run (HTTP ${status}) even though it's signed in. The server may only accept the apps it has approved. Sign out and in again from Settings > MCP to retry.`)
          } else if (metadata) {
            if (!interactive) throw new SignInNeeded('Sign in to use this server.')
            const result = await authorize(auth, url, metadata)
            if (result === 'REDIRECT') {
              if (!auth.code) throw new SignInNeeded('Sign in to use this server.')
              this.setStatus(current(), { name: config.name, state: 'signin', toolCount: 0, error: 'Finish signing in in your browser.' })
              await authorize(auth, url, metadata, await auth.code)
            }
            try {
              await client.connect(new StreamableHTTPClientTransport(url, { authProvider: auth }))
            } catch (again) {
              const s = httpStatus(again)
              if (s === 403 || s === 401) throw new Error(`${config.name} refused Llama Run (HTTP ${s}) after signing in. The server may only accept the apps it has approved.`)
              throw again
            }
          } else {
            // Older servers only speak SSE.
            const sse = new SSEClientTransport(url, { authProvider: auth })
            try {
              await client.connect(sse)
            } catch (sseErr) {
              if (!(sseErr instanceof UnauthorizedError)) throw sseErr
              await finish(sse)
              await client.connect(new SSEClientTransport(url, { authProvider: auth }))
            }
          }
        }
      }
      offered = await offeredBy(client, config.name)
      status = { name: config.name, state: 'connected', toolCount: offered.tools.length }
    } catch (err) {
      await client.close().catch(() => undefined)
      const message = err instanceof Error ? err.message : String(err)
      if (err instanceof SignInNeeded || err instanceof UnauthorizedError) {
        status = { name: config.name, state: 'signin', toolCount: 0, error: err instanceof SignInNeeded ? message : 'Sign in to use this server.' }
      } else {
        // "Connection closed" alone says nothing; the server's own output usually does.
        const detail = stderr.lines()
        if (detail) console.warn(`MCP server ${config.name} failed:\n${detail}`)
        status = { name: config.name, state: 'error', toolCount: 0, error: detail ? `${message}\n${detail}` : message }
      }
    }

    const conn = current()
    if (entry?.connecting === client) entry.connecting = undefined
    if (!conn) {
      // A newer start(), a newer attempt, or turning the server off replaced this connection while it connected.
      await client.close().catch(() => undefined)
      return
    }
    conn.status = status
    if (offered) {
      Object.assign(conn, offered, { client })
      const since = Date.now()
      client.onclose = () => this.dropped(conn, client, since, stderr.lines())
      client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        const now = await offeredBy(client, config.name).catch(() => undefined)
        if (!now || conn.client !== client) return
        Object.assign(conn, now, { status: { ...conn.status, toolCount: now.tools.length } })
        this.emitChanged()
      })
    }
    this.emitChanged()
  }

  /** A server that went away by itself (its process ended): its tools go, and it's started again if it had been running. */
  private dropped(conn: Connection, client: Client, since: number, detail: string): void {
    if (conn.client !== client) return // let go on purpose (see close)
    const { name } = conn.config
    const again = Date.now() - since >= STEADY_MS
    Object.assign(conn, { client: undefined, tools: [], prompts: [] })
    conn.status = again ? { name, state: 'connecting', toolCount: 0 } : { name, state: 'error', toolCount: 0, error: [`${name} stopped.`, detail].filter(Boolean).join('\n') }
    this.emitChanged()
    if (again) void this.connect(conn.config, this.generation)
  }

  /** A status while still connecting, if this connection is still the current one. */
  private setStatus(conn: Connection | undefined, status: McpServerStatus): void {
    if (!conn) return
    conn.status = status
    this.emitChanged()
  }

  private emitChanged(): void {
    this.emit('changed', this.statuses())
  }
}

export const mcp = new McpManager()
