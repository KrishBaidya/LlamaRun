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

/** A short hint of what a tool call was about: its first text argument. */
export function argHint(args: ToolPart['args']): string {
  const value = Object.values(args ?? {}).find((v) => typeof v === 'string' && v.trim()) as string | undefined
  if (!value) return ''
  const line = value.replace(/\s+/g, ' ').trim()
  return line.length > 60 ? `${line.slice(0, 59)}…` : line
}

const PATH_KEYS = ['path', 'file', 'file_path', 'filePath', 'filename']
const WRITE_TOOLS = /^(write_file|edit_file|create_file|delete_file|move_file|apply_patch)$/

/** The files the chat's tools read or changed (the Files tab), latest last; changed ones marked. */
export function filesOf(messages: ChatMessage[]): { path: string; changed: boolean }[] {
  const files = new Map<string, boolean>()
  for (const p of toolParts(messages)) {
    // A search's path is where it looked (often a folder), not a file it used.
    if (/grep|glob|search|find|list/.test(p.name)) continue
    for (const key of PATH_KEYS) {
      const v = p.args?.[key]
      if (typeof v !== 'string' || !v.trim() || v.length >= 260) continue
      const path = v.trim()
      const changed = files.get(path) || WRITE_TOOLS.test(p.name)
      files.delete(path)
      files.set(path, changed)
    }
  }
  return [...files].slice(-60).map(([path, changed]) => ({ path, changed }))
}

/** The latest to-do list (the Tasks tab). */
export function tasksOf(messages: ChatMessage[]): { text: string; status: StepStatus }[] {
  const todo = toolParts(messages).filter((p) => p.name === 'todo_update').at(-1)
  return todo ? todoItems(todo) : []
}

/** The commands the chat ran, oldest first (the Terminal tab). */
export function commandsOf(messages: ChatMessage[], limit = 30): { id: string; command: string; output: string; status: ToolPart['status'] }[] {
  return toolParts(messages)
    .filter((p) => p.name === 'run_command' && typeof p.args?.command === 'string')
    .slice(-limit)
    .map((p) => ({ id: p.id, command: String(p.args!.command), output: p.result ?? '', status: p.status }))
}

/** Tool calls that returned pictures, latest first (the Previews tab). */
export function previewsOf(messages: ChatMessage[], limit = 30): ToolPart[] {
  return toolParts(messages)
    .filter((p) => p.images?.length)
    .slice(-limit)
    .reverse()
}
