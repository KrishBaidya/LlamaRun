/**
 * The chat window's terminal: the user's own shell in a pseudo-terminal (src/main/terminal). Only
 * the window that started a terminal hears it and types into it; the model has no way in.
 */

/** Asks for a terminal of the chat's (`chatId`, null for a chat not sent yet) in `folder`. */
export interface TerminalStart {
  chatId: string | null
  /** The chat's project folder; the user's home folder when it has none or it's gone. */
  folder?: string
  cols: number
  rows: number
}

export interface TerminalInfo {
  id: string
  /** What the shell is called, e.g. "PowerShell". */
  shell: string
  /** The folder it started in. */
  cwd: string
  /** Windows' build number, for the window's ConPTY line-wrapping (Windows only). */
  windowsBuild?: number
}

/** What the shell wrote. */
export interface TerminalData {
  id: string
  data: string
}

/** The shell ended: it exited with `code`, or Llama Run ended it because its chat was deleted (`closed`). */
export interface TerminalExit {
  id: string
  code: number
  closed?: boolean
}
