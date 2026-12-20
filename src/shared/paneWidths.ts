/**
 * How wide the chat window's two side columns are: the chat list beside the rail (the side pane,
 * docked) and the side panel on the right. Each can be dragged wider or narrower within its
 * limits; the chat between them always keeps MAIN_MIN. The widths the user picks are kept,
 * and a window too narrow for them shows them narrower (the side panel gives way first) without
 * forgetting them.
 */

export interface PaneLimits {
  min: number
  max: number
  /** Where it starts, and where double-clicking its handle puts it back. */
  initial: number
}

/** Space around and between the window's glass panels, and the rail's width (px). */
export const SHELL_PAD = 12
export const SHELL_RAIL = 60

export const CHAT_LIST: PaneLimits = { min: 200, max: 480, initial: 268 }
export const SIDE_PANEL: PaneLimits = { min: 280, max: 760, initial: 300 }
/** The chat between them keeps at least this much. */
export const MAIN_MIN = 400

/** Where the widths are kept (the renderer's localStorage, per computer). */
export const CHAT_LIST_KEY = 'llamarun.chatListWidth'
export const SIDE_PANEL_KEY = 'llamarun.sidePanelWidth'

/** The window's width outside the panes and the chat: its padding, the rail and the gap after it. */
const CHROME = SHELL_PAD + SHELL_RAIL + SHELL_PAD + SHELL_PAD

export function clampWidth(width: number, limits: PaneLimits): number {
  return Math.round(Math.min(limits.max, Math.max(limits.min, width)))
}

/** A kept width: the number stored, within the limits; the initial width when there's none or it isn't a number. */
export function readWidth(stored: string | null | undefined, limits: PaneLimits): number {
  const value = stored == null || stored.trim() === '' ? NaN : Number(stored)
  return Number.isFinite(value) ? clampWidth(value, limits) : limits.initial
}

/**
 * The widths the open panes show at in a window this wide (null: that pane is closed or not
 * docked). When the chat would get less than MAIN_MIN, the side panel gives way first, then the
 * chat list, neither below its minimum.
 */
export function fitPanes(windowWidth: number, list: number | null, panel: number | null): { list: number | null; panel: number | null } {
  const room = windowWidth - CHROME - MAIN_MIN - (list === null ? 0 : SHELL_PAD) - (panel === null ? 0 : SHELL_PAD)
  let l = list === null ? null : clampWidth(list, CHAT_LIST)
  let p = panel === null ? null : clampWidth(panel, SIDE_PANEL)
  let over = (l ?? 0) + (p ?? 0) - room
  if (over > 0 && p !== null) {
    const give = Math.min(over, p - SIDE_PANEL.min)
    p -= give
    over -= give
  }
  if (over > 0 && l !== null) l -= Math.min(over, l - CHAT_LIST.min)
  return { list: l, panel: p }
}

/**
 * The widest a pane can be dragged in a window this wide, beside the other pane as it shows
 * (null: closed): dragging one never squeezes the other, and the chat keeps MAIN_MIN. Never
 * below the pane's minimum.
 */
export function widest(limits: PaneLimits, windowWidth: number, other: number | null): number {
  const room = windowWidth - CHROME - MAIN_MIN - SHELL_PAD - (other === null ? 0 : other + SHELL_PAD)
  return Math.max(limits.min, Math.min(limits.max, room))
}

/** The widest the chat list can be when it floats over the chat (not docked): it stays inside the window. */
export function widestFloating(windowWidth: number): number {
  return Math.max(CHAT_LIST.min, Math.min(CHAT_LIST.max, windowWidth - CHROME - SHELL_PAD))
}

/** Arrow keys move a pane's handle this far; with Shift, further. */
export const KEY_STEP = 16
export const BIG_KEY_STEP = 64

/**
 * A key pressed on a pane's handle (a vertical separator on the pane's `edge`): the arrow keys
 * move the handle that way, Home and End make the pane its narrowest and widest. Null: not a key
 * the handle uses.
 */
export function keyWidth(key: string, width: number, min: number, max: number, edge: 'left' | 'right', big = false): number | null {
  const step = big ? BIG_KEY_STEP : KEY_STEP
  const clamp = (w: number): number => Math.round(Math.min(max, Math.max(min, w)))
  if (key === 'Home') return min
  if (key === 'End') return max
  if (key === 'ArrowRight') return clamp(edge === 'right' ? width + step : width - step)
  if (key === 'ArrowLeft') return clamp(edge === 'right' ? width - step : width + step)
  return null
}

/** Dragging a pane's handle from `start` (its width then) by `dx` pixels, within min and max. */
export function dragWidth(start: number, dx: number, min: number, max: number, edge: 'left' | 'right'): number {
  return Math.round(Math.min(max, Math.max(min, edge === 'right' ? start + dx : start - dx)))
}
