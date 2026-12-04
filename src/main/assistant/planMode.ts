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
 * What a chat in plan mode may still do: read, look up, plan out loud, ask, hand read-only tasks
 * to helpers, and ask to leave plan mode. Not MCP tools their server calls read-only: that's the
 * server's word, and a tool it got wrong (one that makes a draft) would act before the plan is approved.
 */
const PLAN_TOOLS = new Set([...READ_ONLY_TOOLS, 'ask_user', 'agent_run', EXIT_PLAN])

/** The tools a turn keeps: in plan mode only PLAN_TOOLS and read-only tools; exit_plan only in plan mode. Enforced on the tools offered and again on every call. */
export function allowedTools<T extends { name: string; readOnly?: boolean }>(tools: T[], options: { plan?: boolean }): T[] {
  return options.plan ? tools.filter((t) => PLAN_TOOLS.has(t.name) || t.readOnly === true) : tools.filter((t) => t.name !== EXIT_PLAN)
}
