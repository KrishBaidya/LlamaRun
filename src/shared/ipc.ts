import type {
  AppearanceInfo,
  McpAppResource,
  BundleInfo,
  BundlePreview,
  ChannelStatus,
  ChatSetup,
  PermissionMode,
  HookConfig,
  QueuedMessage,
  Chat,
  ChatAttachment,
  ApprovalAnswer,
  ApprovalRequest,
  ContextUsage,
  ChatEvent,
  ChatSearchHit,
  MarketplacePlugin,
  PluginHealth,
  PluginRepairState,
  PluginUpdateCheck,
  PluginVersionInfo,
  UpdateStatus,
  SyncStatus,
  ChatSummary,
  McpDirectoryPage,
  McpDirectoryQuery,
  McpDirectoryServer,
  McpServerConfig,
  McpServerStatus,
  HudSnapshot,
  MemoryItem,
  Routine,
  ModelContextInfo,
  ModelCatalog,
  MenuAnchor,
  OverlayModelMenuPayload,
  OverlayShownPayload,
  PermissionInfo,
  PluginAttachmentFile,
  PluginSearchResult,
  PluginButtonContext,
  PluginDialogRequest,
  PluginInfo,
  PluginInspection,
  PluginPermission,
  PluginRuntimeStatus,
  PluginSettingsView,
  PluginSurfaces,
  PluginToolCall,
  Settings,
  SkillInfo,
  SlashCommand,
  ThinkingChoice,
  UiNode,
  UserProfile,
  PluginAppPermission
} from './types'
import type { TerminalData, TerminalExit, TerminalInfo, TerminalStart } from './terminal'

/**
 * Request/response channels (ipcRenderer.invoke <-> ipcMain.handle).
 * The key is the channel name; the preload bridge exposes each one as
 * `window.llamarun.<namespace>.<method>`.
 */
export interface InvokeChannels {
  'app:openExternal': (url: string) => void
  'app:openSettings': (route?: string) => void
  'app:quit': () => void
  'app:appearance': () => AppearanceInfo
  'app:openChat': (chatId?: string | null) => void

  'settings:get': () => Settings
  'settings:set': (patch: Partial<Settings>) => Settings
  'settings:reset': () => Settings
  'settings:hotkeyStatus': () => { active: string | null; requested: string }

  'models:list': (options?: { force?: boolean }) => ModelCatalog

  'chats:list': () => ChatSummary[]
  /** Chats whose messages match the words, best first (the side pane's Search). */
  'chats:search': (query: string) => ChatSearchHit[]
  'chats:get': (id: string) => Chat | null
  'chats:rename': (id: string, title: string) => void
  'chats:delete': (id: string) => void
  'chats:setModel': (id: string, model: string) => void
  /** How hard the model thinks in this chat; null goes back to the model's default. */
  'chats:setThinking': (id: string, thinking: ThinkingChoice | null) => void
  /** Sends a user message; creates the chat when chatId is null. Returns the chat id. */
  'chats:send': (chatId: string | null, text: string, model?: string, attachments?: ChatAttachment[], thinking?: ThinkingChoice, setup?: ChatSetup) => string
  /** The agent a chat runs as; null for none. */
  /** Plan mode on or off for a chat. */
  'chats:setPlan': (id: string, plan: boolean) => void
  /** What a chat does without asking outside plan mode (and plan mode off). */
  'chats:setPermissionMode': (id: string, mode: PermissionMode) => void
  /** The folder a chat works in; null for none. */
  'chats:setProject': (id: string, folder: string | null) => void
  /** Asks for a folder; its path, or null if cancelled. */
  'chats:pickFolder': () => string | null
  'chats:cancel': (chatId: string) => void
  /** Re-runs the last user message (after an error or to get a new answer). */
  'chats:retry': (chatId: string) => void
  /** Save the chat as Markdown or a self-contained HTML page; the path, or null if cancelled. */
  'chats:export': (chatId: string) => string | null
  /** A message typed while the reply runs: sent when it ends. */
  'chats:queue': (chatId: string, text: string) => void
  /** Send a queued message into the running reply now. */
  'chats:steer': (chatId: string, id: string) => void
  'chats:unqueue': (chatId: string, id: string) => void
  'chats:queued': (chatId: string) => QueuedMessage[]
  /** An image a tool returned, as a data: URL; null when it isn't on this PC. */
  'chats:toolImage': (id: string) => string | null
  'chats:stopAgent': (chatId: string, agentId: string) => boolean
  'chats:revealFile': (chatId: string, path: string) => void
  /** Edit one of the user's messages: the chat forks there and replies again; the old branch is kept. */
  'chats:edit': (chatId: string, messageId: string, text: string, undoFiles?: boolean, confirmed?: boolean) => { later: { path: string; by: string }[] } | undefined
  /** Show another version of an edited message, with its replies. */
  'chats:switchVersion': (chatId: string, messageId: string, index: number) => void
  /** Answers the model's request to run a command or script in this chat. */
  'chats:answerApproval': (id: string, answer: ApprovalAnswer) => void
  /** The open run request for a chat, if any. */
  /** Asked by a window each time it shows another chat (null: a new one), so this is also how main knows which chat it shows. */
  'chats:pendingApproval': (chatId: string | null) => ApprovalRequest | null
  /**
   * Puts back the files a reply (or a background sub-agent's turn) changed with its file tools. When that would
   * also lose later edits to the same files, nothing changes and they're returned; `confirmed` undoes anyway.
   */
  'chats:undoFiles': (chatId: string, messageId: string, confirmed?: boolean) => { later: { path: string; by: string }[] } | undefined
  /** Answers the model's question card with the option picked or the text typed. */
  'chats:answerQuestion': (id: string, text: string) => void
  /** Keeps a suggestion from the review after a task (the skill, or memory number n), or dismisses them all. */
  'chats:keepSuggestion': (chatId: string, messageId: string, what: 'skill' | number | 'dismiss') => void
  /** Summarises the older messages now (like /compact). */
  'chats:compact': (chatId: string, instructions?: string) => void
  /** How full the model's context window is for this chat (or a new one) with this model. */
  'chats:contextUsage': (chatId: string | null, model: string) => ContextUsage
  /** Context windows of these models (for the Models page). */
  'models:context': (models: string[]) => ModelContextInfo[]

  /** Reads a document the user attached (PDF, Word, text, code…) into text for the model. */
  'attachments:read': (name: string, mimeType: string, bytes: Uint8Array) => ChatAttachment

  'memory:list': () => MemoryItem[]
  /** Scheduled prompts. */
  'channels:status': () => ChannelStatus[]
  /** Connects a bot with the token the user pasted; throws if it doesn't work. */
  'channels:connect': (id: 'telegram' | 'discord', token: string) => ChannelStatus[]
  'channels:disconnect': (id: 'telegram' | 'discord') => ChannelStatus[]
  'channels:approve': (id: 'telegram' | 'discord', peer: string) => ChannelStatus[]
  'channels:block': (id: 'telegram' | 'discord', peer: string) => ChannelStatus[]
  'channels:unpair': (id: 'telegram' | 'discord', peer: string) => ChannelStatus[]
  'channels:setDeliver': (on: boolean) => ChannelStatus[]
  /** Reads a Claude Code plugin (a link or folder) and says what it would add; nothing is installed yet. */
  'bundles:inspect': (input: string) => { token: string; preview: BundlePreview }
  'bundles:install': (token: string) => BundleInfo[]
  'bundles:cancel': (token: string) => void
  'bundles:list': () => BundleInfo[]
  'bundles:remove': (name: string) => BundleInfo[]
  /** Turns a Claude Code plugin off or on, with its skills, hooks and MCP servers. */
  'bundles:setEnabled': (name: string, enabled: boolean) => BundleInfo[]
  'hooks:get': () => HookConfig
  /** Saves the hooks (Claude Code's format); throws saying what's wrong. */
  'hooks:save': (config: HookConfig) => HookConfig
  /** Claude Code's own hooks from ~/.claude/settings.json, or null. */
  'hooks:claudeCode': () => HookConfig | null
  'routines:list': () => Routine[]
  'routines:add': (prompt: string, when: string, quiet?: boolean) => Routine[]
  'routines:setQuiet': (id: string, quiet: boolean) => Routine[]
  'routines:act': (id: string, action: 'pause' | 'resume' | 'remove' | 'run' | 'stop') => Routine[]
  'memory:add': (text: string) => MemoryItem[]
  'memory:update': (id: string, text: string) => MemoryItem[]
  'memory:remove': (id: string) => MemoryItem[]
  'memory:clear': () => MemoryItem[]

  'skills:list': () => SkillInfo[]
  /** Installs the skills found at a link (GitHub, GitLab, git, .zip, SKILL.md), a .zip file or a folder. */
  'skills:install': (source: string) => SkillInfo[]
  /** Opens a chat where the model reads the source's README and installs it, asking before each command. */
  'skills:installWithAi': (source: string) => void
  /** Picks a .zip/.skill file or a folder to install from. */
  'skills:pick': (kind: 'zip' | 'folder') => string | null
  'skills:remove': (id: string) => SkillInfo[]
  'skills:setEnabled': (ids: string[], enabled: boolean) => SkillInfo[]
  'skills:setTrusted': (id: string, trusted: boolean) => SkillInfo[]
  'skills:openFolder': (id?: string) => void

  /** Built-in and plugin /commands for the chat box. */
  'commands:list': () => SlashCommand[]

  'overlay:hide': () => void
  /** A file picker is opening from the overlay: don't hide it when focus moves to the picker. */
  'overlay:holdOpen': () => void
  /** The overlay's content changed height; the window follows it (within its limits). */
  'overlay:resize': (height: number) => void
  /** Opens the overlay's model dropdown (its own window) under the given button. */
  'modelMenu:open': (anchor: MenuAnchor, value: string) => void
  'modelMenu:choose': (model: string) => void
  'modelMenu:close': () => void
  'modelMenu:resize': (height: number) => void
  'overlay:setChat': (chatId: string | null) => void
  /** The plugin marketplace: what it has (optionally matching a search), and a version downloaded, checked and read for the permission review. */
  'marketplace:list': (query?: string) => MarketplacePlugin[]
  'marketplace:download': (id: string, version?: string) => PluginInspection
  /** App updates: where they stand, look now, and restart into a downloaded version. */
  'updates:status': () => UpdateStatus
  'updates:check': () => UpdateStatus
  'updates:install': () => void
  /** Sync with the account (always on when signed in): where it stands, sync now, and sync the chats only local models answered (all of them, or one). */
  'sync:status': () => SyncStatus
  'sync:now': () => SyncStatus
  'sync:localChats': () => SyncStatus
  'sync:chat': (chatId: string) => SyncStatus
  /** The tray flyout: hide it, and follow its content's height. */
  'tray:hide': () => void
  'tray:resize': (height: number) => void

  'onboarding:finish': (mode: 'signin' | 'skip') => void

  'auth:signIn': () => void
  'auth:signOut': () => void
  'auth:profile': () => UserProfile

  /** Opens the website's pricing page to subscribe to Pro. */
  'account:openUpgrade': () => void
  /** Opens the website's account page (manage or cancel the subscription). */
  'account:openAccount': () => void
  /** Re-reads plan and usage from the server. */
  'account:refresh': () => UserProfile

  'mcp:list': () => McpServerConfig[]
  'mcp:status': () => McpServerStatus[]
  'mcp:saveServer': (server: McpServerConfig) => void
  'mcp:remove': (name: string) => void
  /** Turns one server off (kept, not started, its tools not offered) or back on. */
  'mcp:setEnabled': (name: string, enabled: boolean) => void
  'mcp:signIn': (name: string) => void
  'mcp:signOut': (name: string) => void
  'mcp:directory': (query: McpDirectoryQuery) => McpDirectoryPage
  'mcp:clearDirectoryCache': () => void
  'mcp:directoryServer': (id: string) => McpDirectoryServer
  'mcpApps:resource': (server: string, uri: string) => McpAppResource
  'mcpApps:callTool': (server: string, name: string, args: Record<string, unknown>) => { content: unknown[]; structuredContent?: unknown; isError?: boolean }
  'mcpApps:readResource': (server: string, uri: string) => unknown
  'mcpApps:listTools': (server: string) => unknown
  'mcpApps:listResources': (server: string) => unknown
  'mcpApps:message': (chatId: string, server: string, text: string) => void
  'mcpApps:setContext': (chatId: string, server: string, text: string) => void
  'mcpApps:registerTools': (chatId: string, viewId: string, server: string, tools: unknown) => void
  'mcpApps:unregisterTools': (viewId: string) => void
  'mcpApps:appToolResult': (requestId: string, result: unknown) => void
  'mcp:readme': (id: string) => string | null
  'mcp:configFromDirectory': (server: McpDirectoryServer) => McpServerConfig

  'plugins:list': () => PluginInfo[]
  'plugins:runtime': () => PluginRuntimeStatus
  'plugins:setEnabled': (id: string, enabled: boolean) => PluginInfo[]
  'plugins:reload': (id?: string) => PluginInfo[]
  'plugins:remove': (id: string) => PluginInfo[]
  /** Self-updating plugins: look for updates now (verified ones update themselves), earlier versions kept, going back to one, and recent failures. */
  'plugins:checkUpdates': () => PluginUpdateCheck
  'plugins:versions': (id: string) => PluginVersionInfo[]
  'plugins:rollback': (id: string, version: string) => PluginInfo[]
  'plugins:health': (id: string) => PluginHealth | null
  /** Llama Run's own changes to a plugin: its Changes and Fix lists and the "Let Llama Run improve this plugin" switch. */
  'plugins:repairs': (id: string) => PluginRepairState
  'plugins:setRepairEnabled': (id: string, enabled: boolean) => PluginRepairState
  'plugins:setRepairLocal': (id: string, local: boolean) => PluginRepairState
  'plugins:applyFix': (id: string, fixId: string) => PluginRepairState
  'plugins:dismissFix': (id: string, fixId: string) => PluginRepairState
  'plugins:undoChange': (id: string, version: string) => PluginInfo[]
  /** "Update now": install the newer release of a library that's offered, without waiting for it to age. */
  'plugins:upgradeNow': (id: string, pkg: string) => PluginRepairState
  /** Pick a plugin folder/.zip (or a folder to link for development) and read it without installing. */
  'plugins:inspect': (kind: PluginInspection['kind']) => PluginInspection | null
  /** Install a plugin returned by plugins:inspect with the permissions the user approved. */
  'plugins:install': (source: string, kind: PluginInspection['kind'], grants: PluginPermission[]) => PluginInfo[]
  /** The user dismissed a plugin's review: its download (bytes and temp file) is dropped. */
  'plugins:discard': (source: string, kind: PluginInspection['kind']) => void
  'plugins:setGrants': (id: string, grants: PluginPermission[]) => PluginInfo[]
  'plugins:permissionCatalog': () => PermissionInfo[]
  'plugins:settings': (id: string) => PluginSettingsView
  'plugins:saveSettings': (id: string, values: Record<string, unknown>) => PluginSettingsView
  'plugins:openFolder': () => void
  'plugins:openDataFolder': (id: string) => void
  'plugins:runAction': (id: string, action: string) => void
  /** What running plugins added to the chat window and Settings (SDK 1.6). */
  'plugins:surfaces': () => PluginSurfaces
  /** HTML for a fenced code block a plugin draws, or null when no plugin draws its language. */
  'plugins:renderBlock': (language: string, code: string) => string | null
  /** A plugin's button was clicked; composer buttons may return text for the chat box. */
  'plugins:clickButton': (plugin: string, id: string, context: PluginButtonContext) => string | null
  'plugins:clickStatus': (plugin: string, id: string) => void
  /** HTML for a tool call's card, from the plugin that offers the tool, or null for the usual card. */
  'plugins:renderToolCard': (server: string, tool: string, call: PluginToolCall) => string | null
  /** Files from a plugin's attach-menu entry. */
  'plugins:attach': (plugin: string, id: string, chatId: string | null) => PluginAttachmentFile[]
  /** Results from plugins' search providers for what is typed in the overlay (SDK 1.10). */
  /** `shown`: the results the overlay shows now, kept pickable until the new list replaces them. */
  'plugins:search': (query: string, shown?: { plugin: string; provider: string; id: string }[]) => PluginSearchResult[]
  /** A search result was picked; the plugin may hand back text for the input box (the overlay then stays open). */
  'plugins:searchSelect': (plugin: string, provider: string, id: string) => string | null
  /** A plugin's Settings page: its current tree. */
  'plugins:page': (plugin: string, id: string) => UiNode | null
  /** A callback in a plugin's Settings page. */
  'plugins:pageEvent': (plugin: string, id: string, event: string, payload: unknown, handler?: string) => unknown
  /** Apps (SDK 1.9): install a plugin as an app (Start menu and desktop), remove it, open it, and its app permissions. */
  /** `action`: the action that opens its window, for a plugin that doesn't declare one (none: starting it opens it). */
  'plugins:installApp': (id: string, action?: string | null) => PluginInfo[]
  'plugins:removeApp': (id: string) => PluginInfo[]
  'plugins:openApp': (id: string) => void
  'plugins:setAppPermissions': (id: string, granted: PluginAppPermission[]) => PluginInfo[]
  /** Which action opens an installed app's window (null: starting the plugin opens it). */
  'plugins:setAppAction': (id: string, action: string | null) => PluginInfo[]

  'hud:get': () => HudSnapshot
  'hud:click': (key: string) => void
  'hud:dismiss': (key: string) => void
  'hud:setInteractive': (interactive: boolean) => void

  'pluginDialog:get': (id: string) => PluginDialogRequest | null
  'pluginDialog:resolve': (id: string, value: unknown) => void
  'pluginDialog:resize': (id: string, height: number) => void
  /**
   * The chat window's terminal (src/main/terminal): the user's own shell. Only the chat window that
   * started a terminal can type into it, resize it or end it, and only it hears what the shell writes.
   */
  'terminal:start': (request: TerminalStart) => TerminalInfo
  'terminal:write': (id: string, data: string) => void
  'terminal:resize': (id: string, cols: number, rows: number) => void
  /** The renderer drew this many characters of output: the shell may write more. */
  'terminal:ack': (id: string, chars: number) => void
  /** It has the keyboard (or lost it): the model's pastes never land in it. */
  'terminal:focus': (id: string, focused: boolean) => void
  /** The draft it was started for became this chat: deleting the chat ends it. */
  'terminal:setChat': (id: string, chatId: string) => void
  'terminal:kill': (id: string) => void
}

/** Main -> renderer push channels. */
export interface EventChannels {
  'chat:event': ChatEvent
  /** Sent only to the window that started the terminal. */
  'terminal:data': TerminalData
  'terminal:exit': TerminalExit
  'chats:changed': ChatSummary[]
  'chat:open': string | null
  'overlay:shown': OverlayShownPayload
  'overlay:modelMenu': OverlayModelMenuPayload
  /** The tray flyout opened: refresh its status and recent chats. */
  'tray:shown': void
  'updates:changed': UpdateStatus
  'sync:changed': SyncStatus
  'modelMenu:show': { value: string }
  'auth:changed': UserProfile
  'settings:changed': Settings
  'mcp:changed': McpServerStatus[]
  'plugins:changed': PluginInfo[]
  /** A plugin's settings form or values changed (payload: plugin id). */
  'plugins:settingsChanged': string
  'plugins:surfaces': PluginSurfaces
  'plugins:pageTree': { plugin: string; id: string; tree: UiNode }
  'hud:state': HudSnapshot
  'settings:navigate': string
  'memory:changed': MemoryItem[]
  'routines:changed': Routine[]
  'channels:changed': ChannelStatus[]
  'skills:changed': SkillInfo[]
  'commands:changed': SlashCommand[]
  /** The model calls a tool an open MCP App offers; the chat window passes it to the app. */
  'mcpApps:callAppTool': { requestId: string; viewId: string; name: string; args: Record<string, unknown> }
}

export type InvokeChannel = keyof InvokeChannels
export type EventChannel = keyof EventChannels

type Namespace<C extends string> = C extends `${infer N}:${string}` ? N : never
type MethodsOf<N extends string> = {
  [C in InvokeChannel as C extends `${N}:${infer M}` ? M : never]: (
    ...args: Parameters<InvokeChannels[C]>
  ) => Promise<Awaited<ReturnType<InvokeChannels[C]>>>
}

export type LlamaRunApi = {
  [N in Namespace<InvokeChannel>]: MethodsOf<N>
} & {
  on<E extends EventChannel>(channel: E, listener: (payload: EventChannels[E]) => void): () => void
  platform: string
  /** The user's language when it isn't English (src/main/locale.ts). */
  locale?: string
  /** Paths of files dropped or picked in the page (Electron's webUtils). */
  files: { pathFor(file: File): string }
}

/** Runtime list of channels so the preload can build the bridge without duplicating it. The compiler reports one that is missing. */
export const INVOKE_CHANNELS = Object.keys({
  'app:openExternal': true,
  'app:openSettings': true,
  'app:quit': true,
  'app:appearance': true,
  'app:openChat': true,
  'settings:get': true,
  'settings:set': true,
  'settings:reset': true,
  'settings:hotkeyStatus': true,
  'models:list': true,
  'chats:list': true,
  'chats:search': true,
  'chats:get': true,
  'chats:rename': true,
  'chats:delete': true,
  'chats:setModel': true,
  'chats:setThinking': true,
  'chats:send': true,
  'chats:setPlan': true,
  'chats:setPermissionMode': true,
  'chats:setProject': true,
  'chats:pickFolder': true,
  'chats:cancel': true,
  'chats:retry': true,
  'chats:export': true,
  'chats:queue': true,
  'chats:steer': true,
  'chats:unqueue': true,
  'chats:queued': true,
  'chats:toolImage': true,
  'chats:stopAgent': true,
  'chats:revealFile': true,
  'chats:edit': true,
  'chats:switchVersion': true,
  'chats:compact': true,
  'chats:answerApproval': true,
  'chats:pendingApproval': true,
  'chats:keepSuggestion': true,
  'chats:answerQuestion': true,
  'chats:undoFiles': true,
  'chats:contextUsage': true,
  'models:context': true,
  'attachments:read': true,
  'memory:list': true,
  'channels:status': true,
  'channels:connect': true,
  'channels:disconnect': true,
  'channels:approve': true,
  'channels:block': true,
  'channels:unpair': true,
  'channels:setDeliver': true,
  'bundles:inspect': true,
  'bundles:install': true,
  'bundles:cancel': true,
  'bundles:list': true,
  'bundles:remove': true,
  'bundles:setEnabled': true,
  'hooks:get': true,
  'hooks:save': true,
  'hooks:claudeCode': true,
  'routines:list': true,
  'routines:add': true,
  'routines:setQuiet': true,
  'routines:act': true,
  'memory:add': true,
  'memory:update': true,
  'memory:remove': true,
  'memory:clear': true,
  'skills:list': true,
  'skills:install': true,
  'skills:installWithAi': true,
  'skills:pick': true,
  'skills:remove': true,
  'skills:setEnabled': true,
  'skills:setTrusted': true,
  'skills:openFolder': true,
  'commands:list': true,
  'overlay:hide': true,
  'overlay:holdOpen': true,
  'overlay:resize': true,
  'modelMenu:open': true,
  'modelMenu:choose': true,
  'modelMenu:close': true,
  'modelMenu:resize': true,
  'overlay:setChat': true,
  'tray:hide': true,
  'tray:resize': true,
  'marketplace:list': true,
  'marketplace:download': true,
  'updates:status': true,
  'updates:check': true,
  'updates:install': true,
  'sync:status': true,
  'sync:now': true,
  'sync:localChats': true,
  'sync:chat': true,
  'onboarding:finish': true,
  'auth:signIn': true,
  'auth:signOut': true,
  'auth:profile': true,
  'account:openUpgrade': true,
  'account:openAccount': true,
  'account:refresh': true,
  'mcp:list': true,
  'mcp:status': true,
  'mcp:saveServer': true,
  'mcp:remove': true,
  'mcp:setEnabled': true,
  'mcp:signIn': true,
  'mcp:signOut': true,
  'mcp:directory': true,
  'mcp:clearDirectoryCache': true,
  'mcp:directoryServer': true,
  'mcpApps:resource': true,
  'mcpApps:callTool': true,
  'mcpApps:readResource': true,
  'mcpApps:listTools': true,
  'mcpApps:listResources': true,
  'mcpApps:message': true,
  'mcpApps:setContext': true,
  'mcpApps:registerTools': true,
  'mcpApps:unregisterTools': true,
  'mcpApps:appToolResult': true,
  'mcp:readme': true,
  'mcp:configFromDirectory': true,
  'plugins:list': true,
  'plugins:runtime': true,
  'plugins:setEnabled': true,
  'plugins:reload': true,
  'plugins:remove': true,
  'plugins:checkUpdates': true,
  'plugins:versions': true,
  'plugins:rollback': true,
  'plugins:health': true,
  'plugins:repairs': true,
  'plugins:setRepairEnabled': true,
  'plugins:setRepairLocal': true,
  'plugins:applyFix': true,
  'plugins:dismissFix': true,
  'plugins:undoChange': true,
  'plugins:upgradeNow': true,
  'plugins:inspect': true,
  'plugins:install': true,
  'plugins:discard': true,
  'plugins:setGrants': true,
  'plugins:permissionCatalog': true,
  'plugins:settings': true,
  'plugins:saveSettings': true,
  'plugins:openFolder': true,
  'plugins:openDataFolder': true,
  'plugins:runAction': true,
  'plugins:surfaces': true,
  'plugins:renderBlock': true,
  'plugins:clickButton': true,
  'plugins:clickStatus': true,
  'plugins:renderToolCard': true,
  'plugins:attach': true,
  'plugins:search': true,
  'plugins:searchSelect': true,
  'plugins:page': true,
  'plugins:pageEvent': true,
  'plugins:installApp': true,
  'plugins:removeApp': true,
  'plugins:setAppAction': true,
  'plugins:openApp': true,
  'plugins:setAppPermissions': true,
  'hud:get': true,
  'hud:click': true,
  'hud:dismiss': true,
  'hud:setInteractive': true,
  'pluginDialog:get': true,
  'pluginDialog:resolve': true,
  'pluginDialog:resize': true,
  'terminal:start': true,
  'terminal:write': true,
  'terminal:resize': true,
  'terminal:ack': true,
  'terminal:focus': true,
  'terminal:setChat': true,
  'terminal:kill': true
} satisfies Record<InvokeChannel, true>) as InvokeChannel[]

export const EVENT_CHANNELS = Object.keys({
  'chat:event': true,
  'terminal:data': true,
  'terminal:exit': true,
  'chats:changed': true,
  'chat:open': true,
  'overlay:shown': true,
  'overlay:modelMenu': true,
  'tray:shown': true,
  'updates:changed': true,
  'sync:changed': true,
  'modelMenu:show': true,
  'auth:changed': true,
  'settings:changed': true,
  'mcp:changed': true,
  'plugins:changed': true,
  'plugins:settingsChanged': true,
  'plugins:surfaces': true,
  'plugins:pageTree': true,
  'hud:state': true,
  'settings:navigate': true,
  'memory:changed': true,
  'skills:changed': true,
  'commands:changed': true,
  'routines:changed': true,
  'channels:changed': true,
  'mcpApps:callAppTool': true
} satisfies Record<EventChannel, true>) as EventChannel[]
