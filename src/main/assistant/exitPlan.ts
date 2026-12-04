import type { McpToolInfo } from '@shared/types'
import type { McpToolResult } from '../mcp/manager'
import { approvals } from './approval'

export const EXIT_PLAN = 'exit_plan'

/** Offered only while plan mode is on (see planMode.ts). */
export const exitPlanTool: McpToolInfo = {
  name: EXIT_PLAN,
  server: 'Llama Run',
  description:
    'Show the user your plan and ask to leave plan mode. If they approve, plan mode turns off and every tool is available again for the rest of this reply. If not, you get what they said instead.',
  inputSchema: {
    type: 'object',
    properties: { plan: { type: 'string', description: 'The plan, in Markdown.' } },
    required: ['plan']
  }
}

const text = (t: string, isError = false): McpToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError } : {}) })

/** The plan card: approve (plan mode turns off via `leave`), keep planning with what the user typed, or dismiss. */
export async function runExitPlan(args: Record<string, unknown>, chatId: string, leave: () => void, signal?: AbortSignal): Promise<McpToolResult> {
  const plan = typeof args.plan === 'string' ? args.plan.trim() : ''
  if (!plan) return text('"plan" is empty: write the plan there.', true)
  const answer = await approvals.plan(chatId, plan, signal)
  if (answer.approved) {
    leave()
    return text('The user approved the plan. Plan mode is off and every tool is available.')
  }
  return text(answer.feedback ? `The user wants changes before starting: ${answer.feedback}` : 'The user did not approve the plan. Plan mode stays on.')
}
