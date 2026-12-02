import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { resolveThinking } from '@shared/thinking'
import type { Chat, ChatAttachment, ChatEvent, ChatSetup, HookEvent, QueuedMessage, ChatMessage, ChatSummary, ContextUsage, ModelContextInfo, ModelInfo, SlashCommand, ThinkingChoice } from '@shared/types'
import { analytics } from '../analytics'
import { approvals } from '../assistant/approval'
import { builtinInstructions, builtinTools, callBuiltinTool, commandEnv, installNote, isBuiltinTool } from '../assistant/builtins'
import { RUN_CODE, RUN_CODE_TOOL, runCode } from '../assistant/codeMode'
import { changedFiles, forgetChanges, undoChanges } from '../assistant/fileChanges'
import { documentBlock } from '../attachments/read'
import { indicator } from '../computer/indicator'
import { computer, computerInstructions, isComputerTool } from '../computer/tools'
import {
  generate,
  GenerationError,
  MAX_TOOL_ROUNDS,
  modelCatalog,
  type HistoryImage,
  type HistoryMessage,
  type ToolBridge,
  type ToolPause
} from '../llm'
import { toolResultToText } from '../llm/types'
import { isCloudModel } from '../llm/models'
import { mcp } from '../mcp/manager'
import { pluginHost } from '../plugins/host'
import { settings } from '../settings'
import { memoryStore } from '../memory/store'
import { skillStore, skillWorkspace } from '../skills/store'
import { reviewTask } from './review'
import { joinRound } from '../llm/toolRun'
import { describeAccount, describeDays, describeUsage, usageStore, type AccountModelUsage } from '../usage'
import { requestJson } from '../server/client'
import { auth } from '../auth'
import { editMessage, switchVersion } from './branches'
import { projectInstructions, validProject } from '../assistant/project'
import { createCommandHooks } from '../assistant/hooks'
import { appContext } from '../mcp/appContext'
import { appTools } from '../mcp/appTools'
import { BUNDLE_INSTALL, bundleInstallTool, runBundleInstall } from '../plugins/bundleTool'
import { allowedTools } from '../assistant/planMode'
import { AGENT_RUN, agentRunTool, runSubagent } from './subagent'
import * as notify from '../notify'
import { stopChat as stopChatProcesses } from '../assistant/processes'
import { COMPACT_SYSTEM, compactionRequest, splitForCompaction, SUMMARY_INTRO, transcriptOf, visibleMessages } from './compact'
import { contextWindowFor, estimateParts, estimateTokens, usageOf } from './context'
import { appendText, appendThinking, finishTool, recallLimits, replaceText, replyForModel, textOf, toolPart } from './parts'
import { chatStore, titleFrom } from './store'
import { EXIT_PLAN, exitPlanTool, runExitPlan } from '../assistant/exitPlan'

const FLUSH_MS = 16

/** How one turn runs, for messages a plugin sends (a voice assistant, say). */
export interface TurnOptions {
  /** Instructions for this turn only, e.g. "replies are read aloud". Not shown or saved. */
  system?: string
  /** Offer the MCP tools. Defaults to true. */
  tools?: boolean
  /** A scheduled run nobody is watching: no computer use, and it can't schedule more routines. */
  routine?: boolean
  /** From a messaging app: the user isn't at the PC, so no computer use. */
  remote?: boolean
}

export interface SendOptions {
  model?: string
  /** Shown on the user message: which plugin sent it, and whether it was spoken. */
  via?: ChatMessage['via']
  turn?: TurnOptions
  /** A new chat created for this message is kept in memory only. */
  ephemeral?: boolean
  attachments?: ChatAttachment[]
  /** The user ran a skill as a /command. */
  skill?: ChatMessage['skill']
  /** A new chat created for this message thinks this hard (chosen in the chat box before it existed). */
  thinking?: ThinkingChoice
  /** A new chat's agent and plan mode, chosen before it existed. */
  setup?: ChatSetup
  /** Sent by a hook (a Stop hook's feedback): shown as such, but runs like a typed message. */
  hook?: HookEvent
  /** Typed by the user in a messaging app: their own message, so it runs like a typed one (without computer use). */
  remote?: boolean
}

/** The user's own message: typed here, or in a messaging app (not sent by a plugin). */
const typedBy = (m: ChatMessage): boolean => !m.via || m.via.remote === true
const capitalize = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1)

// Self-repair's one-line notes ("Llama Run fixed …") and the chats it checks go through here.
void import('../plugins/selfRepair').then(({ registerRepairChat }) =>
  registerRepairChat({
    get: (id) => chatService.get(id),
    runningChatId: () => chatService.runningChatId(),
    postRepair: (chatId, repair) => void chatService.postRepair(chatId, repair),
    markRepairUndone: (pluginId, version) => chatService.markRepairUndone(pluginId, version)
  })
)

// The user's hooks.json runs on the plugin host's hook events, ahead of plugins' hooks.
pluginHost.addBuiltinHooks(createCommandHooks(commandEnv))

/** Most images one message may carry. */
export const MAX_IMAGES = 6

/** Commands Llama Run handles itself, ahead of any plugin's. */
export const BUILTIN_COMMANDS: SlashCommand[] = [
  { name: 'compact', description: 'Summarise older messages to free up context', kind: 'builtin', plugin: 'Llama Run', args: '[what to focus on]' },
  { name: 'new', description: 'Start a new chat', kind: 'builtin', plugin: 'Llama Run' },
  { name: 'learn', description: 'Save what worked in this chat as a skill', kind: 'builtin', plugin: 'Llama Run', args: '[what to focus on]' },
  { name: 'usage', description: 'Tokens this chat has used, and the last 30 days by model', kind: 'builtin', plugin: 'Llama Run' },
  { name: 'export', description: 'Save this chat as Markdown or a web page', kind: 'builtin', plugin: 'Llama Run' },
  { name: 'plan', description: 'Plan before changing anything: only reading tools until you approve a plan', kind: 'builtin', plugin: 'Llama Run', args: '[what to plan]' }
]

/** What /learn asks the model (Hermes' /learn): turn this chat's working procedure into a skill. */
export function learnRequest(focus?: string): string {
  return [
    'Save what worked in this conversation as a skill with skill_create, so a later chat can do the same task without working it out again:',
    'the steps that worked, the dead ends to avoid, and how to check the result. Put reusable code in the skill with skill_write_file.',
    'If a skill Llama Run made already covers this, improve it with skill_edit instead.',
    focus?.trim() ? `Focus on: ${focus.trim()}` : ''
  ]
    .filter(Boolean)
    .join(' ')
}

export interface ChatToolOptions {
  /** Offer run_command and web_fetch (see wantsShell). */
  shell?: boolean
  chatId?: string
  /** The reply being made. */
  messageId?: string
  /** A routine's run (see TurnOptions.routine). */
  routine?: boolean
  /** Offer the computer_* tools (computer use is on and the user typed this turn). */
  computer?: { screenshots: boolean }
  /** The turn's model and thinking, for agent_run's children. Without a model, agent_run isn't offered. */
  model?: string
  thinking?: ThinkingChoice
  signal?: AbortSignal
  /** Plan mode: read-only tools only, and agent_run's helpers stay read-only. */
  plan?: boolean
  /** The chat's project folder. */
  project?: string
}


/**
 * The tools a chat turn offers: Llama Run's own (memory, skills, for typed
 * turns the approved shell and web tools and, when it's on, computer use),
 * the MCP servers' and the plugins'.
 */
export function chatTools(options: ChatToolOptions = {}): ToolBridge | undefined {
  const own = [
    ...builtinTools(options),
    ...(options.computer ? computer.tools() : []),
    ...(options.shell ? [RUN_CODE_TOOL] : []),
    ...(options.shell && options.model ? [agentRunTool()] : []),
    // Tools the MCP Apps open in this chat offer (the user's own messages only).
    ...(options.shell ? appTools.toolsFor(options.chatId) : []),
    // Installing Claude Code plugins into Llama Run itself, with an approval card.
    ...(options.shell && !options.routine ? [bundleInstallTool] : []),
    // Asks to leave plan mode with a plan card; offered only while plan mode is on.
    ...(options.chatId && !options.routine ? [exitPlanTool] : [])
  ]
  const ownNames = new Set(own.map((t) => t.name))
  mcp.ensureStarted()
  const mcpTools = mcp.tools().filter((t) => !isBuiltinTool(t.name) && !ownNames.has(t.name))
  const pluginTools = pluginHost.modelTools(new Set([...own, ...mcpTools].map((t) => t.name)))
  if (!own.length && !mcpTools.length && !pluginTools.length) return undefined
  const fromPlugins = new Set(pluginTools.map((t) => t.name))
  const all = [...own, ...mcpTools, ...pluginTools]
  // Plan mode is read on every call and every model round: approving a plan turns it off mid-reply.
  const planNow = (): boolean => (options.chatId ? Boolean(chatStore.get(options.chatId)?.plan) : Boolean(options.plan))
  const current = (): typeof all => allowedTools(all, { plan: planNow() })
  if (!current().length) return undefined
  // Tool-call hooks (the user's hooks.json and plugins') wrap every call, including those from scripts and sub-agents.
  const watched = Boolean(options.chatId) && pluginHost.hasToolHooks()
  const hooked: ToolBridge['call'] = async (name, args) => {
    if (!watched) return call(name, args)
    const scope = { chatId: options.chatId!, cwd: options.project ?? skillWorkspace() }
    const pre = await pluginHost.beforeToolCall(name, args, scope)
    if (pre.blocked) return { content: [{ type: 'text', text: `${capitalize(pre.by ?? 'a hook')} blocked ${name}: ${pre.reason}` }], isError: true }
    const result = await call(name, args)
    const notes = await pluginHost.afterToolCall(name, args, toolResultToText(result), Boolean(result.isError), scope)
    return notes.length ? { ...result, content: [...result.content, { type: 'text', text: `\n[hook] ${notes.join('\n')}` }] } : result
  }
  const call: ToolBridge['call'] = (name, args) =>
    !current().some((t) => t.name === name)
      ? Promise.resolve({ content: [{ type: 'text', text: `${name} is not available in this chat${planNow() ? ' while plan mode is on' : ''}.` }], isError: true })
      : name === EXIT_PLAN && options.chatId
      ? runExitPlan(args, options.chatId, () => chatService.setPlan(options.chatId!, false), options.signal)
      : isBuiltinTool(name)
      ? callBuiltinTool(name, args, { chatId: options.chatId, messageId: options.messageId, project: options.project, signal: options.signal })
      : options.computer && isComputerTool(name)
        ? computer.call(name, args, { chatId: options.chatId, screenshots: options.computer.screenshots })
        : fromPlugins.has(name)
          ? pluginHost.callModelTool(name, args)
          : name === RUN_CODE
            ? runCode(args, { tools: current().filter((t) => t.name !== RUN_CODE), call: hooked }, { chatId: options.chatId, project: options.project })
            : name === BUNDLE_INSTALL
              ? runBundleInstall(args, options.chatId, { addMcpServer: (s) => mcp.saveServer(s), removeMcpServer: (n) => mcp.remove(n) }, options.signal)
              : options.chatId && appTools.has(options.chatId, name)
              ? appTools.call(options.chatId, name, args, options.signal)
              : name === AGENT_RUN && options.model
              ? runSubagent(args, {
                  bridge: { tools: current().filter((t) => t.name !== AGENT_RUN), call: hooked, sequential: (n) => isComputerTool(n) || n === RUN_CODE },
                  model: options.model,
                  thinking: options.thinking,
                  signal: options.signal,
                  generate,
                  readOnly: planNow()
                })
              : mcp.callTool(name, args)
  return {
    get tools() {
      return current()
    },
    // One desktop, one action at a time; other tools in the same step run together. A script may drive the desktop too.
    sequential: (name) => isComputerTool(name) || name === RUN_CODE,
    call: hooked
  }
}

/**
 * Each chat's memories-and-skills block as it was at its first turn. Kept as is,
 * the prompt starts the same on every turn and the provider's prompt cache keeps
 * working; a memory saved mid-chat shows in its tool result and joins the prompt
 * at the next chat or compaction (which starts the cache over anyway).
 */
const promptSnapshots = new Map<string, string>()

/**
 * Instructions for a turn, most stable first so a cached prefix lasts: memories
 * and skills, what plugins added, computer use, an install note, then the turn's own.
 */
export function systemFor(turn?: string, shell = false, computerOn = false, install = false, chatId?: string): string | undefined {
  let base = chatId ? promptSnapshots.get(chatId) : undefined
  if (base === undefined) {
    const project = chatId ? chatStore.get(chatId)?.project : undefined
    base = [builtinInstructions({ shell }), projectInstructions(validProject(project))].filter(Boolean).join('\n\n')
    if (chatId) promptSnapshots.set(chatId, base)
  }
  const parts = [base, pluginHost.contextText(), computerOn ? computerInstructions() : '', install ? installNote() : '', turn?.trim()].filter(Boolean)
  return parts.length ? parts.join('\n\n') : undefined
}

/** Takes a fresh memories-and-skills block on the chat's next turn. */
export function refreshPrompt(chatId: string): void {
  promptSnapshots.delete(chatId)
}

function imageOf(a: ChatAttachment): HistoryImage | null {
  const m = /^data:([^;,]+);base64,(.*)$/.exec(a.dataUrl ?? '')
  return m ? { mediaType: m[1], data: m[2] } : null
}

/** What the model reads for a user turn: the text (as sent) followed by any attached documents. */
function userContent(m: ChatMessage): string {
  const docs = (m.attachments ?? []).filter((a) => a.kind === 'document').map(documentBlock)
  // A skill run as /command: the model gets the skill's instructions (with the arguments filled in).
  const text = m.skill ? m.skill.instructions : (m.prompt ?? m.content)
  return docs.length ? [text, ...docs].filter(Boolean).join('\n\n') : text
}

/**
 * Conversation the model sees: user turns (as sent, with attachments) and
 * completed assistant turns. After a compaction, the summary stands in for
 * everything up to the point it covers.
 */
export function historyFor(messages: ChatMessage[], compaction?: Chat['compaction']): HistoryMessage[] {
  const visible = visibleMessages(messages, compaction)
  const recall = recallLimits(visible.messages)
  const turns = visible.messages
    .filter((m) => m.role === 'user' || m.status === 'done')
    .map((m): HistoryMessage => {
      if (m.role !== 'user') return { role: m.role, content: replyForModel(m, recall.get(m.id) ?? false) }
      const images = (m.attachments ?? []).map(imageOf).filter((i): i is HistoryImage => !!i)
      return { role: 'user', content: userContent(m) || 'See the attached image.', ...(images.length ? { images } : {}) }
    })
    // A reply with nothing to show the model (no text, tools no longer recalled) is left out.
    .filter((m) => m.role === 'user' || m.content)
  if (!visible.summary) return turns
  return [
    { role: 'user', content: `${SUMMARY_INTRO}\n\n${visible.summary}` },
    { role: 'assistant', content: 'Got it. I have the context from that summary and will carry on from there.' },
    ...turns
  ]
}

/**
 * Whether a typed turn is installing a skill: in "Install with AI" chats, or
 * when the user asks to install a skill from a link. Those turns are told where
 * skills go. (Every typed turn gets web_fetch and run_command, each command
 * approved by the user; plugin-sent turns never do.)
 */
export function wantsShell(chat: Pick<Chat, 'installer'>, text: string): boolean {
  if (chat.installer) return true
  return /\binstall/i.test(text) && /\bskills?\b/i.test(text) && /(https?:\/\/|github\.com|gitlab\.com|\.git\b|\b[\w.-]+\/[\w.-]+\b)/i.test(text)
}

async function modelInfo(model: string): Promise<ModelInfo | undefined> {
  const catalog = await modelCatalog().catch(() => null)
  return catalog?.groups.flatMap((g) => g.models).find((m) => m.id === model)
}

/** The context window this model gets (its own size, or the user's override). */
export async function contextFor(model: string): Promise<ModelContextInfo> {
  return contextWindowFor(model, await modelInfo(model), settings.all)
}

/**
 * Whether a turn may operate the computer, and how: only turns the user typed,
 * with computer use on. Screenshots go to models that can see images, local
 * or cloud (the server takes them inside tool results).
 */
export function computerFor(typed: boolean, info: ModelInfo | undefined, turn?: TurnOptions): ChatToolOptions['computer'] {
  if (!typed || turn?.tools === false || turn?.routine || turn?.remote || !settings.get('computerUse')) return undefined
  const vision = Boolean(info?.capabilities?.includes('vision'))
  return { screenshots: settings.get('computerScreenshots') !== false && vision }
}

/**
 * Runs chat turns: plugin before-hooks -> model (with MCP tools) -> after-hooks.
 * One generation per chat at a time; every change is emitted as a ChatEvent so
 * the overlay and chat window stay in sync when showing the same thread.
 */
class ChatService extends EventEmitter<{ event: [ChatEvent]; changed: [ChatSummary[]] }> {
  private running = new Map<string, AbortController>()
  /** Messages typed while a reply ran, per chat (see queue). */
  private queued = new Map<string, QueuedMessage[]>()
  /** Replies stopped at the tool-round cap, per chat: the message and where it stopped. */
  private paused = new Map<string, { messageId: string; pause: ToolPause; turn?: TurnOptions }>()

  constructor() {
    super()
    chatStore.on('changed', () => this.emit('changed', this.list()))
    indicator.on('stop', (chatId) => this.cancel(chatId))
  }

  list(): ChatSummary[] {
    return chatStore.summaries((id) => this.running.has(id))
  }

  get(id: string): Chat | null {
    return chatStore.get(id) ?? null
  }

  create(model?: string, ephemeral = false): Chat {
    return chatStore.create(model || settings.get('selectedModel'), ephemeral)
  }

  rename(id: string, title: string): void {
    const chat = chatStore.get(id)
    if (!chat) return
    chat.title = title.trim() || chat.title
    chatStore.save(chat, false)
    this.emit('event', { type: 'chat', chat })
  }

  setModel(id: string, model: string): void {
    const chat = chatStore.get(id)
    if (!chat) return
    chat.model = model
    chatStore.save(chat, false)
    this.emit('event', { type: 'chat', chat })
  }

  /** How hard the model thinks in this chat; undefined goes back to the model's default. */
  setThinking(id: string, thinking: ThinkingChoice | undefined): void {
    const chat = chatStore.get(id)
    if (!chat) return
    if (thinking) chat.thinking = thinking
    else delete chat.thinking
    chatStore.save(chat, false)
    this.emit('event', { type: 'chat', chat })
  }

  /** The folder the chat works in; its instruction file joins the prompt from the next turn. */
  setProject(id: string, folder: string | null): void {
    const chat = chatStore.get(id)
    if (!chat) return
    const valid = validProject(folder)
    if (valid) chat.project = valid
    else delete chat.project
    refreshPrompt(id)
    chatStore.save(chat)
    this.emit('event', { type: 'chat', chat })
    this.emit('changed', this.list())
  }

  setPlan(id: string, plan: boolean): void {
    const chat = chatStore.get(id)
    if (!chat) return
    if (plan) chat.plan = true
    else delete chat.plan
    chatStore.save(chat, false)
    this.emit('event', { type: 'chat', chat })
  }

  delete(id: string): void {
    this.cancel(id)
    this.paused.delete(id)
    chatStore.delete(id)
    refreshPrompt(id)
    forgetChanges(id)
    stopChatProcesses(id)
    usageStore.forgetChat(id)
  }

  cancel(id: string): void {
    this.running.get(id)?.abort()
    approvals.cancelChat(id)
    // A batch of steps the driver is running stops now, not when it finishes.
    void computer.cancel(id)
  }

  /** The review after a long task; its suggestions appear under the reply. A failed review just shows nothing. */
  private async review(chat: Chat, assistant: ChatMessage, model: string): Promise<void> {
    try {
      const suggestions = await reviewTask(chat, assistant, model)
      if (!suggestions) return
      assistant.suggestions = suggestions
      chatStore.save(chat, false)
      this.emit('event', { type: 'update', chatId: chat.id, message: { ...assistant } })
    } catch {
      // A nicety, not part of the reply.
    }
  }

  /** Puts back the files a reply changed and removes the ones it created. */
  undoFiles(chatId: string, messageId: string): void {
    const chat = chatStore.get(chatId)
    const message = chat?.messages.find((m) => m.id === messageId)
    if (!chat || !message?.changedFiles?.length) return
    if (this.running.has(chatId)) throw new Error('Wait for the current response to finish first.')
    message.undoneFiles = undoChanges(chatId, messageId).length
    delete message.changedFiles
    chatStore.save(chat, false)
    this.emit('event', { type: 'update', chatId, message: { ...message } })
  }

  /** Keeps the review's skill or one of its memories (the user accepted it), or dismisses them all. */
  keepSuggestion(chatId: string, messageId: string, what: 'skill' | number | 'dismiss'): void {
    const chat = chatStore.get(chatId)
    const message = chat?.messages.find((m) => m.id === messageId)
    const s = message?.suggestions
    if (!chat || !message || !s) return
    if (what === 'skill' && s.skill) {
      skillStore.create(s.skill.name, s.skill.description, s.skill.body)
      delete s.skill
    } else if (typeof what === 'number' && s.memories?.[what]) {
      // The user chose to keep it, so it goes in like one they added.
      memoryStore.add(s.memories[what].text, 'user', s.memories[what].kind)
      s.memories.splice(what, 1)
      if (!s.memories.length) delete s.memories
    }
    if (what === 'dismiss' || (!s.skill && !s.memories)) delete message.suggestions
    chatStore.save(chat, false)
    this.emit('event', { type: 'update', chatId, message: { ...message } })
  }

  /** A chat whose reply is being written now, if any (the most recent one started). */
  runningChatId(): string | null {
    return [...this.running.keys()].pop() ?? null
  }

  isRunning(id: string): boolean {
    return this.running.has(id)
  }

  /** Whether any reply is running (sync leaves chats alone until none is). */
  busy(): boolean {
    return this.running.size > 0
  }

  /** Syncs a chat to the account even though only local models answered in it. */
  setSynced(id: string): void {
    const chat = chatStore.get(id)
    if (!chat || chat.synced) return
    chat.synced = true
    chatStore.save(chat, false)
    this.emit('event', { type: 'chat', chat })
  }

  /** A chat from another computer (sync): replaces this computer's copy, keeping its timestamps. */
  putSynced(chat: Chat): void {
    chatStore.save(chat, false)
    refreshPrompt(chat.id)
    this.emit('event', { type: 'chat', chat })
  }

  async send(chatId: string | null, text: string, model?: string, attachments?: ChatAttachment[], thinking?: ThinkingChoice, setup?: ChatSetup): Promise<string> {
    // While a reply runs, a message (or a /command) waits its turn and goes when the reply ends.
    if (chatId && this.running.has(chatId)) {
      if (attachments?.length) throw new Error('Files can be sent once this reply finishes.')
      this.queue(chatId, text)
      return chatId
    }
    const compact = !attachments?.length ? /^\/compact(?:\s+([\s\S]*))?$/i.exec(text.trim()) : null
    if (compact) {
      if (!chatId || !chatStore.get(chatId)?.messages.length) throw new Error('Nothing to compact yet')
      await this.compact(chatId, compact[1], true)
      return chatId
    }
    if (!attachments?.length && /^\/export\s*$/i.test(text.trim())) {
      if (!chatId || !chatStore.get(chatId)?.messages.length) throw new Error('Nothing to export yet')
      const { exportChat } = await import('./exportFile')
      const path = await exportChat(chatId)
      if (path) this.post(chatId, `Saved this chat to ${path}`, 'Llama Run')
      return chatId
    }
    if (!attachments?.length && /^\/usage\s*$/i.test(text.trim())) {
      const chat = chatId ? chatStore.get(chatId) : undefined
      // Signed in: what the account used on every device, from the server (skipped when offline).
      const account = auth.token
        ? await requestJson<{ byModel?: AccountModelUsage[] }>('/api/v1/usage?days=30', { auth: 'required', timeoutMs: 10_000 })
            .then((r) => describeAccount(r.byModel ?? []))
            .catch(() => '')
        : ''
      const report = [describeUsage(chat ? usageStore.forChat(chat.id) : undefined), describeDays(usageStore.days(30)), account].filter(Boolean).join('\n\n')
      return this.post(chatId, report, 'Llama Run').chatId
    }
    const learn = !attachments?.length ? /^\/learn(?:\s+([\s\S]*))?$/i.exec(text.trim()) : null
    if (learn) {
      if (!chatId || !chatStore.get(chatId)?.messages.length) throw new Error('Nothing to learn from yet: /learn saves what worked in a chat.')
      return this.start(chatId, text.trim(), { model, skill: { name: 'learn', instructions: learnRequest(learn[1]) } }).chatId
    }
    const plan = !attachments?.length ? /^\/plan(?:\s+([\s\S]*))?$/i.exec(text.trim()) : null
    if (plan) return this.planCommand(chatId, plan[1]?.trim() ?? '', model, thinking, setup)
    const command = !attachments?.length ? pluginHost.matchCommand(text) : null
    if (command) {
      analytics.track('plugin_command_used')
      return this.runCommand(chatId, text, command, model)
    }
    const skill = await this.slashSkill(text)
    if (skill) return this.start(chatId, text.trim(), { model, attachments, thinking, setup, skill }).chatId
    return this.start(chatId, text, { model, attachments, thinking, setup }).chatId
  }

  /**
   * /plan turns plan mode on (only reading tools until the user approves a plan the model shows
   * with exit_plan); /plan <task> also sends the task. Without a chat, it starts one in plan mode.
   */
  private planCommand(chatId: string | null, task: string, model?: string, thinking?: ThinkingChoice, setup?: ChatSetup): string {
    const existing = chatId && chatStore.get(chatId) ? chatId : null
    if (existing) this.setPlan(existing, true)
    if (task) return this.start(existing, task, { model, thinking, setup: { ...setup, plan: true } }).chatId
    if (existing) return existing
    const chat = this.create()
    this.setPlan(chat.id, true)
    return chat.id
  }

  /** A skill or an MCP server's prompt run as /command: what the model gets instead of the typed text. Null for anything else. */
  async slashSkill(text: string): Promise<ChatMessage['skill'] | null> {
    const invoked = skillStore.matchCommand(text)
    if (invoked) {
      analytics.track('skill_invoked', { via: 'slash' })
      return { name: invoked.skill.name, instructions: skillStore.invoke(invoked.skill, invoked.args) }
    }
    // An MCP server's prompt run as /server:prompt: the model gets the prompt's text.
    const prompt = /^\/[\w.-]+:[\w.-]+/.test(text.trim()) ? await mcp.runPrompt(text) : null
    if (prompt) {
      analytics.track('mcp_prompt_used')
      return { name: prompt.name, instructions: prompt.text }
    }
    return null
  }

  /** Opens an "Install with AI" chat: the model reads the README and installs it, asking before each command. */
  startInstaller(brief: string): string {
    const chat = this.create()
    chat.installer = true
    return this.start(chat.id, brief, {}).chatId
  }

  /**
   * Everything the chat box's / menu offers: built-in commands, plugin
   * commands and skills, checked in that order when a name is shared.
   */
  commands(): SlashCommand[] {
    const seen = new Set<string>()
    return [...BUILTIN_COMMANDS, ...pluginHost.commands(), ...skillStore.commands(), ...mcp.commands()].filter((c) => !seen.has(c.name) && !!seen.add(c.name))
  }

  /**
   * Adds a message a plugin wrote (markdown, HTML or images) to a chat without
   * asking a model. Creates a chat when chatId is null.
   */
  post(chatId: string | null, text: string, plugin: string, attachments?: ChatAttachment[]): { chatId: string; messageId: string } {
    const chat = chatId ? chatStore.get(chatId) : this.create()
    if (!chat) throw new Error(`No chat with id ${chatId}`)
    const message: ChatMessage = { id: randomUUID(), role: 'assistant', content: text, status: 'done', from: { plugin }, createdAt: Date.now() }
    if (attachments?.length) message.attachments = attachments
    if (!chat.messages.length) chat.title = titleFrom(text || plugin)
    chat.messages.push(message)
    chatStore.save(chat)
    this.emit('event', { type: 'message', chatId: chat.id, message: { ...message } })
    return { chatId: chat.id, messageId: message.id }
  }

  /**
   * One line about a change Llama Run made to a plugin ("Llama Run fixed Screen Vision: … · Undo"),
   * in the given chat or the most recent one.
   */
  postRepair(chatId: string | null, repair: NonNullable<ChatMessage['repair']>): { chatId: string; messageId: string } {
    const chat = (chatId ? chatStore.get(chatId) : null) ?? (this.list()[0] ? chatStore.get(this.list()[0].id) : null) ?? this.create()
    const content = `Llama Run ${repair.verb} ${repair.plugin}: ${repair.what}`
    const message: ChatMessage = { id: randomUUID(), role: 'assistant', content, status: 'done', repair, createdAt: Date.now() }
    if (!chat.messages.length) chat.title = titleFrom(content)
    chat.messages.push(message)
    chatStore.save(chat)
    this.emit('event', { type: 'message', chatId: chat.id, message: { ...message } })
    return { chatId: chat.id, messageId: message.id }
  }

  /** Marks a repair line as undone (its Undo was used, here or on the plugin page). */
  markRepairUndone(pluginId: string, version: string): void {
    for (const summary of this.list().slice(0, 30)) {
      const chat = chatStore.get(summary.id)
      const message = chat?.messages.find((m) => m.repair?.pluginId === pluginId && m.repair.version === version && !m.repair.undone)
      if (!chat || !message?.repair) continue
      message.repair = { ...message.repair, undone: true }
      chatStore.save(chat)
      this.emit('event', { type: 'message', chatId: chat.id, message: { ...message } })
    }
  }

  /** A typed "/command args" a plugin registered: the plugin answers instead of a model. */
  /** A plugin's /command, waiting for its reply (for the phone bots); null when no plugin has it. */
  async pluginCommand(chatId: string | null, text: string): Promise<{ chatId: string; reply: string | null } | null> {
    const command = pluginHost.matchCommand(text)
    if (!command) return null
    const chat = (chatId ? chatStore.get(chatId) : undefined) ?? this.create()
    const user: ChatMessage = { id: randomUUID(), role: 'user', content: text.trim(), status: 'done', createdAt: Date.now() }
    if (!chat.messages.length) chat.title = titleFrom(text)
    chat.messages.push(user)
    chatStore.save(chat)
    this.emit('event', { type: 'chat', chat })
    const args = text.trim().slice(command.name.length + 1).trim()
    const name = pluginHost.pluginName(command.plugin)
    analytics.track('plugin_command_used')
    try {
      const reply = await pluginHost.runCommand(command.plugin, command.name, args, chat.id)
      if (reply) this.post(chat.id, reply, name)
      return { chatId: chat.id, reply }
    } catch (err) {
      const message = `/${command.name} failed: ${(err as Error).message}`
      this.post(chat.id, `**${message}**`, name)
      return { chatId: chat.id, reply: message }
    }
  }

  private runCommand(chatId: string | null, text: string, command: { plugin: string; name: string }, model?: string): string {
    const chat = (chatId ? chatStore.get(chatId) : undefined) ?? this.create(model)
    const user: ChatMessage = { id: randomUUID(), role: 'user', content: text.trim(), status: 'done', createdAt: Date.now() }
    if (!chat.messages.length) chat.title = titleFrom(text)
    chat.messages.push(user)
    chatStore.save(chat)
    this.emit('event', { type: 'chat', chat })
    const args = text.trim().slice(command.name.length + 1).trim()
    const name = pluginHost.pluginName(command.plugin)
    void pluginHost
      .runCommand(command.plugin, command.name, args, chat.id)
      .then((reply) => {
        if (reply) this.post(chat.id, reply, name)
      })
      .catch((err) => this.post(chat.id, `**/${command.name} failed:** ${(err as Error).message}`, name))
    return chat.id
  }

  /** How full the model's context window is for this chat (or an empty one). */
  async contextUsage(chatId: string | null, model: string): Promise<ContextUsage> {
    const chat = chatId ? chatStore.get(chatId) : undefined
    const id = model || chat?.model || settings.get('selectedModel')
    const info = await contextFor(id)
    // Measured with the tools a typed turn sends, so the ring matches what the next message costs.
    const computerOn = settings.get('computerUse') ? { screenshots: false } : undefined
    const tools = chatTools({ shell: true, computer: computerOn })?.tools ?? []
    const parts = estimateParts(historyFor(chat?.messages ?? [], chat?.compaction), systemFor(undefined, true, Boolean(computerOn), false, chat?.id), tools)
    const spent = chat ? usageStore.forChat(chat.id) : undefined
    return { ...usageOf(info, parts.conversation + parts.instructions + parts.tools, parts), ...(spent ? { spent } : {}) }
  }

  /** Summarises the chat's older messages now (the /compact command and the menu item). */
  async compact(chatId: string, instructions?: string, manual = true): Promise<void> {
    const chat = chatStore.get(chatId)
    if (!chat) throw new Error(`No chat with id ${chatId}`)
    if (this.running.has(chatId)) throw new Error('Wait for the current response to finish first.')
    const controller = new AbortController()
    this.running.set(chatId, controller)
    this.emit('changed', this.list())
    try {
      await this.compactNow(chat, chat.model || settings.get('selectedModel'), instructions, manual, controller.signal)
    } finally {
      this.running.delete(chatId)
      this.emit('changed', this.list())
    }
  }

  private async compactNow(chat: Chat, model: string, instructions: string | undefined, manual: boolean, signal: AbortSignal): Promise<void> {
    const split = splitForCompaction(chat.messages, 4, chat.compaction)
    if (!split) throw new Error('Nothing to compact yet: the conversation is still short.')
    const info = await contextFor(model)
    const system = systemFor(undefined, false, false, false, chat.id)
    const tokensBefore = estimateTokens(historyFor(chat.messages, chat.compaction), system)
    this.emit('event', { type: 'status', chatId: chat.id, status: 'compacting' })
    try {
      const transcript = transcriptOf(split.older, chat.compaction?.summary, Math.floor(info.tokens * 4 * 0.6))
      const summary = (
        await generate(compactionRequest(transcript, instructions), { model, system: COMPACT_SYSTEM, signal, contextTokens: info.tokens })
      ).trim()
      if (signal.aborted) return
      if (!summary) throw new Error('The model returned an empty summary')
      const through = chat.messages[chat.messages.indexOf(split.kept[0]) - 1]
      const compaction = { summary, throughMessageId: through.id, createdAt: Date.now(), tokensBefore, tokensAfter: 0, ...(manual ? { manual } : {}) }
      compaction.tokensAfter = estimateTokens(historyFor(chat.messages, compaction), system)
      chat.compaction = compaction
      // The cache starts over after a compaction: memories and skills saved since join the prompt now.
      refreshPrompt(chat.id)
      chatStore.save(chat, false)
      analytics.track('chat_compacted', { trigger: manual ? 'manual' : 'auto', tokens_before: tokensBefore, tokens_after: compaction.tokensAfter })
      this.emit('event', { type: 'chat', chat })
    } finally {
      this.emit('event', { type: 'status', chatId: chat.id, status: null })
    }
  }

  /** Compacts first when the next request would pass the model's threshold (auto-compact). */
  private async autoCompact(
    chat: Chat,
    model: string,
    info: ModelContextInfo,
    signal: AbortSignal,
    shell: boolean,
    computerOn?: ChatToolOptions['computer']
  ): Promise<void> {
    if (settings.get('autoCompact') === false) return
    const used = estimateTokens(
      historyFor(chat.messages, chat.compaction),
      systemFor(undefined, shell, Boolean(computerOn), false, chat.id),
      chatTools({ shell, computer: computerOn })?.tools
    )
    if (used < (info.tokens * info.compactAtPercent) / 100) return
    try {
      await this.compactNow(chat, model, undefined, false, signal)
    } catch (err) {
      // Too short to compact, or the summary failed: the history is still cut to fit.
      console.warn(`Auto-compact skipped: ${(err as Error).message}`)
    }
  }

  /**
   * Sends a message and resolves with the finished assistant message. The
   * turn streams to the chat windows like a typed one; follow `event`s for
   * `chatId` to watch it.
   */
  ask(chatId: string | null, text: string, options: SendOptions = {}): { chatId: string; done: Promise<ChatMessage> } {
    return this.start(chatId, text, options)
  }

  private start(chatId: string | null, text: string, options: SendOptions): { chatId: string; done: Promise<ChatMessage> } {
    const content = text.trim()
    const attachments = options.attachments?.filter((a) => a.kind === 'image' || a.kind === 'document') ?? []
    if (!content && !attachments.length) throw new Error('Message is empty')
    if (attachments.filter((a) => a.kind === 'image').length > MAX_IMAGES) throw new Error(`Attach up to ${MAX_IMAGES} images at a time`)
    const existing = chatId ? chatStore.get(chatId) : undefined
    if (chatId && !existing && options.via) throw new Error(`No chat with id ${chatId}`)
    const chat = existing || this.create(options.model, options.ephemeral)
    if (this.running.has(chat.id)) throw new Error('Wait for the current response to finish, or stop it first.')
    if (!existing && options.thinking) chat.thinking = options.thinking
    if (!existing && options.setup?.plan) chat.plan = true
    if (!existing && validProject(options.setup?.project)) chat.project = options.setup!.project
    if (!chat.model) chat.model = settings.get('selectedModel')
    // A plugin may pick the model per message; typed messages use the chat's model.
    if (existing && options.via && options.model) chat.model = options.model
    this.dropPause(chat)

    const user: ChatMessage = { id: randomUUID(), role: 'user', content, status: 'done', createdAt: Date.now() }
    if (options.via) user.via = options.via
    if (attachments.length) user.attachments = attachments
    if (options.skill) user.skill = options.skill
    if (options.hook) user.hook = options.hook
    if (!chat.messages.length) chat.title = titleFrom(content || attachments[0].name)
    chat.messages.push(user)
    chatStore.save(chat)
    this.emit('event', { type: 'chat', chat })
    // The user's own words about a plugin ("this clock is too small") go into its ledger.
    if (!options.via && !options.hook && !options.skill && !attachments.length) void import('../plugins/selfRepair').then((r) => r.noteUserWords(chat, user))
    return { chatId: chat.id, done: this.run(chat, user, undefined, options.remote ? { ...options.turn, remote: true } : options.turn, !options.via || options.remote === true) }
  }

  retry(chatId: string): void {
    const chat = chatStore.get(chatId)
    if (!chat || this.running.has(chatId)) return
    const idx = chat.messages.map((m) => m.role).lastIndexOf('user')
    if (idx < 0) return
    const user = chat.messages[idx]
    this.dropPause(chat)
    // A regenerated reply that used a plugin is a sign the plugin didn't do what was wanted.
    const regenerated = chat.messages.slice(idx + 1)
    if (regenerated.length) void import('../plugins/selfRepair').then((r) => r.noteReplySignal(chat, 'retry', regenerated))
    chat.messages = chat.messages.slice(0, idx + 1)
    user.prompt = undefined
    chatStore.save(chat)
    this.emit('event', { type: 'chat', chat })
    void this.run(chat, user, undefined, undefined, typedBy(user))
  }

  /**
   * A message typed while the chat's reply is running, like Claude Code's
   * queued messages: it waits and is sent when the reply ends. When nothing is
   * running it is simply sent.
   */
  queue(chatId: string, text: string): void {
    const value = text.trim()
    if (!value) return
    if (!this.running.has(chatId)) {
      void this.send(chatId, value)
      return
    }
    this.setQueue(chatId, [...(this.queued.get(chatId) ?? []), { id: randomUUID(), text: value }])
  }

  /** "Send now": the queued message goes into the running reply's next tool round (Codex's steer). */
  steer(chatId: string, id: string): void {
    const items = this.queued.get(chatId) ?? []
    if (!this.running.has(chatId)) {
      const item = items.find((i) => i.id === id)
      this.setQueue(chatId, items.filter((i) => i.id !== id))
      if (item) void this.send(chatId, item.text)
      return
    }
    this.setQueue(chatId, items.map((i) => (i.id === id ? { ...i, steer: true } : i)))
  }

  unqueue(chatId: string, id: string): void {
    this.setQueue(chatId, (this.queued.get(chatId) ?? []).filter((i) => i.id !== id))
  }

  queuedFor(chatId: string): QueuedMessage[] {
    return this.queued.get(chatId) ?? []
  }

  private setQueue(chatId: string, items: QueuedMessage[]): void {
    if (items.length) this.queued.set(chatId, items)
    else this.queued.delete(chatId)
    this.emit('event', { type: 'queue', chatId, items })
  }

  /** The steered messages, taken for the next tool round. */
  private takeSteer(chatId: string): string[] {
    const items = this.queued.get(chatId) ?? []
    const steer = items.filter((i) => i.steer)
    if (steer.length) this.setQueue(chatId, items.filter((i) => !i.steer))
    return steer.map((i) => i.text)
  }

  /**
   * Stop hooks after a reply (the user's hooks.json and plugins' on_stop): one
   * that answers sends its text back as the next message, so the model carries
   * on (up to 3 times in a row, like Claude Code's stop_hook_active guard).
   * Otherwise anything queued is sent.
   */
  private async stopHooks(chat: Chat, user: ChatMessage): Promise<void> {
    if (pluginHost.hasStopHooks()) {
      let streak = 0
      for (let i = chat.messages.length - 2; i >= 0 && chat.messages[i].role === 'user' && chat.messages[i].hook === 'Stop'; i -= 2) streak++
      const reply = chat.messages[chat.messages.length - 1]
      const outcome = await pluginHost.replyStopped({ chatId: chat.id, cwd: validProject(chat.project) ?? skillWorkspace() }, reply?.role === 'assistant' ? reply.content : '', Boolean(user.hook)).catch(() => null)
      if (outcome && streak < 3 && !this.running.has(chat.id)) {
        this.start(chat.id, outcome.text, { hook: 'Stop' })
        return
      }
    }
    this.sendQueued(chat.id)
  }

  /** After a reply: what was queued goes as the next message (all of it at once). A stopped reply keeps the queue. */
  private sendQueued(chatId: string): void {
    const items = this.queued.get(chatId)
    if (!items?.length || this.running.has(chatId)) return
    this.setQueue(chatId, [])
    void this.send(chatId, items.map((i) => i.text).join('\n\n')).catch(() => {})
  }

  /**
   * Edits one of the user's messages and replies again from there; the old
   * text and its replies stay as a version to switch back to. With undoFiles,
   * the files the dropped replies changed are put back first.
   */
  edit(chatId: string, messageId: string, text: string, undoFiles = false): void {
    const chat = chatStore.get(chatId)
    if (!chat) return
    if (this.running.has(chatId)) throw new Error('Wait for the reply to finish, or stop it, before editing')
    if (!text.trim()) throw new Error('The message is empty')
    const { messages, dropped } = editMessage(chat.messages, messageId, text.trim())
    if (dropped.length) void import('../plugins/selfRepair').then((r) => r.noteReplySignal(chat, 'edit', dropped))
    if (undoFiles) for (const m of dropped) if (m.changedFiles?.length && !m.undoneFiles) this.undoFiles(chatId, m.id)
    this.dropPause(chat)
    this.forgetCompactionPast(chat, messages)
    chat.messages = messages
    const user = messages[messages.length - 1]
    chatStore.save(chat)
    this.emit('event', { type: 'chat', chat })
    void this.run(chat, user, undefined, undefined, typedBy(user))
  }

  /** Shows another version of an edited message with the replies it had. */
  switchVersion(chatId: string, messageId: string, index: number): void {
    const chat = chatStore.get(chatId)
    if (!chat) return
    if (this.running.has(chatId)) throw new Error('Wait for the reply to finish, or stop it, first')
    const messages = switchVersion(chat.messages, messageId, index)
    if (messages === chat.messages) return
    this.dropPause(chat)
    this.forgetCompactionPast(chat, messages)
    chat.messages = messages
    chatStore.save(chat)
    this.emit('event', { type: 'chat', chat })
  }

  /** A summary that covers messages no longer in the chat no longer applies. */
  private forgetCompactionPast(chat: Chat, messages: ChatMessage[]): void {
    if (chat.compaction && !messages.some((m) => m.id === chat.compaction!.throughMessageId)) delete chat.compaction
  }

  /**
   * Carries on a reply that stopped at the tool-round cap. It runs the tool
   * calls the model had asked for and sends the saved conversation once, so
   * nothing already done is repeated (unlike sending "continue").
   */
  continue(chatId: string): Promise<ChatMessage> | null {
    const chat = chatStore.get(chatId)
    const paused = this.paused.get(chatId)
    if (!chat || !paused || this.running.has(chatId)) return null
    const assistant = chat.messages[chat.messages.length - 1]
    const user = chat.messages.findLast((m) => m.role === 'user')
    if (assistant?.id !== paused.messageId || !user) {
      this.dropPause(chat)
      return null
    }
    this.paused.delete(chatId)
    assistant.toolLimit = undefined
    assistant.note = undefined
    assistant.status = 'streaming'
    return this.run(chat, user, { assistant, pause: paused.pause }, paused.turn, typedBy(user))
  }

  /** A new message or retry makes a paused run stale. */
  private dropPause(chat: Chat): void {
    const paused = this.paused.get(chat.id)
    if (!paused) return
    this.paused.delete(chat.id)
    const message = chat.messages.find((m) => m.id === paused.messageId)
    if (message) {
      message.toolLimit = undefined
      message.note = undefined
    }
  }

  private async run(
    chat: Chat,
    user: ChatMessage,
    resume?: { assistant: ChatMessage; pause: ToolPause },
    turn?: TurnOptions,
    /** A turn the user typed (not a plugin): it gets the approved shell and web tools. */
    typed = false
  ): Promise<ChatMessage> {
    const controller = new AbortController()
    this.running.set(chat.id, controller)
    this.emit('changed', this.list())

    const assistant: ChatMessage = resume?.assistant ?? {
      id: randomUUID(),
      role: 'assistant',
      content: '',
      status: 'streaming',
      model: chat.model,
      parts: [],
      ...(chat.plan ? { plan: true } : {}),
      createdAt: Date.now()
    }
    // Replies from before parts existed (a paused one being continued) start their list with the text so far.
    assistant.parts ??= assistant.content ? [{ type: 'text', text: assistant.content }] : []
    const parts = assistant.parts
    const prior = assistant.content
    let pause: ToolPause | undefined
    let maxRounds = MAX_TOOL_ROUNDS
    // For analytics: timing, tool use and (Ollama) token counts of this turn.
    const startedAt = Date.now()
    let firstTokenAt = 0
    let toolCalls = 0
    const usage = { inputTokens: 0, outputTokens: 0 }
    const emitUpdate = (): void => {
      this.emit('event', { type: 'update', chatId: chat.id, message: { ...assistant } })
    }

    let pending = ''
    let pendingThinking = ''
    let timer: NodeJS.Timeout | null = null
    const flush = (): void => {
      if (timer) clearTimeout(timer)
      timer = null
      if (pendingThinking) this.emit('event', { type: 'thinking', chatId: chat.id, messageId: assistant.id, text: pendingThinking })
      if (pending) this.emit('event', { type: 'delta', chatId: chat.id, messageId: assistant.id, text: pending })
      pending = ''
      pendingThinking = ''
    }

    try {
      if (!chat.model) throw new GenerationError('No model selected. Choose one in Settings.', 'NO_MODEL')

      // A continued reply already went through the before-hooks.
      const before = resume
        ? { cancel: false, cancelled_by: undefined, reason: undefined, input_text: user.prompt ?? user.content, model: resume.pause.model }
        : await pluginHost.beforeTextGeneration(
            user.content,
            chat.model,
            // The user's own messages go through prompt and session-start hooks too.
            typed && !turn?.routine
              ? { chatId: chat.id, cwd: validProject(chat.project) ?? skillWorkspace(), newChat: chat.messages.filter((m) => m.role === 'user').length === 1 }
              : undefined
          )
      if (before.cancel) {
        assistant.status = 'cancelled'
        assistant.note = before.reason
          ? `${capitalize(before.cancelled_by ?? 'a hook')} stopped this message: ${before.reason}`
          : before.cancelled_by
            ? `Cancelled by ${before.cancelled_by}`
            : 'Cancelled by a plugin'
        chat.messages.push(assistant)
        this.emit('event', { type: 'message', chatId: chat.id, message: { ...assistant } })
        return { ...assistant }
      }
      if (!resume && before.input_text !== user.content) {
        user.prompt = before.input_text
        this.emit('event', { type: 'update', chatId: chat.id, message: { ...user } })
      }
      const model = before.model || chat.model
      assistant.model = model
      const info = await modelInfo(model)
      const context = contextWindowFor(model, info, settings.all)
      const shell = typed
      const install = typed && wantsShell(chat, user.prompt ?? user.content)
      const computerOn = computerFor(typed && !user.via?.remote, info, turn)
      maxRounds = computerOn ? Math.min(500, Math.max(MAX_TOOL_ROUNDS, settings.get('computerMaxSteps') || 0)) : MAX_TOOL_ROUNDS
      if (!resume) await this.autoCompact(chat, model, context, controller.signal, shell, computerOn)
      if (controller.signal.aborted) throw new Error('Stopped')

      // What session-start and prompt hooks added.
      const hookContext = 'context' in before ? (before.context ?? '') : ''

      if (resume) emitUpdate()
      else {
        chat.messages.push(assistant)
        this.emit('event', { type: 'message', chatId: chat.id, message: { ...assistant } })
      }

      // The chat's choice, else the model's default from Model settings, else low for computer-use steps.
      const turnThinking = resolveThinking(info, { chat: chat.thinking, modelDefault: settings.get('modelContext')?.[model]?.thinking, computerOn: Boolean(computerOn) })
      const text = await generate(historyFor(chat.messages.slice(0, -1), chat.compaction), {
        model,
        signal: controller.signal,
        tools:
          turn?.tools === false
            ? undefined
            : chatTools({ shell, chatId: chat.id, messageId: assistant.id, computer: computerOn, routine: turn?.routine, model, thinking: turnThinking, signal: controller.signal, plan: chat.plan, project: validProject(chat.project) }),
        system: systemFor([turn?.system, hookContext, appContext.text(chat.id)].filter(Boolean).join('\n\n') || undefined, shell, Boolean(computerOn), install, chat.id),
        maxToolRounds: maxRounds,
        vision: Boolean(info?.capabilities?.includes('vision')),
        thinking: turnThinking,
        // Compaction keeps the history inside the window; this cut is the safety net.
        historyChars: Math.floor(context.tokens * 4 * 0.9),
        contextTokens: context.tokens,
        resume: resume?.pause,
        onPause: (p) => {
          pause = p
        },
        steer: () => {
          const notes = this.takeSteer(chat.id)
          if (!notes.length) return undefined
          flush()
          for (const text of notes) {
            parts.push({ type: 'steer', text })
            this.emit('event', { type: 'steer', chatId: chat.id, messageId: assistant.id, text })
          }
          return notes.join('\n\n')
        },
        onUsage: (u) => {
          usage.inputTokens += u.inputTokens
          usage.outputTokens += u.outputTokens
          usageStore.record(chat.ephemeral ? undefined : chat.id, model, u)
        },
        onThinking: (t) => {
          // Sent in the order it happened: text waiting to go out goes first.
          if (pending) flush()
          appendThinking(parts, t)
          pendingThinking += t
          timer ??= setTimeout(flush, FLUSH_MS)
        },
        onToken: (t) => {
          if (pendingThinking) flush()
          firstTokenAt ||= Date.now()
          assistant.content += t
          appendText(parts, t)
          pending += t
          timer ??= setTimeout(flush, FLUSH_MS)
        },
        onTool: (call) => {
          flush()
          toolCalls++
          const tool = { name: call.name, server: call.server }
          const part = toolPart(call.id, call.name, call.server, call.args)
          parts.push(part)
          assistant.tools = [...(assistant.tools ?? []), tool]
          this.emit('event', { type: 'tool', chatId: chat.id, messageId: assistant.id, tool, part: { ...part } })
        },
        onToolResult: (id, result, error) => {
          const part = parts.find((p) => p.type === 'tool' && p.id === id)
          if (part?.type !== 'tool') return
          finishTool(part, result, error)
          this.emit('event', { type: 'tool-done', chatId: chat.id, messageId: assistant.id, part: { ...part } })
        }
      })
      flush()

      if (controller.signal.aborted) {
        assistant.status = 'cancelled'
        assistant.note = 'Stopped'
        assistant.content = textOf(parts)
        return { ...assistant }
      }
      // A continued reply carries on after a paragraph break, like a new round.
      assistant.content = joinRound(prior, text, Boolean(prior && text))
      if (pause) {
        // Stopped at the cap; after-hooks run once the reply is finished.
        this.paused.set(chat.id, { messageId: assistant.id, pause, turn })
        assistant.toolLimit = true
        assistant.note = `Paused after ${maxRounds} rounds of tool calls`
        assistant.status = 'done'
        return { ...assistant }
      }
      const after = await pluginHost.afterTextGeneration(before.input_text, assistant.content, model)
      if (after.response_text !== assistant.content) assistant.parts = replaceText(parts, after.response_text)
      assistant.content = after.response_text
      assistant.status = 'done'
    } catch (err) {
      flush()
      // Streamed tokens have no breaks between rounds; the parts do.
      if (parts.length) assistant.content = textOf(parts)
      if (controller.signal.aborted) {
        assistant.status = 'cancelled'
        assistant.note = 'Stopped'
      } else {
        const e = err instanceof GenerationError ? err : new GenerationError((err as Error)?.message ?? String(err))
        assistant.status = 'error'
        assistant.error = e.message
        assistant.errorCode = e.code
        if (!chat.messages.includes(assistant)) {
          chat.messages.push(assistant)
          this.emit('event', { type: 'message', chatId: chat.id, message: { ...assistant } })
        }
      }
    } finally {
      if (timer) clearTimeout(timer)
      computer.endTurn(chat.id)
      this.running.delete(chat.id)
      const changed = changedFiles(chat.id, assistant.id)
      if (changed.length) assistant.changedFiles = changed
      if (!resume && assistant.status === 'done') assistant.durationMs = Date.now() - startedAt
      emitUpdate()
      chatStore.save(chat)
      // Told only when they're elsewhere; routines notify on their own.
      if (typed && !turn?.routine && toolCalls > 0 && !pause && !controller.signal.aborted) notify.replyFinished(chat.id, chat.title, assistant.status, assistant.content, assistant.error)
      trackGeneration(assistant, { startedAt, firstTokenAt, toolCalls, usage, paused: !!pause, via: user.via ? 'plugin' : typed ? 'typed' : 'app', resumed: !!resume })
      // A long task that finished: propose what's worth keeping, without holding up the reply.
      const reviewing = settings.get('reviewAfterTasks') !== false && (settings.get('skillsEnabled') !== false || settings.get('memoryEnabled') !== false)
      if (reviewing && typed && !pause && assistant.status === 'done' && toolCalls >= (settings.get('reviewMinToolCalls') || 6)) void this.review(chat, assistant, assistant.model || chat.model)
      // Steers the reply never got to (it answered without another tool round) go as the next message, with the rest.
      if (this.queued.get(chat.id)?.length) this.setQueue(chat.id, (this.queued.get(chat.id) ?? []).map((i) => ({ id: i.id, text: i.text })))
      if (assistant.status === 'done' && typed && !pause && !turn?.routine) void this.stopHooks(chat, user)
      else if (assistant.status !== 'cancelled' && !pause) setImmediate(() => this.sendQueued(chat.id))
    }
    return { ...assistant }
  }
}

/**
 * One `generation_finished` event per reply. Local (Ollama) replies also send PostHog's
 * `$ai_generation` so LLM analytics show local use next to cloud use; cloud replies are
 * recorded by the server, which knows their real token counts and cost.
 */
function trackGeneration(
  assistant: ChatMessage,
  turn: { startedAt: number; firstTokenAt: number; toolCalls: number; usage: { inputTokens: number; outputTokens: number }; paused: boolean; via: string; resumed: boolean }
): void {
  const model = assistant.model ?? ''
  const provider = model && isCloudModel(model) ? 'cloud' : 'ollama'
  const durationMs = Date.now() - turn.startedAt
  const status = turn.paused ? 'tool_cap' : assistant.status === 'cancelled' && assistant.note !== 'Stopped' ? 'cancelled_by_plugin' : assistant.status === 'cancelled' ? 'stopped' : assistant.status
  analytics.track('generation_finished', {
    status,
    error_code: assistant.status === 'error' ? (assistant.errorCode ?? 'UNKNOWN') : undefined,
    provider,
    model,
    duration_ms: durationMs,
    ttft_ms: turn.firstTokenAt ? turn.firstTokenAt - turn.startedAt : undefined,
    tool_calls: turn.toolCalls,
    via: turn.via,
    resumed: turn.resumed
  })
  if (provider !== 'ollama' || !model) return
  analytics.track('$ai_generation', {
    $ai_trace_id: assistant.id,
    $ai_model: model,
    $ai_provider: 'ollama',
    $ai_input_tokens: turn.usage.inputTokens,
    $ai_output_tokens: turn.usage.outputTokens,
    $ai_input_cost_usd: 0,
    $ai_output_cost_usd: 0,
    $ai_total_cost_usd: 0,
    $ai_latency: durationMs / 1000,
    $ai_is_error: assistant.status === 'error',
    $ai_error: assistant.status === 'error' ? (assistant.errorCode ?? 'UNKNOWN') : undefined,
    tool_calls: turn.toolCalls
  })
}

export const chatService = new ChatService()
