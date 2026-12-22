// Types shared by the main process, preload bridge and renderer windows.

export interface Settings {
  isFirstRun: boolean
  selectedModel: string
  /** Peak opacity (0-100) of the loading gradient behind the overlay. */
  appOpacity: number
  startupEnabled: boolean
  /** Electron accelerator string, e.g. "CommandOrControl+Shift+A". */
  hotkey: string
  /** Plugin folder id -> enabled. Missing entries default to enabled. */
  pluginsEnabled: Record<string, boolean>
  /** Plugin id -> permissions the user approved. Plugins without an entry wait for consent. */
  pluginGrants: Record<string, PluginPermission[]>
  /** Plugin id -> source folder, for plugins linked for development instead of copied. */
  pluginLinks: Record<string, string>
  /**
   * Lowercased Python module -> the plugin that owns it (and so its data folder, which is named
   * by the module). A newer plugin with the same module never takes it over.
   */
  pluginModules: Record<string, string>
  windowWidthPct: number
  windowHeightPct: number
  /**
   * Minutes of inactivity after which the hotkey overlay starts a fresh chat
   * instead of continuing the last one. 0 = always continue.
   */
  overlayNewChatAfterMinutes: number
  /** The model sees saved memories and may add, change or remove them. */
  memoryEnabled: boolean
  /** Installed skills are offered to the model. */
  skillsEnabled: boolean
  /** Skill folder name -> true when turned off. Missing entries are on. */
  skillsDisabled: Record<string, boolean>
  /** Skill folder name -> its scripts run without asking. */
  skillsTrusted: Record<string, boolean>
  /** Old form of commandRules: exact commands the user chose "Always allow" for. Moved into commandRules on first use. */
  allowedCommands: string[]
  /** Which shell commands run without asking (allow) or never run (deny), like OpenCode's permission rules. */
  commandRules: CommandRule[]
  /** Plugin tools ("plugin:<id>/<tool>") and Llama Run's open_file/open_url ("llama-run/<tool>") the user chose "Always allow" for. */
  allowedTools: string[]
  /** After a reply with many tool calls, a cheap model proposes a skill or memories to keep (shown under the reply). */
  reviewAfterTasks: boolean
  /** A Windows notification when a reply that used tools finishes, or a chat needs an approval, while Llama Run isn't focused. */
  notifyWhenDone: boolean
  /** Windows: commands the model runs can change files only in the workspace and the chat's folder (low integrity). */
  commandSandbox: boolean
  /** MCP servers whose apps show without asking first ("Always allow"). */
  mcpAppsTrusted: string[]
  /** Tool calls a reply needs before it's reviewed. */
  reviewMinToolCalls: number
  /** Summarise older messages when a chat gets close to the model's context window. */
  autoCompact: boolean
  /** Compact when the conversation fills this share (percent) of the model's window. */
  autoCompactPercent: number
  /** Most recent user turns kept word for word when compacting. */
  /** Per-model overrides, by model id. */
  modelContext: Record<string, ModelContextOverride>
  /** The model may operate apps on this PC (computer use, through Cua Driver). */
  computerUse: boolean
  /** Send window screenshots to models that can see images. */
  computerScreenshots: boolean
  /** Apps the user chose "Always allow" for (lower case, without .exe). */
  computerAllowedApps: string[]
  /** Apps Llama Run must never control, matched by name. */
  computerBlockedApps: string[]
  /** Send usage data (feature counts, linked to the account when signed in; never messages or files). */
  telemetryEnabled: boolean
  /** Appearance: plum-tinted glass instead of the neutral grey (colours only). */
  tintedGlass: boolean
  /** Verified marketplace plugins update themselves when the new version asks for nothing more. */
  pluginAutoUpdate: boolean
}

export interface ModelContextOverride {
  /** Context window in tokens to use instead of what the model reports. */
  contextTokens?: number
  /** Compact at this percent for this model instead of the default. */
  compactAtPercent?: number
  /** How hard this model thinks by default (a chat can choose its own). Absent: the model's own default. */
  thinking?: ThinkingChoice
}

/** How hard a cloud thinking model thinks, least to most. Each model takes some of these (its card's `thinking.levels`). */
export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high'

/** A thinking setting: a cloud level, or `off`/`on` for local models (Ollama's `think`). */
export type ThinkingChoice = ThinkingLevel | 'off' | 'on'

/** What a model reads and writes (its model card). */
export type ModelModality = 'text' | 'image' | 'video' | 'audio' | 'pdf'

/** The context window a model gets, and where the number came from. */
export interface ModelContextInfo {
  model: string
  tokens: number
  source: 'override' | 'model' | 'fallback'
  /** What the model itself reports, if anything. */
  reported?: number
  compactAtPercent: number
}

/** Estimated tokens of the next request, by part. */
export interface ContextBreakdown {
  conversation: number
  instructions: number
  /** Every tool definition sent with each request (built-in, MCP and plugin tools). */
  tools: number
  toolCount: number
  /** Attached documents and images in the history (counted apart from the conversation). */
  attachments?: number
  /** MCP tools listed by name only behind tool_search, not sent in full. */
  deferredTools?: number
}

/** One request as the provider counted it, next to the estimate of its parts. */
export interface RequestUsage {
  at: number
  model: string
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  /** The estimate of what the request carried, taken when the reply started. */
  parts?: ContextBreakdown
}

export interface ContextUsage extends ModelContextInfo {
  /** Estimated tokens the next request would use. */
  used: number
  percent: number
  breakdown?: ContextBreakdown
  /** The request size that triggers auto-compaction (the smaller of its share of the window and a fixed cap). */
  compactAtTokens?: number
  /** What the chat has used so far, as providers counted it. */
  spent?: TokenUsage
  /** The chat's latest requests, newest last (this session only). */
  requests?: RequestUsage[]
}

/** Tokens counted by the provider, summed over requests. */
export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  /** Input tokens read from the provider's prompt cache (cheaper). */
  cachedInputTokens: number
  /** Output tokens a thinking model spent thinking. */
  reasoningTokens: number
  requests: number
}

/** One day's usage per model. */
export interface UsageDay {
  /** YYYY-MM-DD, local time. */
  day: string
  models: Record<string, TokenUsage>
}

/** Older messages of a chat replaced, for the model, by a summary. */
export interface ChatCompaction {
  summary: string
  /** Messages up to and including this one are covered by the summary. */
  throughMessageId: string
  createdAt: number
  tokensBefore: number
  tokensAfter: number
  /** Started by /compact or the menu, not by the threshold. */
  manual?: boolean
}

export type ChatRole = 'user' | 'assistant'
export type MessageStatus = 'streaming' | 'done' | 'error' | 'cancelled'

export interface ChatToolCall {
  name: string
  server: string
}

/** Text the model wrote, between its tool calls. */
export interface TextPart {
  type: 'text'
  text: string
}

/** One tool call in a reply: what was asked, and what came back. */
/** An image a tool returned. The chat window asks for it by id (chats:toolImage). */
export interface ToolImage {
  id: string
  width: number
  height: number
}

export interface ToolPart {
  type: 'tool'
  id: string
  name: string
  server: string
  /** The model's arguments (long values cut). */
  args?: Record<string, unknown>
  status: 'running' | 'done' | 'error'
  /** The result as text, cut to a few KB for storage; images are kept apart (`images`). */
  result?: string
  /** Images the tool returned (a screenshot, a generated picture), kept as files on this PC. */
  images?: ToolImage[]
  /** agent_run: the tool calls the agent made, in order. */
  steps?: ToolStep[]
  /** agent_run, agent_message: the sub-agent it started or talked to (Chat.agents). */
  agent?: string
  /** session_start, session_message, session_stop: the sub-session (a chat) it started or talked to. */
  session?: string
  /** An MCP App: the tool's own interface, shown with its result. */
  app?: McpAppRef
}

/**
 * A tool call whose server ships an interface for it (the MCP Apps extension,
 * io.modelcontextprotocol/ui): the ui:// resource to show and what the view
 * needs, the call's arguments and result.
 */
export interface McpAppRef {
  server: string
  uri: string
  tool: string
  /** The tool's definition, which the view gets as toolInfo (apps check its inputSchema). */
  toolDef?: { name: string; title?: string; description?: string; inputSchema: Record<string, unknown> }
  args: Record<string, unknown>
  result?: { content: unknown[]; structuredContent?: unknown; isError?: boolean }
}

/** Origins an MCP App may use, from its resource's _meta.ui.csp. */
export interface McpAppCsp {
  connectDomains?: string[]
  resourceDomains?: string[]
  frameDomains?: string[]
  baseUriDomains?: string[]
}

/** An MCP App's interface, read from its server (resources/read on the ui:// URI). */
export interface McpAppResource {
  html: string
  csp: McpAppCsp
  /** Browser features it asked for (camera, microphone, geolocation, clipboardWrite). */
  permissions: string[]
  prefersBorder?: boolean
}

export interface ToolStep {
  name: string
  status: 'done' | 'error'
  /** A short hint of what the call was about. */
  hint?: string
}

/** What the model thought on the way (a thinking model's summary of its reasoning), shown in place; never sent back to it. */
export interface ThinkingPart {
  type: 'thinking'
  text: string
}

/** Something the user sent to a reply while it was working (a steer), shown where the model got it. */
export interface SteerPart {
  type: 'steer'
  text: string
  /** A sub-agent's or sub-session's answer (or a parent chat's message) that arrived while the reply was working, not the user's words. */
  agent?: AgentRef
}

/**
 * Who sent a message that isn't the user's: a sub-agent of this chat, a
 * sub-session (a chat this one started), or the parent chat that started this one.
 */
export interface AgentRef {
  /** The sub-agent's id, or the chat's. */
  id: string
  name: string
  kind?: 'session' | 'parent'
}

/**
 * A sub-agent the model started with agent_run: its own conversation with a
 * model, kept with the chat. The model can run it in the background and keep
 * talking to it (agent_message); the chat window shows it in the side panel.
 */
export interface SubAgent {
  id: string
  /** A few words for the panel ("Check the API docs"). */
  name: string
  model: string
  /** Only reading and looking things up (plan mode, or the model asked). */
  readOnly?: boolean
  /** Runs while the main reply carries on; its answer comes back as a message. */
  background?: boolean
  status: 'running' | 'done' | 'error' | 'stopped'
  /** Its conversation: the tasks and messages it was given, and its replies with their tool calls. */
  messages: ChatMessage[]
  /** The main reply that started it. */
  parentMessageId: string
  createdAt: number
  updatedAt: number
}

/** An assistant reply in the order it happened: text, tool, text, tool, ... */
export type MessagePart = TextPart | ToolPart | ThinkingPart | SteerPart

/** A message typed while a reply was running: sent when it ends, or (steer) into its next tool round. */
export interface QueuedMessage {
  id: string
  text: string
  /** Waiting to go into the running reply's next tool round. */
  steer?: boolean
}

/** A file sent with a message. Images go to vision models; documents are read as text. */
export interface ChatAttachment {
  id: string
  kind: 'image' | 'document'
  name: string
  mimeType: string
  size: number
  /** Images: data: URL (downscaled before sending). */
  dataUrl?: string
  /** Documents: the text the model reads (may be cut short; see `truncated`). */
  text?: string
  truncated?: boolean
  /** PDFs: number of pages. */
  pages?: number
  /** Documents: where the attached file is kept (Llama Run's Attachments folder). */
  path?: string
}

export interface ChatMessage {
  id: string
  role: ChatRole
  /** What is displayed. For user messages, exactly what was typed. */
  content: string
  /** User messages: the text actually sent, if a plugin rewrote it. */
  prompt?: string
  status: MessageStatus
  model?: string
  /** Assistant messages: a cloud server took the request, so this conversation left this computer. */
  reachedCloud?: boolean
  error?: string
  errorCode?: GenerationErrorCode
  /** Assistant messages: why generation was cancelled. */
  note?: string
  /** Assistant messages: the app closed or crashed while it was being written; the chat offers Continue. */
  interrupted?: boolean
  /**
   * Assistant messages being written: the cloud model turn in progress (its id, which the server keeps it under
   * if the app is cut off) and where it starts in `parts` (how many parts, and the last one's text length).
   */
  round?: { id: string; parts: number; tail: number }
  /** Tools the reply used, in order. Kept with `parts` for plugins and older chats. */
  tools?: ChatToolCall[]
  /**
   * Assistant messages: the reply as it happened, text and tool calls in
   * order. `content` holds the same text joined, for copying and plugins.
   * Older chats don't have it.
   */
  parts?: MessagePart[]
  /** After a long task: a skill and memories the review proposes keeping, until the user keeps or dismisses them. */
  suggestions?: TaskSuggestions
  /** The user's files this reply changed or created with its file tools (undo can put them back). */
  changedFiles?: string[]
  /** How many files "Undo file changes" put back. */
  undoneFiles?: number
  /** User messages sent by a plugin (e.g. a voice assistant) rather than typed. */
  via?: { plugin: string; voice?: boolean; remote?: boolean }
  /** Assistant messages, while streaming: the tool call the model is writing ("Editing studio.py"). Never saved. */
  drafting?: string
  /** Images and documents sent with it (or posted by a plugin). */
  attachments?: ChatAttachment[]
  /**
   * Assistant messages a plugin posted itself, not written by a model. `offline`: the plugin hadn't the
   * "network" permission when it posted, so the message is shown without reaching the internet (see
   * shared/offlineMessage.ts).
   */
  from?: { plugin: string; offline?: true }
  /** "Llama Run fixed <plugin>: <what> · Undo": a line about a change Llama Run made to a plugin. */
  repair?: { pluginId: string; plugin: string; version: string; previous: string; what: string; verb: 'fixed' | 'changed' | 'put back'; undone?: boolean }
  /** User messages that ran a skill as a /command: the model gets its instructions instead of the typed text. */
  skill?: { name: string; instructions: string }
  /** User messages a hook sent (a Stop hook's feedback), not typed. */
  hook?: HookEvent
  /** User messages carrying a sub-agent's or sub-session's answer (or a parent chat's message) to the model, not typed. */
  agent?: AgentRef
  /** User messages that were edited: every version, each with the replies that followed it (‹ 1/2 ›). */
  versions?: MessageVersion[]
  /** Which of `versions` is showing. */
  version?: number
  /** Assistant messages: written while the chat was in plan mode (the label under it says so). */
  plan?: boolean
  /** Assistant messages: how long the reply took, start to finish (ms). */
  durationMs?: number
  createdAt: number
}

/** A messaging app's connection, as Settings > Channels shows it. */
export interface ChannelStatus {
  id: 'telegram' | 'discord'
  label: string
  /** A bot token is saved. */
  configured: boolean
  connected: boolean
  botName?: string
  /** People allowed to use the bot. */
  paired: { peer: string; name: string; username?: string }[]
  /** People who messaged the bot and are waiting for the user to allow or block them (for an hour). */
  pending: { peer: string; name: string; username?: string; text: string; at: number }[]
  /** People the bot ignores. */
  blocked: { peer: string; name: string; username?: string }[]
  error?: string
  /** What the bot's / menu last did: how many commands, for whom, confirmed or not. */
  menu?: string
  /** Links that help set it up: add the bot to a server, open a chat with it. */
  links?: { label: string; url: string }[]
  deliverRoutines: boolean
}

/** What a Claude Code plugin would add, shown before installing. */
export interface BundlePreview {
  name: string
  description: string
  version?: string
  skills: string[]
  /** Slash commands (installed as /command skills). */
  commands: string[]
  /** Agent files (installed as skills). */
  agents: string[]
  /** "Event (matcher): command" for each hook. */
  hooks: string[]
  /** "name: command" for each MCP server. */
  mcpServers: string[]
}

/** An installed Claude Code plugin and what it added, so it can be removed. */
export interface BundleInfo {
  name: string
  description: string
  root: string
  installedAt: number
  skills: string[]
  mcpServers: string[]
  /** False when turned off: its skills, hooks and MCP servers are off too. Absent means on. */
  enabled?: boolean
  /** While turned off: its skills and MCP servers the user had already turned off, which turning it on leaves off. */
  offBefore?: { skills: string[]; mcpServers: string[] }
  /** The hooks it added to hooks.json, exactly as added: what turning it off or removing it takes out. */
  hooks?: HookConfig
}

export type HookEvent = 'SessionStart' | 'UserPromptSubmit' | 'PreToolUse' | 'PostToolUse' | 'Stop'

export interface HookHandler {
  type: 'command'
  command: string
  /** Seconds before it's stopped (default 60). */
  timeout?: number
}

/** Claude Code's hooks format: per event, groups of commands with an optional tool-name matcher. */
export type HookConfig = Partial<Record<HookEvent, { matcher?: string; hooks: HookHandler[] }[]>>

/** One version of an edited user message and the messages that followed it then. */
export interface MessageVersion {
  content: string
  attachments?: ChatAttachment[]
  skill?: { name: string; instructions: string }
  createdAt: number
  tail: ChatMessage[]
}

export interface Chat {
  id: string
  title: string
  model: string
  createdAt: number
  updatedAt: number
  messages: ChatMessage[]
  /** Kept in memory only: never written to disk or listed (a plugin chose not to save it). */
  ephemeral?: boolean
  /** The latest summary of older messages the model sees instead of them. */
  compaction?: ChatCompaction
  /** Started by "Install with AI": the model may read web pages and run approved commands. */
  installer?: boolean
  /** How hard the model thinks in this chat, chosen in the chat box. Absent: the model's default from Model settings. */
  thinking?: ThinkingChoice
  /** Plan mode: the model only reads and looks things up; nothing on the PC changes until it's turned off. */
  plan?: boolean
  /** What runs without asking outside plan mode (absent: manual). */
  permissionMode?: PermissionMode
  /** The folder this chat works in (see Project). */
  project?: string
  /** Synced to the account even though only local models answered (the user chose to). Chats a cloud model answered always sync. */
  synced?: boolean
  /** MCP tools the model loaded with tool_search, in load order; sent with every later request of this chat. */
  loadedTools?: string[]
  /** Loaded tools sent in short form: the ones loaded before a compaction (tool_search restores one in full). */
  shortTools?: string[]
  /** Sub-agents the model started in this chat, oldest first. */
  agents?: SubAgent[]
  /**
   * A sub-session: the chat whose model started it (session_start), the reply that did, and what it calls that
   * chat (its title then, or a neutral name when the title wasn't to leave this computer).
   */
  parent?: { chatId: string; messageId?: string; title: string }
}

/**
 * What a chat may do without asking, picked in the chat box (Plan mode is the third choice, kept in `plan`):
 * manual asks before file changes outside the chat's folder and before commands no rule allows; accept-edits
 * also writes files anywhere except protected places (Windows, programs, Llama Run's own data) without asking.
 */
export type PermissionMode = 'manual' | 'accept-edits'

/** Chosen in the chat box before a chat exists; goes with its first message. */
export interface ChatSetup {
  plan?: boolean
  permissionMode?: PermissionMode
  project?: string
}

/** One version of a marketplace plugin (GET /api/v1/plugins/{id}). */
export interface MarketplaceVersion {
  version: string
  url: string
  /** Hex SHA-256 of the .zip; a download that doesn't match is refused. */
  sha256: string
  size?: number
  sdkVersion?: string
  permissions: string[]
  /** What it adds: commands, tools, MCP servers, skills, surfaces. */
  contributes: Record<string, string[]>
  /** Ed25519 signature by the publisher of the signed statement (id, version, minVersion, sha256). */
  signature?: string
  /** The lowest version that may be installed after this one (signed; protects against rollbacks). */
  minVersion?: string
  releasedAt?: string
  notes?: string
}

/** A plugin in the marketplace, with its latest version (GET /api/v1/plugins). */
export interface MarketplacePlugin {
  id: string
  name: string
  description: string
  publisher: string
  /** Reviewed by LlamaRun: verified plugins may update themselves. */
  verified: boolean
  icon?: string
  homepage?: string
  tags: string[]
  installs: number
  latest: MarketplaceVersion
  /** The publisher's Ed25519 public key (base64, 32 bytes). Remembered at first install; later versions must be signed with it. */
  publisherKey?: string
}

/** What a plugin update check found and did. */
export interface PluginUpdateCheck {
  checkedAt: number
  /** Verified plugins that updated themselves. */
  updated: { id: string; name: string; version: string }[]
  /** Newer versions waiting for the user (unverified, new permissions, or changed here). */
  available: { id: string; name: string; version: string }[]
  failed: { id: string; name: string; version: string; error: string }[]
}

/** Where updating the app stands (Settings > General, the tray menu). */
export interface UpdateStatus {
  /** unsupported: a development build, which never updates itself. */
  state: 'unsupported' | 'idle' | 'checking' | 'downloading' | 'ready' | 'error'
  /** The running version. */
  version: string
  /** The newer version being downloaded or ready to install. */
  available?: string
  /** Download progress, 0 to 100. */
  progress?: number
  checkedAt?: number
  error?: string
}

/** What syncs with the account. */
export type SyncKind = 'settings' | 'chats' | 'mcp' | 'skills' | 'plugins'

/** Where sync stands on this computer (Settings > General). Signed in means synced. */
export interface SyncStatus {
  /** off: signed out. */
  state: 'off' | 'idle' | 'syncing' | 'error'
  lastSyncedAt?: number
  error?: string
  /** Chats or skills too big to sync. */
  skipped?: number
  /** Chats changed on two computers at once since launch; both versions were kept. */
  conflicts?: number
  /** Chats only local models answered, kept on this computer until the user syncs them. */
  localChats?: number
  /**
   * After syncing chosen records (one chat, or every local chat): how many the account now has as
   * they are here, how many still wait (offline, a reply running, an error) and how many are too large.
   */
  requested?: { synced: number; waiting: number; tooLarge: number }
}

/** A chat whose messages match a search, with the best matching bit. */
export interface ChatSearchHit {
  chatId: string
  title: string
  updatedAt: number
  /** 1-based message number. */
  message: number
  role: ChatRole
  snippet: string
}

export interface ChatSummary {
  id: string
  title: string
  /** Its project folder, for grouping in the sidebar. */
  project?: string
  model: string
  updatedAt: number
  messageCount: number
  preview: string
  generating: boolean
  /** A sub-session: the chat that started it. */
  parent?: string
}

/** Streaming updates for one chat, broadcast to every window showing it. */
export type ChatEvent =
  | { type: 'queue'; chatId: string; items: QueuedMessage[] }
  | { type: 'steer'; chatId: string; messageId: string; text: string; agent?: AgentRef }
  | { type: 'message'; chatId: string; message: ChatMessage }
  | { type: 'delta'; chatId: string; messageId: string; text: string }
  /** More of the model's thinking, streamed like `delta`. */
  | { type: 'thinking'; chatId: string; messageId: string; text: string }
  /** A tool call started; `part` is its card (status "running"). */
  | { type: 'tool'; chatId: string; messageId: string; tool: ChatToolCall; part?: ToolPart }
  /** The model is writing a tool call ("Editing studio.py"); null once it's done or something else happens. */
  | { type: 'drafting'; chatId: string; messageId: string; label: string | null }
  /** A tool call finished: the same part, with its result. */
  | { type: 'tool-done'; chatId: string; messageId: string; part: ToolPart }
  | { type: 'update'; chatId: string; message: ChatMessage }
  | { type: 'chat'; chat: Chat }
  /** Something is happening to the chat before a reply starts (compacting it). */
  | { type: 'status'; chatId: string; status: 'compacting' | null }
  /** The model is waiting for the user to allow a command or script (null: answered). */
  | { type: 'approval'; chatId: string; request: ApprovalRequest | null }
  /** A sub-agent changed: `agent` without its messages, and the messages that changed (added or updated, by id). */
  | { type: 'agent'; chatId: string; agent: Omit<SubAgent, 'messages'>; messages: ChatMessage[] }

/** A shell command rule: `pattern` matches a whole command, `*` matching anything; a pattern ending in " *" also matches the command alone. */
export interface CommandRule {
  pattern: string
  effect: 'allow' | 'deny'
}

export type ApprovalAnswer = 'once' | 'chat' | 'always' | 'deny'

/** "May the model run this?", shown as a card in the chat, like Claude Code's permission prompt. */
export interface ApprovalRequest {
  id: string
  title: string
  /** What exactly will run, shown in monospace. */
  command: string
  /** Where it runs, and anything else worth knowing. */
  detail: string
  /** Label of the "always" button, e.g. "Always allow this skill". Empty: no such button (the request always asks). */
  alwaysLabel: string
  /** Label of an "allow for the rest of this chat" button, when there is one. */
  chatLabel?: string
  /** "question": the model asks the user (title) to pick one of `options`, or to type an answer when `other`.
   *  "plan": the model asks to leave plan mode; `detail` is its plan in Markdown.
   *  "change": the model proposes a change to review (a plugin it improved); `detail` is Markdown with the diff. */
  kind?: 'question' | 'plan' | 'change'
  options?: string[]
  other?: boolean
}

export interface AppearanceInfo {
  platform: string
  /** Windows accent colour as #rrggbb, when available. */
  accentColor: string | null
  /** The window has a Mica/Acrylic backdrop, so surfaces may be translucent. */
  material: boolean
}

export type ModelProvider = 'gemini' | 'openai' | 'ollama'

export type ModelCapability = 'tools' | 'vision' | 'thinking' | 'fast' | 'search'

/** Cloud models: which plan can use the model. */
export type ModelTier = 'free' | 'pro'
/** Cloud models: release channel. `dev` models are hidden in packaged builds. */
export type ModelStatus = 'stable' | 'preview' | 'dev'

export interface ModelInfo {
  id: string
  name: string
  provider: ModelProvider
  cloud: boolean
  /** One-line summary shown on model cards. */
  description?: string
  capabilities?: ModelCapability[]
  /** Cloud models: plan required to use the model. */
  tier?: ModelTier
  /** Cloud models: maximum context length in tokens. */
  contextWindow?: number
  /** Cloud models: release channel. */
  status?: ModelStatus
  /** Local models: size on disk in bytes. */
  size?: number
  /** Local models, e.g. "8B". */
  parameters?: string
  /** Local models, e.g. "Q4_K_M". */
  quantization?: string
  family?: string
  /** Local models: when it was downloaded or last updated (ms). */
  modifiedAt?: number
  /** Cloud models, from the provider's model card. */
  maxOutputTokens?: number
  inputs?: ModelModality[]
  outputs?: ModelModality[]
  /** Levels the model takes, least to most, and its own default (absent: the provider decides). */
  thinking?: { levels: ThinkingLevel[]; default?: ThinkingLevel }
  /** The provider's supported features, e.g. "search-grounding", "code-execution". */
  features?: string[]
  /** Last model update, "YYYY-MM". */
  updated?: string
  /** "YYYY-MM". */
  knowledgeCutoff?: string
  /** The provider retires or reroutes the model on `on` ("YYYY-MM-DD"), to `replacement` when given. */
  deprecated?: { on: string; replacement?: string }
}

export interface ModelGroup {
  provider: ModelProvider
  label: string
  models: ModelInfo[]
}

export interface ModelCatalog {
  groups: ModelGroup[]
  ollamaRunning: boolean
}

export type PlanTier = 'free' | 'pro'
export type PlanStatus = 'active' | 'pending' | 'halted' | 'cancelled' | 'none'

/** The account's LlamaRun subscription (from GET /api/v1/me). */
export interface PlanInfo {
  tier: PlanTier
  status: PlanStatus
  /** ISO date the current paid period ends (renewal, or end of access when cancelled). */
  currentPeriodEnd: string | null
}

/** Cloud model requests made in the current billing period (each request to a cloud model counts, tool rounds included). */
export interface UsageInfo {
  used: number
  limit: number
  /** ISO date the counter resets. */
  periodEnd: string
}

export interface UserProfile {
  signedIn: boolean
  name: string
  email: string
  photoURL: string
  /** Absent when signed out or when the server predates /api/v1/me. */
  plan?: PlanInfo
  usage?: UsageInfo
}

/** Something the model remembers about the user, shown to it on every turn. */
/** A prompt Llama Run runs on a schedule (Hermes' cron, OpenCode's /schedule), each run a turn in its own chat. */
export interface Routine {
  id: string
  prompt: string
  /** As the user wrote it: "daily 9:00", "every 2h", "in 30m", a cron expression… */
  when: string
  /** Next run (ms); null once a one-time routine has run. */
  next: number | null
  paused?: boolean
  createdAt: number
  lastRun?: number
  lastStatus?: 'done' | 'error' | 'stopped'
  /** The chat its runs go into, made by the first run. */
  chatId?: string
  model?: string
  /** A run notifies only when it calls notify_user (OpenClaw's heartbeat): "tell me if X changes" stays silent otherwise. */
  quiet?: boolean
  /** When the run going now started; none while it isn't running. */
  runningSince?: number
}

/** What the review after a long task proposes keeping. */
export interface TaskSuggestions {
  skill?: { name: string; description: string; body: string }
  memories?: { text: string; kind: MemoryKind }[]
}

/** user: a lasting fact about the user; note: something the model learned that helps later. */
export type MemoryKind = 'user' | 'note'

export interface MemoryItem {
  id: string
  text: string
  /** Who wrote it: 'user', 'model', or a plugin's name. */
  source: string
  /** Missing on older memories: those starting with "User" are about the user. */
  kind?: MemoryKind
  createdAt: number
  updatedAt: number
}

/** An installed skill: a folder with a SKILL.md the model can load and scripts it can run. */
/** shared: ~/.agents/skills (every agent); claude: ~/.claude/skills; app: Llama Run's old private folder. */
export type SkillLocation = 'shared' | 'claude' | 'app' | 'plugin'

export interface SkillInfo {
  /** Folder name inside the Skills directory. */
  id: string
  name: string
  description: string
  enabled: boolean
  /** Its scripts run without asking first. */
  trusted: boolean
  /** Synced from the user's other computer and not opened here yet: its scripts don't run until it is. */
  unopenedFromSync?: boolean
  folder: string
  location: SkillLocation
  /** The plugin it comes with (location "plugin"); it goes when the plugin is turned off or removed. */
  plugin?: string
  /** Where it was installed from (a link, ZIP or folder), if known. */
  source?: string
  /** The /command that runs it from the chat box. */
  command: string
  /** Shown after the command while typing it, e.g. "[file] [format]" (argument-hint). */
  argumentHint?: string
  /** Listed in the / menu (user-invocable, default true). */
  userInvocable: boolean
  /** The model may load it on its own (not disable-model-invocation). */
  modelInvocable: boolean
  /** Python files the model may run. */
  scripts: string[]
  /** Every file in the skill, relative to its folder. */
  files: string[]
  hasRequirements: boolean
  /** pip could not install its requirements. */
  requirementsError?: string
  installedAt?: number
}

/** A /command in the chat box: built in, or added by a plugin. */
export interface SlashCommand {
  name: string
  description: string
  kind: 'builtin' | 'plugin' | 'skill' | 'mcp'
  /** Who provides it: 'Llama Run', a plugin's name, or where a skill comes from. */
  plugin: string
  /** Text after the name, e.g. "[focus]". */
  args?: string
}

export type McpType = 'STDIO' | 'SSE'

/** Same on-disk shape as the WinUI app's mcp.json entries. */
export interface McpServerConfig {
  name: string
  mcpType: McpType
  /** Turned off: kept in mcp.json, but not started, and its tools aren't offered. */
  disabled?: boolean
  data: {
    Command?: string | null
    Arguments?: string[]
    EnvironmentVariables?: Record<string, string>
    URL?: string | null
  }
}

export interface McpServerStatus {
  name: string
  /** signin: it needs the user to sign in (error says what to do). disabled: the user turned it off. */
  state: 'connecting' | 'connected' | 'error' | 'disconnected' | 'signin' | 'disabled'
  error?: string
  toolCount: number
}

export interface McpToolInfo {
  name: string
  description: string
  server: string
  inputSchema: Record<string, unknown>
  /** Llama Run knows the tool only reads (its own reading tools), so plan mode keeps it. */
  readOnly?: boolean
  /** The server says the tool only reads (MCP readOnlyHint): it may run while a plan waits for the user's OK. */
  readOnlyHint?: boolean
}

export interface McpDirectoryServer {
  id: string
  name: string
  description: string
  longDescription?: string
  submittedBy?: string
  category?: string
  author?: string
  email?: string
  verified?: boolean
  tags?: string[]
  requiresAuth?: boolean
  documentationUrl?: string
  repositoryUrl?: string
  features?: string[]
  isOpenSource?: boolean
  serverConfig?: unknown
}

export interface McpDirectoryQuery {
  search?: string
  cursor?: string | null
  /** Skip the cache and ask the directory server. */
  fresh?: boolean
}

export interface McpDirectoryPage {
  servers: McpDirectoryServer[]
  nextCursor: string | null
  /** When this page was fetched from the directory (ms). */
  cachedAt?: number
  /** Served from an old cache entry; the page may refresh it in the background. */
  stale?: boolean
}

export type PluginPermission =
  | 'hooks'
  | 'llm'
  | 'chats'
  | 'mcp'
  | 'tools'
  | 'install'
  | 'network'
  | 'subprocess'
  | 'filesystem'
  | 'native'
  | 'microphone'
  | 'clipboard'
  | 'windows'
  | 'memory'
  | 'skills'
  | 'context'
  | 'appearance'
  | 'commands'
  | 'usage'
  | 'renderers'
  | 'buttons'
  | 'statusbar'
  | 'pages'
  | 'attachments'
  | 'search'
  | 'unrestricted'

/** A result a plugin's search provider shows under the overlay's input box (SDK 1.10). */
export interface PluginSearchResult {
  plugin: string
  pluginName: string
  /** The provider that returned it, and its label. */
  provider: string
  providerLabel: string
  id: string
  title: string
  subtitle?: string
  /** A Lucide icon name. */
  icon?: string
  /** A data URL drawn instead of the icon. */
  image?: string
  /** Preselected, so Enter runs it instead of asking the model. */
  primary: boolean
  score: number
}

/** Where a plugin's button sits (SDK 1.6). */
export type PluginButtonPlace = 'message' | 'composer' | 'sidebar'

/** Everything running plugins added to the chat window and Settings (SDK 1.6). */
export interface PluginSurfaces {
  /** Fenced code blocks in replies with this language are drawn by the plugin. */
  renderers: { plugin: string; pluginName: string; language: string; label: string }[]
  buttons: { plugin: string; pluginName: string; id: string; where: PluginButtonPlace; label: string; icon?: string; tooltip?: string }[]
  statusItems: { plugin: string; pluginName: string; id: string; text: string; icon?: string; tooltip?: string; clickable: boolean }[]
  /** Entries in the chat box's attach menu. */
  attachSources: { plugin: string; pluginName: string; id: string; label: string; icon?: string }[]
  settingsPages: { plugin: string; pluginName: string; id: string; title: string; icon?: string }[]
  /** Tools whose calls the plugin that offers them draws itself. `server` is the plugin's name, as on tool parts. */
  toolCards: { plugin: string; server: string; tool: string }[]
}

/** What a plugin's button gets when it is clicked. */
export interface PluginButtonContext {
  chatId: string | null
  messageId?: string
  messageText?: string
  role?: 'user' | 'assistant'
  /** Composer buttons: what is typed in the chat box. */
  draft?: string
}

/** A tool call, as a plugin's tool card sees it. */
export interface PluginToolCall {
  args: Record<string, unknown>
  result?: string
  status: 'running' | 'done' | 'error'
}

/** A file an attachment source returned, turned into an attachment by the chat box. */
export interface PluginAttachmentFile {
  name: string
  mimeType: string
  /** Text files. */
  text?: string
  /** Anything else, base64. */
  data?: string
}

export interface PermissionInfo {
  id: PluginPermission
  label: string
  description: string
  risk: 'low' | 'medium' | 'high'
  /** False for permissions that are declared for the user's information only. */
  enforced: boolean
}

export type PluginState = 'stopped' | 'starting' | 'running' | 'crashed' | 'error' | 'needs-consent' | 'disabled'

/** What a plugin installed as an app may do beyond its window, when the user allows it (SDK 1.9). */
export type PluginAppPermission = 'always_on_top' | 'shortcut' | 'notifications' | 'tray'

/** A plugin's app: what its manifest declares and whether it is installed (Start menu and desktop). */
export interface PluginAppInfo {
  /** Name of its shortcuts and window. */
  name: string
  /** Declared with "app" in plugin.json (otherwise any of its windows can still be installed). */
  declared: boolean
  /** The action that opens its window, when one does (otherwise the window it opens as it starts, or its app panel). */
  opensWith?: string
  installed: boolean
  /** App permissions it declares, with what they mean. */
  permissions: { id: PluginAppPermission; label: string; description: string }[]
  /** The ones the user allowed. */
  granted: PluginAppPermission[]
  /** Its keyboard shortcut, when it declares one. */
  shortcut?: string
  /** Installed: the icon its shortcuts and window use (its app icon, icon.png or its initial), as a data: URL. */
  icon?: string
}

export interface PluginInfo {
  /** Folder name inside the Plugins directory (or the link name). */
  id: string
  name: string
  description: string
  version: string
  author: string
  sdkVersion: string
  module: string
  actions: string[]
  enabled: boolean
  loaded: boolean
  state: PluginState
  error?: string
  folder: string
  /** data: URL of icon.png if the plugin ships one. */
  icon?: string
  /** Permissions the manifest asks for (['unrestricted'] for legacy 1.0 plugins). */
  permissions: PluginPermission[]
  /** Requested permissions the user approved. */
  granted: PluginPermission[]
  legacy: boolean
  dependencies: Record<string, string>
  /** Methods other plugins can call. */
  services: string[]
  /** Tools it offers your models (with the "tools" permission). */
  tools: string[]
  /** Event topics the plugin listens to. */
  subscriptions: string[]
  hooks: string[]
  panels: string[]
  hasSettings: boolean
  /** Runs from its source folder (Link for development). */
  linked: boolean
  /** Permissions the sandbox recently had to refuse (so the user can see why something failed). */
  blocked: PluginPermission[]
  /** Failures in the last day (crashes, failed loads, hooks or tools that threw), when there were any. */
  failures?: number
  /** This version is one Llama Run's model changed here (plugin_evolve): updates don't replace it on their own. */
  evolved?: boolean
  /** Its app (SDK 1.9), when it declares one or is installed as one. */
  app?: PluginAppInfo
}

/** One failure in a plugin's health log. */
export interface PluginHealthEvent {
  at: number
  kind: 'crash' | 'load' | 'hook' | 'tool' | 'error'
  message: string
  /** What failed (e.g. "tool capture_screen", "on_load"), when the plugin said. */
  part?: string
  signature?: FailureSignature
  /** The failing tool call's arguments (for trying it again; never shown to the model). */
  args?: Record<string, unknown>
  /** Who made the failing call, so trying it again is theirs too (a model's call stays the model's). */
  caller?: 'user' | 'model'
  /** What the user allowed during that call (core actions, see coreActions.actionKey): trying it again doesn't ask for them. */
  allowed?: string[]
  /** The chat the call was made in: deleting it takes the arguments along. */
  chatId?: string
}

/**
 * A failure without the data it failed on: the exception type, the frames in the plugin's
 * own files, and the message cut to letters, digits and _ (at most 40).
 */
export interface FailureSignature {
  type: string
  frames: { file: string; line: number; function: string }[]
  message: string
  /** The installed package (top-level module in .deps) the failure went through last, if any. */
  package?: string
}

/** A plugin's recent failures, for the version that's installed. */
export interface PluginHealth {
  version: string
  events: PluginHealthEvent[]
  /** Failures per part for this version (all of them, not only the kept events). */
  counts?: Record<string, number>
}

/** A change Llama Run made to a plugin, for its Changes list. */
export interface PluginChange {
  at: number
  version: string
  previous: string
  /** What it does, in a few words ("reads Ollama's new reply format"). */
  what: string
  /** Made on its own (a repair), or because you asked in chat. */
  by: 'auto' | 'chat' | 'you'
  /** Undone, put back because the same failure came back or it reached somewhere new, or not carried over by an update. */
  undone?: 'you' | 'recurred' | 'reach' | 'update'
  /** A declared setting Llama Run moved (no new version): Undo sets it back. */
  setting?: { key: string; from: number | boolean; to: number | boolean }
  /** Only a note ("Built in since 1.1"): nothing to undo. */
  note?: boolean
}

/** A newer release of a library a plugin uses that would fix a failure, but is too new to install by itself. */
export interface PluginUpgradeOffer {
  package: string
  from: string
  to: string
  /** When the release was published on PyPI. */
  releasedAt: number
}

/** A change that waits for you on the plugin page (Fix). */
export interface PluginFix {
  id: string
  at: number
  /** The version it was written against. */
  version: string
  what: string
  /** Why it waits, in plain words. */
  reasons: string[]
  diff: string
}

/** Self-repair state for one plugin (the plugin page's Changes and Fix lists, and its switch). */
export interface PluginRepairState {
  /** "Let Llama Run improve this plugin". */
  enabled: boolean
  /** It can be changed by Llama Run at all (AI-built, not bundled, not linked). */
  eligible: boolean
  /** "Keep this plugin on this computer": its repairs, changes and rebuilds run on a local model only. */
  local: boolean
  changes: PluginChange[]
  fixes: PluginFix[]
  /** "A fix for <plugin> is N days old · Update now". */
  upgrades: PluginUpgradeOffer[]
}

/** An earlier version of a plugin kept for going back to. */
export interface PluginVersionInfo {
  version: string
  savedAt: number
}

export interface PluginInspection {
  /** Folder or .zip the user picked. */
  source: string
  kind: 'folder' | 'zip' | 'link'
  id: string
  name: string
  version: string
  author: string
  description: string
  sdkVersion: string
  permissions: PermissionInfo[]
  /** Already installed under the same id: its version and grants, to show what's new. */
  existing?: { version: string; granted: PluginPermission[] }
  hasRequirements: boolean
  /** What it adds (SDK 1.7 "contributes"): commands, tools, MCP servers, skills, panels. */
  contributes?: Record<string, string[]>
  /** From the marketplace: signed by its publisher. */
  signed?: boolean
  /** It declares an app (SDK 1.9): its name and the app permissions it asks for. */
  app?: { name: string; permissions: PluginAppPermission[] }
}

/** One node of a plugin UI tree (see llamarun.ui). Callback props are `{ $cb: id }`. */
export interface UiNode {
  type: string
  props?: Record<string, unknown>
  children?: UiNode[]
}

export interface PluginSettingsView {
  pluginId: string
  schema: UiNode[] | null
  values: Record<string, unknown>
}

export type HudIndicator = 'none' | 'spinner' | 'pulse' | 'bars' | 'dot' | 'error'

export interface HudItem {
  key: string
  plugin: string
  title: string
  text: string
  indicator: HudIndicator
  level: number
  position: 'bottom' | 'top'
}

export interface ToastItem {
  key: string
  plugin: string
  message: string
  description?: string
  kind: 'info' | 'success' | 'warning' | 'error'
  duration: number
}

export interface HudSnapshot {
  huds: HudItem[]
  toasts: ToastItem[]
}

export interface PluginDialogRequest {
  id: string
  plugin: string
  icon?: string
  kind: 'alert' | 'confirm' | 'form'
  title: string
  message?: string
  fields?: UiNode[]
  confirmLabel?: string
  cancelLabel?: string
  destructive?: boolean
}

export interface PluginViewInit {
  viewId: string
  pluginId: string
  pluginName: string
  title: string
  /** Python-built panel. */
  tree?: UiNode
  /** TSX panel: URL of the compiled bundle and its stylesheet. */
  bundle?: string
  stylesheet?: string
  state?: Record<string, unknown>
  appearance: AppearanceInfo & { dark: boolean }
  error?: string
  /** This window as an app (SDK 1.9). */
  app?: PluginViewAppState
}

/** What a panel window shows about its app: installed, and whether it is the app's window. */
export interface PluginViewAppState {
  installed: boolean
  /** This window is the installed app's window (its own taskbar icon). */
  isApp: boolean
  /** Kept above other windows (needs the always_on_top app permission). */
  pinned: boolean
  canPin: boolean
}

export interface PluginRuntimeStatus {
  state: 'starting' | 'running' | 'stopped' | 'unavailable'
  pythonPath: string
  pythonVersion?: string
  error?: string
}

export type GenerationErrorCode =
  | 'OLLAMA_UNAVAILABLE'
  | 'NOT_AUTHENTICATED'
  | 'NO_MODEL'
  /** The model needs a paid plan (HTTP 402). */
  | 'PLAN_REQUIRED'
  /** The monthly cloud message allowance is used up (HTTP 429). */
  | 'QUOTA_EXCEEDED'
  | 'UNKNOWN'

/** Where to open a dropdown window: an element's rect in the opening page's coordinates. */
export interface MenuAnchor {
  x: number
  y: number
  width: number
  height: number
}

/** The overlay's model menu closed: what was chosen, if anything. */
export interface OverlayModelMenuPayload {
  chosen: string | null
}

export interface OverlayShownPayload {
  opacity: number
  /** The overlay is never shorter than this (px); short content is padded to it. */
  minHeight: number
  /** The tallest the overlay may grow (px); longer conversations scroll inside it. */
  maxHeight: number
  /** Chat the overlay should display (null = start fresh). */
  chatId: string | null
}
