import type { ApprovalRequest } from '@shared/types'
import type { Approval } from '../assistant/approval'
import { settings } from '../settings'

/**
 * Plugin tools (and Llama Run's own open_file and open_url) ask the way Claude Code's MCP tools do: the
 * model's first call to each tool asks, and "Allow always" lets that tool run from then on. A tool the
 * plugin marks "always ask" (@llamarun.tool(always_ask=True), like Claude Code's requiresUserInteraction)
 * asks on every call, with no "Allow always". Nothing a plugin declares makes a tool ask less: always_ask
 * only adds prompts, and what the user allowed is kept here, never in the plugin. In routines (nobody to
 * answer) a tool that would ask is refused, as run_command is.
 */

export interface ToolGate {
  /** Where "Allow always" is kept: "plugin:<id>/<tool>" or "llama-run/<tool>". */
  key: string
  tool: string
  /** Who offers it, for the prompt ("Quick Launch"). */
  owner: string
  alwaysAsk?: boolean
}

export interface ToolPermissionDeps {
  ask(chatId: string | undefined, request: Omit<ApprovalRequest, 'id'>, signal?: AbortSignal): Promise<Approval>
  allowed(): string[]
  allow(key: string): void
}

export const pluginToolKey = (pluginId: string, tool: string): string => `plugin:${pluginId}/${tool}`
export const builtinToolKey = (tool: string): string => `llama-run/${tool}`

const defaults: ToolPermissionDeps = {
  ask: async (chatId, request, signal) => (await import('../assistant/approval')).askApproval(chatId, request, signal),
  allowed: () => settings.get('allowedTools') ?? [],
  allow: (key) => {
    const now = settings.get('allowedTools') ?? []
    if (!now.includes(key)) settings.set({ allowedTools: [...now, key] })
  }
}

/** Whether a call to this tool asks first. */
export function toolAsks(gate: ToolGate, allowed: string[]): boolean {
  return !!gate.alwaysAsk || !allowed.includes(gate.key)
}

/** The arguments as the user reads them in the prompt. */
function shownArgs(args: Record<string, unknown>): string {
  const entries = Object.entries(args ?? {})
  if (!entries.length) return '(no arguments)'
  return entries.map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n')
}

/** Asks before the model's call when the tool needs it; throws when the user (or nobody, in a routine) says no. */
export async function approveToolCall(
  gate: ToolGate,
  args: Record<string, unknown>,
  context: { chatId?: string; signal?: AbortSignal },
  deps: ToolPermissionDeps = defaults
): Promise<void> {
  if (!toolAsks(gate, deps.allowed())) return
  const answer = await deps.ask(
    context.chatId,
    {
      title: `Let the model use ${gate.tool} from ${gate.owner}?`,
      command: shownArgs(args),
      detail: gate.alwaysAsk ? `${gate.owner} asks for this tool every time.` : 'Allow it once, or always: it then runs without asking.',
      alwaysLabel: gate.alwaysAsk ? '' : `Always allow ${gate.tool}`
    },
    context.signal
  )
  if (answer === 'deny') throw new Error(`The user didn't allow ${gate.tool}. Ask them how to continue.`)
  if (answer === 'always' && !gate.alwaysAsk) deps.allow(gate.key)
}
