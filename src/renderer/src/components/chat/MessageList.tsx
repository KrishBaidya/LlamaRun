import { Fragment, memo, useEffect, useMemo, useRef, useState } from 'react'
import { AlertCircle, Blocks, Bot, Brain, Check, ChevronDown, ChevronLeft, ChevronRight, Copy, FoldVertical, GitCompare, GitFork, ListTodo, Loader2, MessageCircleQuestion, Mic, Pencil, RotateCcw, ShieldQuestion, Sparkles, Wand2, Wrench } from 'lucide-react'
import type { AgentRef, ApprovalAnswer, ApprovalRequest, ChatCompaction, ChatMessage, MessagePart, ToolPart, ModelCatalog } from '@shared/types'
import { Markdown } from '@/components/LazyMarkdown'
import { shownOffline } from '@shared/offlineMessage'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Textarea } from '@/components/ui/textarea'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { api, useProfile } from '@/hooks/use-llamarun'
import { cn, errorMessage } from '@/lib/utils'
import { PluginButtons, PluginToolCardBody, usePluginToolCard } from '@/components/plugins/surfaces'
import { AttachmentTile } from './attachments'
import { McpAppInline } from './McpApp'
import { ToolImages } from './ToolImages'
import { SESSION_TOOLS, agentIdOf, agentNote, useAgentPanel, useChatAgents, useOpenChat } from './agentPanel'
import { modelName, useModelCatalog } from './ModelPicker'
import { formatTokens, withoutImageMarks } from '@shared/text'
import { BUILTIN_SERVER, argHint, commandLine, planTitle } from '@shared/planState'
import { agentTurnPictures, inlinePictures, type InlinePictures } from '@shared/toolPictures'
import { toast } from 'sonner'

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      title="Copy"
      onClick={() => {
        void navigator.clipboard.writeText(text)
        setCopied(true)
        setTimeout(() => setCopied(false), 1200)
      }}
    >
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
    </Button>
  )
}

/** Editing a sent message: the chat forks there and the model replies again; the old branch stays (‹ 1/2 ›). */
function EditBox({ message, changesAfter, onSave, onCancel }: { message: ChatMessage; changesAfter: boolean; onSave: (text: string, undo: boolean) => void; onCancel: () => void }) {
  const [text, setText] = useState(message.content)
  const [undo, setUndo] = useState(false)
  return (
    <div className="flex w-full max-w-[80%] flex-col gap-2 rounded-2xl border bg-card p-2">
      <Textarea
        autoFocus
        value={text}
        rows={Math.min(10, Math.max(2, text.split('\n').length))}
        className="resize-none border-0 bg-transparent shadow-none focus-visible:ring-0"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onCancel()
          if (e.key === 'Enter' && !e.shiftKey && text.trim()) {
            e.preventDefault()
            onSave(text, undo)
          }
        }}
      />
      <div className="flex items-center gap-2">
        {changesAfter && (
          <label className="flex items-center gap-1.5 text-2xs text-muted-foreground">
            <Checkbox checked={undo} onCheckedChange={(v) => setUndo(v === true)} />
            Also undo the file changes made after this message
          </label>
        )}
        <span className="ms-auto flex gap-1.5">
          <Button size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button size="sm" disabled={!text.trim() || text === message.content} onClick={() => onSave(text, undo)}>
            Send
          </Button>
        </span>
      </div>
    </div>
  )
}

const UserMessage = memo(function UserMessage({
  message,
  chatId,
  busy,
  changesAfter,
  planStart
}: {
  message: ChatMessage
  chatId?: string
  busy?: boolean
  /** A later reply changed files the edit could undo. */
  changesAfter?: boolean
  /** This message started plan mode (/plan): it shows the command token. */
  planStart?: boolean
}) {
  const attachments = message.attachments ?? []
  const [editing, setEditing] = useState(false)
  const versions = message.versions?.length ?? 0
  const shown = message.version ?? versions - 1
  const switchTo = (i: number): void => void (chatId && api.chats.switchVersion(chatId, message.id, i))
  if (editing && chatId)
    return (
      <div className="flex flex-col items-end">
        <EditBox
          message={message}
          changesAfter={!!changesAfter}
          onCancel={() => setEditing(false)}
          onSave={(text, undo) => {
            editMessage(chatId, message.id, text, undo).then((sent) => sent && setEditing(false), (err: unknown) => toast.error(errorMessage(err)))
          }}
        />
      </div>
    )
  return (
    <div className="group flex flex-col items-end gap-1">
      {attachments.length > 0 && (
        <div className="flex max-w-[80%] flex-wrap justify-end gap-2">
          {attachments.map((a) => (
            <AttachmentTile key={a.id} a={a} />
          ))}
        </div>
      )}
      {message.content && (
        <div className="relative flex max-w-[80%] min-w-0 items-start">
          <span className="absolute top-1 right-full me-1 flex opacity-0 transition-opacity group-hover:opacity-100">
            {chatId && (
              <PluginButtons where="message" context={() => ({ chatId, messageId: message.id, messageText: message.content, role: 'user' })} />
            )}
            {chatId && !message.via && (
              <Button variant="ghost" size="icon-sm" title="Edit and send again" disabled={busy} onClick={() => setEditing(true)}>
                <Pencil className="size-3.5" />
              </Button>
            )}
            <CopyButton text={message.content} />
          </span>
          <div className="min-w-0 rounded-2xl border border-(--glass-edge) bg-message px-4 py-2.5 whitespace-pre-wrap wrap-anywhere shadow-[inset_0_1px_0_var(--glass-hl)] backdrop-blur-[18px]" data-selectable>
            <PromptText text={planStart && !/^\/plan\b/.test(message.content) ? `/plan ${message.content}` : message.content} />
          </div>
        </div>
      )}
      {message.skill && (
        <span className="inline-flex items-center gap-1 pe-1 text-2xs text-muted-foreground">
          <Sparkles className="size-3" /> Ran the {message.skill.name} skill
        </span>
      )}
      {versions > 1 && (
        <span className="inline-flex items-center gap-0.5 text-2xs text-muted-foreground">
          <Button variant="ghost" size="icon-sm" className="size-5" title="Previous version" disabled={busy || shown <= 0} onClick={() => switchTo(shown - 1)}>
            <ChevronLeft className="size-3" />
          </Button>
          {shown + 1}/{versions}
          <Button variant="ghost" size="icon-sm" className="size-5" title="Next version" disabled={busy || shown >= versions - 1} onClick={() => switchTo(shown + 1)}>
            <ChevronRight className="size-3" />
          </Button>
        </span>
      )}
      {message.hook && (
        <span className="inline-flex items-center gap-1 pe-1 text-2xs text-muted-foreground">
          <Bot className="size-3" /> Sent by your {message.hook} hook
        </span>
      )}
      {message.via && (
        <span className="inline-flex items-center gap-1 pe-1 text-2xs text-muted-foreground">
          {message.via.voice ? <Mic className="size-3" /> : <Bot className="size-3" />}
          {message.via.voice ? `Spoken to ${message.via.plugin}` : `Sent by ${message.via.plugin}`}
        </span>
      )}
      {message.prompt && (
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="inline-flex items-center gap-1 pe-1 text-2xs text-muted-foreground">
              <Wand2 className="size-3" /> Rewritten by a plugin
            </span>
          </TooltipTrigger>
          <TooltipContent className="max-w-sm whitespace-pre-wrap">{message.prompt}</TooltipContent>
        </Tooltip>
      )}
    </div>
  )
})

/** Extra line under a plan or quota error explaining the way out. */
function planHint(message: ChatMessage, pro: boolean, resets: string | null): string | null {
  if (message.errorCode === 'PLAN_REQUIRED') {
    return 'Upgrade to LlamaRun Pro to use this model, or pick a free one.'
  }
  if (message.errorCode === 'QUOTA_EXCEEDED') {
    const when = resets ? ` Your allowance resets on ${resets}.` : ''
    return pro
      ? `You’ve used this month’s cloud model requests.${when} Local Ollama models keep working.`
      : `You’ve used this month’s free cloud model requests.${when} Upgrade to Pro for more, or use a local Ollama model.`
  }
  return null
}

function ErrorCallout({ message, onRetry }: { message: ChatMessage; onRetry?: () => void }) {
  const code = message.errorCode
  const planError = code === 'PLAN_REQUIRED' || code === 'QUOTA_EXCEEDED'
  const profile = useProfile()
  const pro = profile?.plan?.tier === 'pro'
  const periodEnd = profile?.usage?.periodEnd
  const resets = periodEnd && !Number.isNaN(Date.parse(periodEnd)) ? new Date(periodEnd).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : null
  const hint = planError ? planHint(message, pro, resets) : null
  return (
    <div className="flex items-start gap-2.5 rounded-[12px] border border-destructive/25 bg-destructive/8 px-3.5 py-2.5 text-sm">
      <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" />
      <div className="min-w-0 flex-1 space-y-2">
        <p data-selectable>{message.error}</p>
        {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
        <div className="flex flex-wrap gap-1.5">
          {planError && !(code === 'QUOTA_EXCEEDED' && pro) && (
            <Button size="sm" onClick={() => void api.account.openUpgrade()}>
              <Sparkles /> Upgrade
            </Button>
          )}
          {onRetry && (
            <Button size="sm" variant="outline" onClick={onRetry}>
              <RotateCcw /> Retry
            </Button>
          )}
          {code === 'OLLAMA_UNAVAILABLE' && (
            <Button size="sm" variant="outline" onClick={() => void api.app.openExternal('https://ollama.com/download')}>
              Get Ollama
            </Button>
          )}
          {code === 'NOT_AUTHENTICATED' && (
            <Button size="sm" variant="outline" onClick={() => void api.auth.signIn()}>
              Sign in
            </Button>
          )}
          {(code === 'NO_MODEL' || code === 'OLLAMA_UNAVAILABLE' || code === 'NOT_AUTHENTICATED' || planError) && (
            <Button size="sm" variant="ghost" onClick={() => void api.app.openSettings('/')}>
              Choose another model
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}

/** Latest heading from a thinking block (Gemini titles each thought section with **Heading**), falling back to the first line. */
function thinkingTitle(text: string): string {
  const lines = text.trim().split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    const bold = line.match(/^\*\*([^*]+)\*\*$/)
    if (bold) return bold[1].trim()
    const heading = line.match(/^#{1,6}\s+(.+?)\s*#*$/)
    if (heading) return heading[1].replace(/\*\*/g, '').trim()
  }
  return (lines[0] ?? '').replace(/^#{1,6}\s+/, '').replace(/\*\*/g, '').trim()
}

/** The model's thinking between tool calls: its latest heading, the rest on click. */
const ThinkingNote = memo(function ThinkingNote({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  const trimmed = text.trim()
  if (!trimmed) return null
  const title = thinkingTitle(trimmed)
  return (
    <div className="w-full max-w-full text-xs text-muted-foreground">
      <button type="button" className="flex w-full min-w-0 items-center gap-1.5 text-left hover:text-foreground" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <Brain className="size-3 shrink-0" />
        <span className="min-w-0 truncate italic">{title}</span>
        <ChevronDown className={cn('size-3 shrink-0 transition-transform', open && 'rotate-180')} />
      </button>
      {open && <div className="mt-1 border-s border-border ps-3 opacity-90"><Markdown text={trimmed} /></div>}
    </div>
  )
})

/** A finished tool call's result in a few words: "142 lines", "2 images". */
function resultMeta(part: ToolPart): string {
  if (part.status !== 'done') return ''
  if (part.images?.length) return part.images.length === 1 ? 'image' : `${part.images.length} images`
  if (!part.result) return ''
  const lines = part.result.split('\n').length
  return lines > 1 ? `${lines} lines` : ''
}

const sameItems = (a: readonly unknown[] = [], b: readonly unknown[] = []): boolean => a.length === b.length && a.every((item, i) => item === b[i])

/** A reply still streaming draws itself on every update; a call in it that didn't change isn't drawn again. (Its pictures come as new lists each time.) */
const sameCall = (a: ToolCardProps, b: ToolCardProps): boolean => a.part === b.part && sameItems(a.inline?.images, b.inline?.images) && sameItems(a.inline?.earlier, b.inline?.earlier)

interface ToolCardProps {
  part: ToolPart
  /** The pictures it shows without being opened (see inlinePictures). */
  inline?: InlinePictures
}

/**
 * One tool call in a reply, where it happened: a pill with its name and status; its input and result a
 * click away.
 */
const ToolCard = memo(function ToolCard({ part, inline }: ToolCardProps) {
  const panel = useAgentPanel()
  const openChat = useOpenChat()
  const session = openChat && SESSION_TOOLS.includes(part.name) && part.status !== 'error' ? (part.session ?? (typeof part.args?.id === 'string' ? part.args.id : undefined)) : undefined
  if (session) return <SessionPill part={part} onOpen={() => openChat!(session)} />
  const agent = panel && isAgentCall(part) ? agentIdOf(part, panel.agents) : undefined
  return agent ? <AgentPill part={part} onOpen={() => panel!.open(agent)} /> : <ToolPill part={part} inline={inline} />
}, sameCall)

const isAgentCall = (part: ToolPart): boolean => part.name === 'agent_run' || part.name === 'agent_message'

/** The pictures a sub-agent's tools returned in the turn this call started, in a strip under it. */
function AgentPictures({ part }: { part: ToolPart }) {
  const agents = useChatAgents()
  const id = agentIdOf(part, agents)
  const agent = id ? agents.find((a) => a.id === id) : undefined
  const images = useMemo(() => (agent ? agentTurnPictures(part, agent) : []), [part, agent])
  return images.length ? <ToolImages images={images} strip /> : null
}

const ToolPill = memo(function ToolPill({ part, inline }: ToolCardProps) {
  const [open, setOpen] = useState(false)
  // The plugin that offers the tool may draw its card (SDK 1.6); the details stay a click away.
  const drawn = usePluginToolCard(part)
  const hint = part.name === 'exit_plan' && typeof part.args?.plan === 'string' ? planTitle(part.args.plan) : argHint(part.args)
  const hasArgs = part.args && Object.keys(part.args).length > 0
  const meta = resultMeta(part)
  // Pictures the tool made show under its pill (and under a card its plugin draws, which can't show
  // them), as `inline` says; opened, the call shows its own with its result.
  const images = part.status === 'done' && part.images?.length ? part.images : undefined
  const result = part.result && images ? withoutImageMarks(part.result) : part.result
  // A command the model ran reads as the shell line it was, its output under it.
  const shell = commandLine(part)
  return (
    <div className="flex max-w-full flex-col items-start gap-1.5">
      <button
        type="button"
        className="glass-chip inline-flex max-w-full min-w-0 items-center gap-[7px] rounded-full py-1 ps-2.5 pe-3 text-left text-[12.5px] text-muted-foreground backdrop-blur-[18px] transition-colors hover:text-foreground"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        {part.status === 'running' ? (
          <Loader2 className="size-[13px] shrink-0 animate-spin" />
        ) : part.status === 'error' ? (
          <AlertCircle className="size-[13px] shrink-0 text-destructive" />
        ) : (
          <Wrench className="size-[13px] shrink-0" />
        )}
        <b className="shrink-0 font-mono text-[12px] font-medium text-foreground">
          {part.server && part.server !== BUILTIN_SERVER ? `${part.server} › ` : ''}
          {part.name}
        </b>
        {hint && <span className="min-w-0 truncate">{hint}</span>}
        {part.status === 'done' && (
          <span className="inline-flex shrink-0 items-center gap-1 text-(--ok)">
            <Check className="size-[13px]" />
            {meta}
          </span>
        )}
      </button>
      {drawn && !open && (
        <div className="glass-card w-full overflow-hidden rounded-[12px]">
          <PluginToolCardBody html={drawn} />
        </div>
      )}
      {inline && !open && (
        <>
          <ToolImages images={inline.images} />
          {inline.earlier && <ToolImages images={inline.earlier} strip />}
        </>
      )}
      {isAgentCall(part) && !open && <AgentPictures part={part} />}
      {open && (
        <div className="glass-card flex w-full flex-col gap-1.5 rounded-[12px] px-3 py-2 text-[11.5px]">
          {shell ? (
            <div className="flex min-w-0 flex-col font-mono">
              {shell.cwd && (
                <span className="truncate text-muted-foreground" title={shell.cwd}>
                  {shell.cwd}
                </span>
              )}
              <div className="flex min-w-0 items-start gap-1.5">
                <span className={part.status === 'error' ? 'shrink-0 text-destructive' : 'shrink-0 text-primary'}>$</span>
                <span className="min-w-0 whitespace-pre-wrap break-words text-foreground">{shell.command}</span>
              </div>
              {shell.background && <span className="text-muted-foreground">Left running in the background</span>}
            </div>
          ) : (
            hasArgs && (
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-muted-foreground">
                {JSON.stringify(part.args, null, 2)}
              </pre>
            )
          )}
          {part.steps && part.steps.length > 0 && (
            <ol className="flex flex-col gap-0.5 border-s border-border ps-2 text-muted-foreground">
              {part.steps.map((step, i) => (
                <li key={i} className="flex min-w-0 items-center gap-1.5">
                  {step.status === 'error' ? <AlertCircle className="size-3 shrink-0 text-destructive" /> : <Wrench className="size-3 shrink-0" />}
                  <span className="shrink-0 font-medium text-foreground">{step.name}</span>
                  {step.hint && <span className="min-w-0 truncate opacity-80">{step.hint}</span>}
                </li>
              ))}
            </ol>
          )}
          {images && <ToolImages images={images} />}
          {(result || !images) && (
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono">{result ?? (part.status === 'running' ? 'Running…' : '')}</pre>
          )}
        </div>
      )}
      {part.app && part.status !== 'running' && (
        <div className="glass-card w-full rounded-[12px] p-1.5">
          <McpAppInline id={part.id} app={part.app} />
        </div>
      )}
    </div>
  )
}, sameCall)

/**
 * agent_run, agent_message in the chat window: the sub-agent's name and state, and the pictures its
 * tools returned in that turn; a click opens it in the side panel.
 */
function AgentPill({ part, onOpen }: { part: ToolPart; onOpen: () => void }) {
  const name = typeof part.args?.name === 'string' && part.args.name.trim() ? part.args.name.trim() : argHint(part.args)
  const calls = part.steps?.length ?? 0
  return (
    <div className="flex max-w-full flex-col items-start gap-1.5">
      <button
        type="button"
        onClick={onOpen}
        title="Open in the side panel"
        className="glass-chip inline-flex max-w-full min-w-0 items-center gap-[7px] rounded-full py-1 ps-2.5 pe-3 text-left text-[12.5px] text-muted-foreground backdrop-blur-[18px] transition-colors hover:text-foreground"
      >
        {part.status === 'running' ? <Loader2 className="size-[13px] shrink-0 animate-spin" /> : part.status === 'error' ? <AlertCircle className="size-[13px] shrink-0 text-destructive" /> : <Bot className="size-[13px] shrink-0" />}
        <b className="shrink-0 font-medium text-foreground">{part.name === 'agent_message' ? 'Message to agent' : 'Agent'}</b>
        {name && <span className="min-w-0 truncate">{name}</span>}
        {part.status === 'done' && calls > 0 && <span className="shrink-0">· {calls} tool call{calls === 1 ? '' : 's'}</span>}
        <ChevronRight className="size-3 shrink-0" />
      </button>
      <AgentPictures part={part} />
    </div>
  )
}

/** session_start, session_message, session_stop in the chat window: what went to the sub-session; a click opens that chat. */
function SessionPill({ part, onOpen }: { part: ToolPart; onOpen: () => void }) {
  const text = (key: string): string => (typeof part.args?.[key] === 'string' ? (part.args[key] as string).replace(/\s+/g, ' ').trim() : '')
  const hint = part.name === 'session_start' ? text('title') || text('task') : part.name === 'session_message' ? text('message') : ''
  const verb = part.name === 'session_start' ? 'Sub-session' : part.name === 'session_stop' ? 'Stopped sub-session' : 'Message to sub-session'
  return (
    <button
      type="button"
      onClick={onOpen}
      title="Open the sub-session"
      className="glass-chip inline-flex max-w-full min-w-0 items-center gap-[7px] rounded-full py-1 ps-2.5 pe-3 text-left text-[12.5px] text-muted-foreground backdrop-blur-[18px] transition-colors hover:text-foreground"
    >
      {part.status === 'running' ? <Loader2 className="size-[13px] shrink-0 animate-spin" /> : <GitFork className="size-[13px] shrink-0" />}
      <b className="shrink-0 font-medium text-foreground">{verb}</b>
      {hint && <span className="min-w-0 truncate">{hint}</span>}
      <ChevronRight className="size-3 shrink-0" />
    </button>
  )
}

/**
 * A background sub-agent's or sub-session's answer, back in the main conversation, or (in a
 * sub-session) what the chat that started it asked: one line, the text a click away.
 */
const AgentNote = memo(function AgentNote({ agent, text }: { agent: AgentRef; text: string }) {
  // In a sub-session, what its parent asked is the point of the turn: shown open.
  const [open, setOpen] = useState(agent.kind === 'parent')
  const openAgent = useAgentPanel()?.open
  const openChat = useOpenChat()
  const isChat = agent.kind === 'session' || agent.kind === 'parent'
  const openIt = isChat ? openChat && (() => openChat(agent.id)) : openAgent && (() => openAgent(agent.id))
  const { verb, body } = agentNote(text)
  return (
    <div className="w-full max-w-full text-xs text-muted-foreground">
      <div className="flex min-w-0 items-center gap-1.5">
        <button type="button" className="flex min-w-0 items-center gap-1.5 text-left hover:text-foreground" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          {isChat ? <GitFork className="size-3 shrink-0" /> : <Bot className="size-3 shrink-0" />}
          <span className="min-w-0 truncate">
            <b className="font-medium text-foreground">{agent.name}</b> {verb}
          </span>
          <ChevronDown className={cn('size-3 shrink-0 transition-transform', open && 'rotate-180')} />
        </button>
        {openIt && (
          <button type="button" className="shrink-0 underline-offset-2 hover:text-foreground hover:underline" onClick={openIt}>
            Open
          </button>
        )}
      </div>
      {open && body && (
        <div className="mt-1 border-s border-border ps-3 opacity-90">
          <Markdown text={body} />
        </div>
      )}
    </div>
  )
})

/** A prompt as typed, with a leading /command (as picked in the box) drawn as the plum command token. */
function PromptText({ text }: { text: string }) {
  const m = /^\/([\w:.-]+)(?=\s|$)\s*/.exec(text)
  if (!m) return <>{text}</>
  return (
    <>
      <code className="me-1 rounded-md bg-(--accent-soft) px-1.5 py-px font-mono text-[0.88em] font-medium text-primary">/{m[1]}</code>
      {text.slice(m[0].length)}
    </>
  )
}

/** "4.2 s", "1 min 12 s". */
export function formatDuration(ms: number): string {
  const s = ms / 1000
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)} s`
  const m = Math.floor(s / 60)
  return `${m} min ${Math.round(s - m * 60)} s`
}

/** "Llama Run fixed Screen Vision: reads the new reply format · Undo": one line, no card. */
function RepairLine({ message }: { message: ChatMessage }) {
  const repair = message.repair!
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const undo = async (): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      await api.plugins.undoChange(repair.pluginId, repair.version)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
      <Wand2 className="size-3.5 shrink-0" />
      <span className={cn(repair.undone && repair.verb !== 'put back' && 'line-through')}>
        Llama Run {repair.verb} <span className="text-foreground">{repair.plugin}</span>: {repair.what}
      </span>
      {repair.verb !== 'put back' &&
        (repair.undone ? (
          <span>· Undone</span>
        ) : (
          <>
            <span>·</span>
            <button type="button" className="underline-offset-2 hover:text-foreground hover:underline disabled:opacity-50" disabled={busy} onClick={() => void undo()}>
              {busy ? <Loader2 className="inline size-3 animate-spin" /> : 'Undo'}
            </button>
          </>
        ))}
      {error && <span className="text-destructive">{error}</span>}
    </div>
  )
}

/** How long text may stop arriving before the reply says it is still working. */
const QUIET_MS = 1200

/**
 * The line at the end of a streaming reply that says it's still working. A tool call only
 * appears once the model has finished writing it, so a long edit or a slow model can go quiet
 * for a while: without this the reply looks stopped. A running tool shows its own spinner,
 * and text arriving speaks for itself until it pauses.
 */
function WorkingNote({ parts, text, drafting }: { parts?: MessagePart[]; text?: string; drafting?: string }) {
  const last = parts?.at(-1)
  const growing = last?.type === 'text' ? last.text.length : last ? -1 : (text?.length ?? 0)
  const [quiet, setQuiet] = useState(false)
  useEffect(() => {
    setQuiet(false)
    const timer = setTimeout(() => setQuiet(true), QUIET_MS)
    return () => clearTimeout(timer)
  }, [growing, parts?.length])
  if (last?.type === 'tool' && last.status === 'running') return null
  if (drafting) {
    // The model is writing a tool call: say what it's about to do, as Claude Code does.
    return (
      <span className="inline-flex w-fit max-w-full min-w-0 items-center gap-1.5 text-sm text-muted-foreground">
        <Loader2 className="size-3.5 shrink-0 animate-spin" />
        <span className="shimmer-text min-w-0 truncate">{drafting}…</span>
      </span>
    )
  }
  const writing = last ? last.type === 'text' || last.type === 'steer' : !!text
  if (writing && !quiet) return null
  return (
    <span className="inline-flex w-fit items-center gap-1.5 text-sm text-muted-foreground">
      <Loader2 className="size-3.5 shrink-0 animate-spin" />
      <span className="shimmer-text">{writing ? 'Working…' : 'Thinking…'}</span>
    </span>
  )
}

const AssistantMessage = memo(function AssistantMessage({
  chatId,
  undoChatId,
  message,
  isLast,
  busy,
  catalog,
  onRetry,
  planInPanel
}: {
  chatId?: string
  undoChatId?: string
  message: ChatMessage
  isLast: boolean
  busy?: boolean
  /** For the name of the model that wrote it. */
  catalog: ModelCatalog | null
  onRetry?: () => void
  /** The side panel shows the plan and its to-do list, so the thread leaves them out. */
  planInPanel?: boolean
}) {
  const streaming = message.status === 'streaming'
  // Replies with parts show text and tool calls in the order they happened; older ones keep the chip row.
  const parts = message.parts?.length ? message.parts : null
  const lastTodo = parts?.filter((p): p is ToolPart => p.type === 'tool' && p.name === 'todo_update').at(-1)?.id
  const pictures = useMemo(() => (parts ? inlinePictures(parts) : null), [parts])
  return (
    <div className="group flex flex-col gap-2.5">
      {!parts && message.tools?.length ? (
        <div className="flex flex-wrap gap-1.5">
          {message.tools.map((t, i) => (
            <span
              key={i}
              className="inline-flex items-center gap-1.5 rounded-md border border-border/70 bg-card px-2 py-0.5 text-2xs text-muted-foreground"
            >
              <Wrench className="size-3" />
              {t.server ? `${t.server} › ` : ''}
              {t.name}
            </span>
          ))}
        </div>
      ) : null}

      {message.from && (
        <span className="inline-flex w-fit items-center gap-1.5 text-2xs text-muted-foreground">
          <Blocks className="size-3" /> From {message.from.plugin}
        </span>
      )}

      {parts ? (
        <>
          {parts.map((p, i) =>
            p.type === 'tool' ? (
              planInPanel && (p.name === 'todo_update' || p.name === 'exit_plan') ? null : p.name === 'todo_update' ? (
                // Only the latest list is drawn; earlier updates are replaced by it.
                p.id === lastTodo ? <TodoList key={p.id} part={p} /> : null
              ) : (
                <ToolCard key={p.id} part={p} inline={pictures?.get(p.id)} />
              )
            ) : p.type === 'thinking' ? (
              <ThinkingNote key={i} text={p.text} />
            ) : p.type === 'steer' && p.agent ? (
              <AgentNote key={i} agent={p.agent} text={p.text} />
            ) : p.type === 'steer' ? (
              <div key={i} className="ms-auto max-w-[80%] rounded-2xl bg-message/70 px-3 py-1.5 text-xs whitespace-pre-wrap wrap-anywhere" title="Sent while the reply was working">
                {p.text}
              </div>
            ) : p.text.trim() ? (
              <Markdown key={i} text={p.text} streaming={streaming && i === parts.length - 1} offline={shownOffline(message)} />
            ) : null
          )}
          {streaming && <WorkingNote parts={parts} drafting={message.drafting} />}
        </>
      ) : message.content ? (
        <>
          <Markdown text={message.content} streaming={streaming} offline={shownOffline(message)} />
          {streaming && <WorkingNote text={message.content} drafting={message.drafting} />}
        </>
      ) : streaming ? (
        <span className="shimmer-text w-fit text-sm">{message.tools?.length ? 'Using tools…' : 'Thinking…'}</span>
      ) : null}

      {message.attachments?.length ? (
        <div className="flex flex-wrap gap-2">
          {message.attachments.map((a) => (
            <AttachmentTile key={a.id} a={a} large />
          ))}
        </div>
      ) : null}

      {(chatId ?? undoChatId) && message.changedFiles?.length && !streaming ? <ChangedFiles chatId={(chatId ?? undoChatId)!} message={message} /> : null}
      {message.undoneFiles ? (
        <p className="text-xs text-muted-foreground italic">
          Undid the changes to {message.undoneFiles} file{message.undoneFiles === 1 ? '' : 's'}.
        </p>
      ) : null}
      {chatId && message.suggestions && !streaming && <SuggestionsCard chatId={chatId} message={message} />}

      {message.status === 'error' && <ErrorCallout message={message} onRetry={isLast ? onRetry : undefined} />}
      {message.status === 'cancelled' && message.interrupted ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="italic">Interrupted when Llama Run closed</span>
          {isLast && chatId && !busy && (
            <Button size="sm" variant="outline" className="h-6 px-2 text-xs" onClick={() => void api.chats.send(chatId, 'Continue')}>
              Continue
            </Button>
          )}
        </div>
      ) : message.status === 'cancelled' ? (
        <p className="text-xs text-muted-foreground italic">{message.note ?? 'Stopped'}</p>
      ) : null}

      {!streaming && (message.content || isLast) && (
        <div className="flex min-h-7 items-center gap-1 text-[12.5px] font-medium text-muted-foreground">
          {message.model && !message.from && (
            <span className="me-1">
              {[message.plan ? 'Plan mode' : '', modelName(catalog, message.model), message.durationMs ? formatDuration(message.durationMs) : ''].filter(Boolean).join(' · ')}
            </span>
          )}
          <span className={cn('flex items-center gap-0.5 transition-opacity', isLast ? 'opacity-100' : 'opacity-0 group-hover:opacity-100')}>
            {message.content && <CopyButton text={message.content} />}
            {isLast && onRetry && message.status !== 'error' && (
              <Button variant="ghost" size="icon-sm" title="Regenerate" onClick={onRetry}>
                <RotateCcw className="size-3.5" />
              </Button>
            )}
            {chatId && message.content && (
              <PluginButtons where="message" context={() => ({ chatId, messageId: message.id, messageText: message.content, role: 'assistant' })} />
            )}
          </span>
        </div>
      )}
    </div>
  )
})

/** Asks whether an undo may throw away these later edits of someone else's too. */
function loseLater(later: { path: string; by: string }[]): boolean {
  const name = (p: string): string => p.split(/[\\/]/).pop() ?? p
  const lines = [...new Set(later.map((l) => `${l.by} changed ${name(l.path)} after this.`))]
  return window.confirm(`${lines.join('\n')}\n\nUndo puts back each file as it was before, so those later changes are lost too. Undo anyway?`)
}

/**
 * Undoes the file edits of a reply or a background sub-agent's turn. When later edits to the same files
 * (another reply's, a sub-agent's, a sub-session's) would be lost too, it says so and asks first.
 */
export async function undoFileChanges(chatId: string, messageId: string): Promise<void> {
  const asked = await api.chats.undoFiles(chatId, messageId)
  if (asked?.later.length && loseLater(asked.later)) await api.chats.undoFiles(chatId, messageId, true)
}

/** Sends an edited message, undoing the file changes made after it when asked (and asking first, as above). False: not sent. */
async function editMessage(chatId: string, messageId: string, text: string, undo: boolean): Promise<boolean> {
  const asked = await api.chats.edit(chatId, messageId, text, undo)
  if (!asked?.later.length) return true
  if (!loseLater(asked.later)) return false
  await api.chats.edit(chatId, messageId, text, undo, true)
  return true
}

/** The user's files a reply changed with its file tools, and the way back. */
function ChangedFiles({ chatId, message }: { chatId: string; message: ChatMessage }) {
  const [error, setError] = useState<string | null>(null)
  const files = message.changedFiles!
  const name = (p: string): string => p.split(/[\\/]/).pop() ?? p
  return (
    <div className="flex flex-col gap-1 text-xs text-muted-foreground">
      <div className="flex flex-wrap items-center gap-1.5">
        <span title={files.join('\n')}>
          Changed {files.length === 1 ? name(files[0]) : `${files.length} files`}
        </span>
        <Button
          size="sm"
          variant="ghost"
          className="h-6 px-2 text-xs"
          title="Undo this reply's file edits."
          onClick={() => undoFileChanges(chatId, message.id).catch((e: unknown) => setError(errorMessage(e)))}
        >
          <RotateCcw className="size-3" /> Undo file changes
        </Button>
      </div>
      {error && <p className="text-destructive">{error}</p>}
    </div>
  )
}

/** What the review after a long task proposes keeping. Nothing is kept until the user clicks. */
function SuggestionsCard({ chatId, message }: { chatId: string; message: ChatMessage }) {
  const [error, setError] = useState<string | null>(null)
  const s = message.suggestions!
  const keep = (what: 'skill' | number | 'dismiss'): void => {
    setError(null)
    api.chats.keepSuggestion(chatId, message.id, what).catch((e: unknown) => setError(errorMessage(e)))
  }
  return (
    <div className="flex flex-col gap-2 rounded-[12px] border border-border/70 bg-card px-3.5 py-3 text-sm">
      <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
        <Sparkles className="size-3.5" /> Keep for next time?
      </div>
      {s.skill && (
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <p className="font-medium">Skill: {s.skill.name}</p>
            <p className="text-xs text-muted-foreground">{s.skill.description}</p>
          </div>
          <Button size="sm" variant="outline" onClick={() => keep('skill')}>
            Save skill
          </Button>
        </div>
      )}
      {s.memories?.map((m, i) => (
        <div key={m.text} className="flex items-start gap-2">
          <p className="min-w-0 flex-1 text-xs">
            <span className="text-muted-foreground">{m.kind === 'user' ? 'About you: ' : 'Note: '}</span>
            {m.text}
          </p>
          <Button size="sm" variant="outline" onClick={() => keep(i)}>
            Remember
          </Button>
        </div>
      ))}
      {error && <p className="text-xs text-destructive">{error}</p>}
      <Button size="sm" variant="ghost" className="w-fit" onClick={() => keep('dismiss')}>
        Dismiss
      </Button>
    </div>
  )
}

/** The model's to-do list (todo_update): only its latest version is drawn, where it was last updated. */
function TodoList({ part }: { part: ToolPart }) {
  const items = (Array.isArray(part.args?.items) ? part.args.items : []) as { text?: string; status?: string }[]
  if (!items.length) return null
  return (
    <div className="flex w-full max-w-full flex-col gap-1 rounded-lg border border-border/70 bg-card px-3 py-2 text-xs">
      {items.map((item, i) => (
        <div key={i} className={cn('flex items-start gap-2', item.status === 'done' && 'text-muted-foreground line-through')}>
          {item.status === 'done' ? (
            <Check className="mt-0.5 size-3 shrink-0" />
          ) : item.status === 'in_progress' ? (
            <Loader2 className="mt-0.5 size-3 shrink-0 animate-spin" />
          ) : (
            <span className="mt-0.5 size-3 shrink-0 rounded-full border border-muted-foreground/60" />
          )}
          <span className="min-w-0">{item.text}</span>
        </div>
      ))}
    </div>
  )
}

/** The model asks the user to choose (ask_user): an option, an answer of their own, or no answer. */
function QuestionCard({ request }: { request: ApprovalRequest }) {
  const [text, setText] = useState('')
  const reply = (answer: string): void => void api.chats.answerQuestion(request.id, answer)
  return (
    <div className="glass-card flex flex-col gap-3 overflow-hidden rounded-2xl pb-3.5 text-sm shadow-[inset_0_1px_0_var(--glass-hl),0_12px_30px_-20px_var(--glass-drop)]">
      <div className="flex items-center gap-2 bg-(--accent-soft) px-4 py-2.5 font-semibold text-primary">
        <MessageCircleQuestion className="size-4" /> {request.title}
      </div>
      <div className="flex flex-wrap gap-1.5 px-4">
        {(request.options ?? []).map((option) => (
          <Button key={option} size="sm" variant="outline" onClick={() => reply(option)}>
            {option}
          </Button>
        ))}
      </div>
      {request.other && (
        <form
          className="flex gap-1.5 px-4"
          onSubmit={(e) => {
            e.preventDefault()
            if (text.trim()) reply(text.trim())
          }}
        >
          <input
            className="glass-chip min-w-0 flex-1 rounded-[10px] px-3 py-1.5 text-sm outline-none focus:ring-2 focus:ring-ring/30"
            placeholder="Or type your answer"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <Button size="sm" type="submit" disabled={!text.trim()}>
            Send
          </Button>
        </form>
      )}
      <Button size="sm" variant="ghost" className="mx-4 w-fit" onClick={() => void api.chats.answerApproval(request.id, 'deny')}>
        Skip
      </Button>
    </div>
  )
}

/** The model's plan (exit_plan) where there is no chat box sheet (the hotkey overlay): start on it, or keep planning. */
function PlanCard({ request }: { request: ApprovalRequest }) {
  const [changes, setChanges] = useState('')
  return (
    <div className="glass-card flex flex-col gap-3 overflow-hidden rounded-2xl pb-3.5 text-sm">
      <div className="flex items-center gap-2 bg-(--accent-soft) px-4 py-2.5 font-semibold text-primary">
        <ListTodo className="size-4" /> {request.title}
      </div>
      <div className="mx-4 max-h-[50vh] overflow-y-auto rounded-[10px] border border-(--glass-edge) bg-(--code-background) px-3 py-2">
        <Markdown text={request.detail} />
      </div>
      <form
        className="flex flex-col gap-1.5 px-4"
        onSubmit={(e) => {
          e.preventDefault()
          if (changes.trim()) void api.chats.answerQuestion(request.id, changes.trim())
        }}
      >
        <input
          className="glass-chip min-w-0 flex-1 rounded-[10px] px-3 py-1.5 text-sm outline-none focus:ring-2 focus:ring-ring/30"
          placeholder="What should change? (Enter to keep planning)"
          value={changes}
          onChange={(e) => setChanges(e.target.value)}
        />
        <div className="flex flex-wrap gap-1.5">
          <Button size="sm" type="button" onClick={() => void api.chats.answerApproval(request.id, 'once')}>
            Approve and start
          </Button>
          <Button size="sm" variant="outline" type="submit" disabled={!changes.trim()}>
            Keep planning
          </Button>
          <Button size="sm" variant="ghost" type="button" onClick={() => void api.chats.answerApproval(request.id, 'deny')}>
            Dismiss
          </Button>
        </div>
      </form>
    </div>
  )
}

/** A change the model proposes (a plugin it improved): the diff to review, then apply it or not. */
function ChangeCard({ request }: { request: ApprovalRequest }) {
  return (
    <div className="glass-card flex flex-col gap-3 overflow-hidden rounded-2xl pb-3.5 text-sm">
      <div className="flex items-center gap-2 bg-(--accent-soft) px-4 py-2.5 font-semibold text-primary">
        <GitCompare className="size-4" /> {request.title}
      </div>
      <div className="mx-4 max-h-[55vh] overflow-y-auto" data-selectable>
        <Markdown text={request.detail} />
      </div>
      <div className="flex flex-wrap gap-1.5 px-4">
        <Button size="sm" onClick={() => void api.chats.answerApproval(request.id, 'once')}>
          Apply
        </Button>
        <Button size="sm" variant="ghost" onClick={() => void api.chats.answerApproval(request.id, 'deny')}>
          Don’t apply
        </Button>
      </div>
    </div>
  )
}

function ApprovalCard({ request }: { request: ApprovalRequest }) {
  const answer = (a: ApprovalAnswer): void => void api.chats.answerApproval(request.id, a)
  if (request.kind === 'question') return <QuestionCard request={request} />
  if (request.kind === 'plan') return <PlanCard request={request} />
  if (request.kind === 'change') return <ChangeCard request={request} />
  return (
    <div className="glass-card flex flex-col gap-3 overflow-hidden rounded-2xl pb-3.5 text-sm shadow-[inset_0_1px_0_var(--glass-hl),0_12px_30px_-20px_var(--glass-drop)]">
      <div className="flex items-center gap-2 bg-(--accent-soft) px-4 py-2.5 font-semibold text-primary">
        <ShieldQuestion className="size-4" /> {request.title}
      </div>
      <pre className="mx-4 overflow-x-auto rounded-[10px] border border-(--glass-edge) bg-(--code-background) px-3 py-2 font-mono text-[12.5px] whitespace-pre-wrap" data-selectable>
        {request.command}
      </pre>
      <p className="mx-4 text-[13px] text-muted-foreground">{request.detail}</p>
      <div className="flex flex-wrap gap-1.5 px-4">
        <Button size="sm" onClick={() => answer('once')}>
          Allow once
        </Button>
        {request.chatLabel && (
          <Button size="sm" variant="outline" onClick={() => answer('chat')}>
            {request.chatLabel}
          </Button>
        )}
        {request.alwaysLabel && (
          <Button size="sm" variant="outline" onClick={() => answer('always')}>
            {request.alwaysLabel}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={() => answer('deny')}>
          Deny
        </Button>
      </div>
    </div>
  )
}


/** Where older messages were summarised: the model sees the summary instead of everything above. */
function CompactionDivider({ compaction }: { compaction: ChatCompaction }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="flex flex-col gap-2">
      <button
        onClick={() => setOpen((o) => !o)}
        className="flex items-center gap-2 text-2xs text-muted-foreground hover:text-foreground"
        aria-expanded={open}
      >
        <span className="h-px flex-1 bg-border" />
        <FoldVertical className="size-3" />
        Conversation compacted · {formatTokens(compaction.tokensBefore)} → {formatTokens(compaction.tokensAfter)} tokens
        <ChevronDown className={cn('size-3 transition-transform', open && 'rotate-180')} />
        <span className="h-px flex-1 bg-border" />
      </button>
      {open && (
        <div className="rounded-[12px] border border-border/70 bg-card px-4 py-3 text-sm">
          <p className="mb-2 text-2xs text-muted-foreground">The model sees this summary instead of the messages above.</p>
          <Markdown text={compaction.summary} />
        </div>
      )}
    </div>
  )
}

/** What a click opens or closes changes the thread's height within this long (ms). */
const CLICK_MS = 300
const atEnd = (el: HTMLElement): boolean => el.scrollHeight - el.scrollTop - el.clientHeight < 48

/**
 * Thread timeline in T3 Code's layout: centered column, user turns as
 * right-aligned bubbles, assistant turns as plain full-width markdown.
 */
export function MessageList({
  chatId,
  undoChatId,
  messages,
  busy,
  onRetry,
  className,
  compact,
  compaction,
  compacting,
  approval,
  planInComposer,
  planInPanel
}: {
  chatId?: string
  /**
   * Without chatId (a sub-agent's transcript): the chat whose Undo file changes buttons these
   * messages get, and nothing else of the chat's (no editing, no Continue).
   */
  undoChatId?: string
  messages: ChatMessage[]
  busy: boolean
  onRetry?: () => void
  className?: string
  compact?: boolean
  compaction?: ChatCompaction
  compacting?: boolean
  approval?: ApprovalRequest | null
  /** The plan to approve shows as a sheet in the chat box, not as a card here. */
  planInComposer?: boolean
  /** The side panel is showing the plan: its cards stay out of the thread. */
  planInPanel?: boolean
}) {
  const scroller = useRef<HTMLDivElement>(null)
  const column = useRef<HTMLDivElement>(null)
  /** Follow the reply as it grows: true while the thread is scrolled to its end. */
  const stick = useRef(true)
  /** When something in the thread was last clicked. */
  const clickedAt = useRef(0)
  const catalog = useModelCatalog()
  const last = messages[messages.length - 1]
  // Which prompts started plan mode: the reply after them was written in plan mode and the one before wasn't.
  const planStarts = useMemo(() => {
    let before = false
    return messages.map((m, i) => {
      if (m.role !== 'user') {
        before = !!m.plan
        return false
      }
      return !before && !!messages[i + 1]?.plan
    })
  }, [messages])
  // For each message: did a later reply change files that are still changed? (One pass, not one per message.)
  const changesAfter = useMemo(() => {
    const out: boolean[] = new Array(messages.length).fill(false)
    let seen = false
    for (let i = messages.length - 1; i >= 0; i--) {
      out[i] = seen
      if (messages[i].changedFiles?.length && !messages[i].undoneFiles) seen = true
    }
    return out
  }, [messages])

  // Whatever makes the thread longer (text, tool calls, thinking, a picture or diagram that loads late) keeps its end in view.
  useEffect(() => {
    const el = scroller.current
    if (!el || !column.current) return
    const observer = new ResizeObserver(() => {
      // Except what the user just opened or closed: that stays where they clicked it.
      if (performance.now() - clickedAt.current < CLICK_MS) stick.current = atEnd(el)
      else if (stick.current) el.scrollTop = el.scrollHeight
    })
    observer.observe(column.current)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  // New turn from the user, or another chat: always jump to the end.
  useEffect(() => {
    if (last?.role !== 'user') return
    stick.current = true
    clickedAt.current = 0
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight })
  }, [last?.id, last?.role])

  return (
    <div
      ref={scroller}
      onScroll={(e) => {
        stick.current = atEnd(e.currentTarget)
      }}
      onClickCapture={() => (clickedAt.current = performance.now())}
      className={cn('min-h-0 flex-1 overflow-x-hidden overflow-y-auto', compact ? 'px-4' : 'px-6', className)}
    >
      <div ref={column} className={cn('mx-auto flex w-full flex-col', compact ? 'max-w-3xl gap-4 py-3' : 'max-w-[680px] gap-6 pt-[18px] pb-6')}>
        {messages.map((m, i) => (
          <Fragment key={m.id}>
            {m.role === 'user' && m.agent ? (
              <AgentNote agent={m.agent} text={m.content} />
            ) : m.role === 'user' ? (
              <UserMessage message={m} chatId={chatId} busy={busy} changesAfter={changesAfter[i]} planStart={planStarts[i]} />
            ) : (
              m.repair ? <RepairLine message={m} /> : <AssistantMessage chatId={chatId} undoChatId={undoChatId} message={m} isLast={i === messages.length - 1} busy={busy && i === messages.length - 1} catalog={catalog} onRetry={onRetry} planInPanel={planInPanel} />
            )}
            {compaction?.throughMessageId === m.id && <CompactionDivider compaction={compaction} />}
          </Fragment>
        ))}
        {approval && !(planInComposer && approval.kind === 'plan') && <ApprovalCard request={approval} />}
        {compacting ? (
          <span className="shimmer-text inline-flex w-fit items-center gap-1.5 text-sm">
            <FoldVertical className="size-3.5" /> Compacting conversation…
          </span>
        ) : (
          busy && last?.role === 'user' && <span className="shimmer-text w-fit text-sm">Thinking…</span>
        )}
      </div>
    </div>
  )
}
