import { describe, expect, it } from 'vitest'
import { CHAT_LIST, MAIN_MIN, SHELL_PAD, SHELL_RAIL, SIDE_PANEL, clampWidth, dragWidth, fitPanes, keyWidth, readWidth, widest, widestFloating } from '../src/shared/paneWidths'

/** What the chat gets in a window this wide, beside the panes as they show (null: closed). */
const chat = (window: number, list: number | null, panel: number | null): number =>
  window - SHELL_PAD - SHELL_RAIL - SHELL_PAD - SHELL_PAD - (list === null ? 0 : list + SHELL_PAD) - (panel === null ? 0 : panel + SHELL_PAD)

describe('the chat list’s and the side panel’s widths', () => {
  it('keeps each within its pane’s limits', () => {
    expect(clampWidth(100, CHAT_LIST)).toBe(CHAT_LIST.min)
    expect(clampWidth(9999, SIDE_PANEL)).toBe(SIDE_PANEL.max)
    expect(clampWidth(300.4, CHAT_LIST)).toBe(300)
  })

  it('reads a kept width back, and starts from the first width when none is kept or it isn’t a number', () => {
    expect(readWidth('350', CHAT_LIST)).toBe(350)
    expect(readWidth('9999', CHAT_LIST)).toBe(CHAT_LIST.max)
    expect(readWidth('12', SIDE_PANEL)).toBe(SIDE_PANEL.min)
    for (const nothing of [null, undefined, '', '  ', 'wide', 'NaN']) expect(readWidth(nothing, CHAT_LIST)).toBe(CHAT_LIST.initial)
  })

  it('shows both as wanted when the window has room', () => {
    expect(fitPanes(1600, 268, 300)).toEqual({ list: 268, panel: 300 })
    expect(fitPanes(1600, null, 700)).toEqual({ list: null, panel: 700 })
  })

  it('in a narrower window, narrows the side panel first, then the chat list, so the chat keeps its minimum', () => {
    expect(fitPanes(1200, 400, 700)).toEqual({ list: 400, panel: 280 })
    expect(chat(1200, 400, 280)).toBe(MAIN_MIN)
    expect(fitPanes(1100, 400, 700)).toEqual({ list: 300, panel: 280 })
    expect(chat(1100, 300, 280)).toBe(MAIN_MIN)
    expect(fitPanes(1100, null, 700)).toEqual({ list: null, panel: 592 })
    expect(chat(1100, null, 592)).toBe(MAIN_MIN)
  })

  it('never shows a pane below its minimum, even when the chat then gets less', () => {
    expect(fitPanes(900, 400, 700)).toEqual({ list: CHAT_LIST.min, panel: SIDE_PANEL.min })
  })

  it('lets a pane be dragged only as wide as leaves the chat its minimum, without squeezing the other', () => {
    expect(widest(SIDE_PANEL, 1600, 268)).toBe(SIDE_PANEL.max)
    expect(widest(SIDE_PANEL, 1300, 268)).toBe(512)
    expect(chat(1300, 268, 512)).toBe(MAIN_MIN)
    // The side panel took the room: the chat list can't grow until it's narrowed.
    expect(widest(CHAT_LIST, 1300, 512)).toBe(268)
    expect(widest(CHAT_LIST, 1000, null)).toBe(CHAT_LIST.max)
    expect(widest(SIDE_PANEL, 900, 300)).toBe(SIDE_PANEL.min)
  })

  it('keeps a chat list floating over the chat inside the window', () => {
    expect(widestFloating(1400)).toBe(CHAT_LIST.max)
    expect(widestFloating(500)).toBe(392)
    expect(widestFloating(250)).toBe(CHAT_LIST.min)
  })

  it('follows the pointer from where the drag started, the right way for the edge the handle is on', () => {
    // The chat list's handle is on its right edge: dragging right widens it.
    expect(dragWidth(268, 40, CHAT_LIST.min, CHAT_LIST.max, 'right')).toBe(308)
    // The side panel's is on its left edge: dragging left widens it.
    expect(dragWidth(300, -100, SIDE_PANEL.min, SIDE_PANEL.max, 'left')).toBe(400)
    expect(dragWidth(300, 50, SIDE_PANEL.min, SIDE_PANEL.max, 'left')).toBe(SIDE_PANEL.min)
    expect(dragWidth(300, -1000, SIDE_PANEL.min, 512, 'left')).toBe(512)
  })

  it('moves with the arrow keys (further with Shift), and Home and End make it its narrowest and widest', () => {
    expect(keyWidth('ArrowRight', 268, 200, 480, 'right')).toBe(284)
    expect(keyWidth('ArrowRight', 268, 200, 480, 'right', true)).toBe(332)
    expect(keyWidth('ArrowLeft', 268, 200, 480, 'right')).toBe(252)
    expect(keyWidth('ArrowLeft', 300, 280, 760, 'left')).toBe(316)
    expect(keyWidth('ArrowRight', 290, 280, 760, 'left')).toBe(280)
    expect(keyWidth('Home', 300, 280, 512, 'left')).toBe(280)
    expect(keyWidth('End', 300, 280, 512, 'left')).toBe(512)
    expect(keyWidth('Enter', 300, 280, 512, 'left')).toBeNull()
  })
})
