/**
 * The command-line arguments Llama Run is started with. Read before the app is ready, so this module
 * stays free of anything heavier than plain string checks.
 */

/** Started from a plugin app's shortcut: open just that app's window. */
export const APP_ARG = '--plugin-app'
/** With --plugin-app: run this action of the app (a task on its taskbar button's jump list) instead of opening it. */
export const ACTION_ARG = '--plugin-action'
/** Shortcuts made from a separate profile (LLAMARUN_USER_DATA) open that profile, not the user's own. */
export const PROFILE_ARG = '--llamarun-user-data'
/** The argument Llama Run's uninstaller runs it with to delete every plugin app shortcut it wrote (resources/installer.nsh). */
export const UNINSTALL_SHORTCUTS_ARG = '--uninstall-app-shortcuts'

/** Plugin ids are folder names made of these (see install.ts idFor). */
const PLUGIN_ID = /^[A-Za-z0-9_.-]{1,100}$/
/** The longest action name that still fits a jump-list task. */
const MAX_TASK_ACTION_LENGTH = 100

/** The plugin id in `--plugin-app=<id>`, or null when there is none (or it isn't a plugin id). */
export function pluginAppArg(argv: readonly string[]): string | null {
  for (const arg of argv) {
    if (!arg.startsWith(`${APP_ARG}=`)) continue
    const id = arg.slice(APP_ARG.length + 1).replace(/^"(.*)"$/, '$1')
    if (PLUGIN_ID.test(id) && id !== '.' && id !== '..') return id
  }
  return null
}

/** The action in `--plugin-action=<action>` (a jump-list task), or null. Its name is checked against the plugin's actions later. */
export function pluginActionArg(argv: readonly string[]): string | null {
  const arg = argv.find((a) => a.startsWith(`${ACTION_ARG}=`) || a.startsWith(`"${ACTION_ARG}=`))
  const action = arg?.replace(/^"(.*)"$/, '$1').slice(ACTION_ARG.length + 1)
  return action && isTaskAction(action) ? action : null
}

/** An action that can be a jump-list task: short, one line, no quotes (it must survive a command line; see quote() in plugins/apps.ts). */
export function isTaskAction(action: string): boolean {
  // eslint-disable-next-line no-control-regex
  return action.length > 0 && action.length <= MAX_TASK_ACTION_LENGTH && !/[\u0000-\u001f\u007f"]/.test(action) && action.trim() === action
}

/** The profile folder in `--llamarun-user-data=<path>`, or null. */
export function profileArg(argv: readonly string[]): string | null {
  const arg = argv.find((a) => a.startsWith(`${PROFILE_ARG}=`))
  const path = arg?.slice(PROFILE_ARG.length + 1).replace(/^"(.*)"$/, '$1')
  return path ? path : null
}
