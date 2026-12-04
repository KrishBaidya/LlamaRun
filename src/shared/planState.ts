import type { ApprovalRequest, ChatMessage, ToolPart } from './types'

/** The server name Llama Run's own tools carry (MCP servers have theirs). */
export const BUILTIN_SERVER = 'Llama Run'

export type StepStatus = 'done' | 'running' | 'pending'

export interface PlanView {
  /** The plan as the model wrote it (Markdown). */
  text: string
  title: string
  steps: { text: string; status: StepStatus }[]
  /** Waiting for the user to approve it (the exit_plan card is open). */
  pending: boolean
}

function toolParts(messages: ChatMessage[]): ToolPart[] {
  return messages.flatMap((m) => (m.parts ?? []).filter((p): p is ToolPart => p.type === 'tool'))
}

/** The plan's title: its first heading, else its first line, without Markdown. */
export function planTitle(text: string): string {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean)
  const heading = lines.find((l) => /^#{1,6}\s/.test(l))
  const line = heading ?? lines[0] ?? ''
  return line.replace(/^#{1,6}\s+/, '').replace(/[*_`]/g, '').replace(/[:.]$/, '').trim() || 'Plan'
}

/** The plan's steps: its top-level numbered items ("1. Do this"), else its bullets. */
export function planSteps(text: string): string[] {
  const clean = (s: string): string => s.replace(/\*\*/g, '').replace(/`/g, '').trim()
  const numbered = [...text.matchAll(/^\s{0,3}\d+[.)]\s+(.+)$/gm)].map((m) => clean(m[1]))
  if (numbered.length) return numbered
  return [...text.matchAll(/^[-*]\s+(.+)$/gm)].map((m) => clean(m[1]))
}

function todoItems(part: ToolPart): { text: string; status: StepStatus }[] {
  const items = Array.isArray(part.args?.items) ? (part.args.items as { text?: string; status?: string }[]) : []
  return items
    .filter((i) => typeof i.text === 'string' && i.text.trim())
    .map((i) => ({ text: i.text!.trim(), status: i.status === 'done' ? 'done' : i.status === 'in_progress' ? 'running' : 'pending' }))
}

/**
 * The chat's current plan for the side panel: the one waiting for approval, else
 * the last one the model presented (exit_plan). Its live progress comes from the
 * model's to-do list (todo_update) written after it, when there is one.
 */
export function planOf(messages: ChatMessage[], approval: ApprovalRequest | null | undefined): PlanView | null {
  const tools = toolParts(messages)
  const pending = approval?.kind === 'plan'
  let text = pending ? approval.detail : ''
  let from = tools.length
  if (!pending) {
    for (let i = tools.length - 1; i >= 0; i--) {
      const plan = tools[i].name === 'exit_plan' ? tools[i].args?.plan : undefined
      if (typeof plan === 'string' && plan.trim()) {
        text = plan
        from = i
        break
      }
    }
  }
  // A to-do list written after the plan tracks its steps.
  const todo = tools.slice(pending ? 0 : from).filter((p) => p.name === 'todo_update').at(-1)
  const tracked = todo && !pending ? todoItems(todo) : []
  if (!text.trim() && !tracked.length) return null
  const steps = tracked.length ? tracked : planSteps(text).map((s) => ({ text: s, status: 'pending' as const }))
  return { text, title: text.trim() ? planTitle(text) : 'Plan', steps, pending }
}

export interface ActivityItem {
  id: string
  name: string
  server: string
  hint: string
  status: ToolPart['status']
}

/** A short hint of what a tool call was about: its first text argument. */
export function argHint(args: ToolPart['args']): string {
  const value = Object.values(args ?? {}).find((v) => typeof v === 'string' && v.trim()) as string | undefined
  if (!value) return ''
  const line = value.replace(/\s+/g, ' ').trim()
  return line.length > 60 ? `${line.slice(0, 59)}…` : line
}

/** Every tool call in the chat, latest first (the Activity tab). */
export function activityOf(messages: ChatMessage[], limit = 40): ActivityItem[] {
  return toolParts(messages)
    .filter((p) => p.name !== 'todo_update')
    .slice(-limit)
    .reverse()
    .map((p) => ({ id: p.id, name: p.name, server: p.server, hint: argHint(p.args), status: p.status }))
}

const PATH_KEYS = ['path', 'file', 'file_path', 'filePath', 'filename']

/** What the chat is working with (the Context tab): its folder, files the tools touched, MCP servers used. */
export function contextOf(messages: ChatMessage[], project: string | undefined): { folder?: string; files: string[]; servers: string[] } {
  const files = new Set<string>()
  const servers = new Set<string>()
  for (const p of toolParts(messages)) {
    if (p.server && p.server !== BUILTIN_SERVER) servers.add(p.server)
    for (const key of PATH_KEYS) {
      const v = p.args?.[key]
      if (typeof v === 'string' && v.trim() && v.length < 260) files.add(v.trim())
    }
  }
  return { folder: project, files: [...files].slice(-24), servers: [...servers] }
}
