/** Tools that only read and look things up: what helpers get in plan mode. */
export const READ_ONLY_TOOLS = [
  'read_file',
  'file_list',
  'file_glob',
  'file_grep',
  'web_fetch',
  'web_search',
  'chat_search',
  'chat_read',
  'skill_load',
  'skill_read_file',
  'plugin_source',
  'todo_update',
  'wait'
]

/** The tool that shows the plan and asks to leave plan mode (exitPlan.ts). */
const EXIT_PLAN = 'exit_plan'

/**
 * What a chat in plan mode may still run: read, look up, plan out loud, ask, hand read-only tasks
 * to helpers, ask to leave plan mode, and MCP tools their server marks read-only (readOnlyHint).
 */
const PLAN_TOOLS = new Set([...READ_ONLY_TOOLS, 'ask_user', 'agent_run', 'agent_message', 'agent_stop', 'session_start', 'session_message', 'session_stop', EXIT_PLAN])

type PlanTool = { name: string; readOnly?: boolean; readOnlyHint?: boolean }

/** Whether a tool may run while a plan waits for the user's OK. */
export function runsInPlan(tool: PlanTool): boolean {
  return PLAN_TOOLS.has(tool.name) || tool.readOnly === true || tool.readOnlyHint === true
}

/**
 * The tools a turn is offered. In plan mode: the ones that run in plan mode, plus every MCP tool (named
 * in mcp), so the model knows what it can put in the plan; a call to one that changes things is refused
 * until the plan is approved. exit_plan only in plan mode.
 */
export function allowedTools<T extends PlanTool>(tools: T[], options: { plan?: boolean; mcp?: ReadonlySet<string> }): T[] {
  return options.plan ? tools.filter((t) => runsInPlan(t) || options.mcp?.has(t.name) === true) : tools.filter((t) => t.name !== EXIT_PLAN)
}

/** What a tool call answers in plan mode when the tool changes things. */
export function waitsForPlan(name: string): string {
  return `${name} can change things, so it can't run until the plan is approved. Put it in the plan as a step; it runs once the user approves.`
}
