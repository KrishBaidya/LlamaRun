import { lazy } from 'react'

let terminals: typeof import('./terminals') | null = null

/** The Terminal tab. xterm.js (350 KB) loads the first time one opens. */
export const TerminalView = lazy(async () => {
  const [view, sessions] = await Promise.all([import('./TerminalView'), import('./terminals')])
  terminals = sessions
  return { default: view.TerminalView }
})

/** The draft's first message made chat `chatId`: the draft's terminal, if it opened one, is that chat's now. */
export function adoptDraftTerminal(chatId: string): void {
  terminals?.adoptDraftTerminal(chatId)
}
