import { useCallback, useRef, useState } from 'react'
import { clampWidth, dragWidth, keyWidth, readWidth, type PaneLimits } from '@shared/paneWidths'
import { cn } from '@/lib/utils'

/** What a pane's handle needs: how wide the pane shows, how far it may go, and what to do. */
export interface PaneResize {
  width: number
  min: number
  /** The widest it can be now (see widest in paneWidths). */
  max: number
  /** While dragging: the width to show, not kept yet. */
  onResize: (width: number) => void
  /** A drag ended or a key moved the handle: the width to keep. */
  onCommit: (width: number) => void
  /** Double-click: back to where it started. */
  onReset: () => void
}

/**
 * A pane's width as the user left it, kept in localStorage across restarts: the width, a way to
 * show another while dragging, one to keep a width, and one to go back to the initial width.
 */
export function usePaneWidth(key: string, limits: PaneLimits): [number, (width: number) => void, (width: number) => void, () => void] {
  const [width, setWidth] = useState(() => {
    try {
      return readWidth(localStorage.getItem(key), limits)
    } catch {
      return limits.initial
    }
  })
  const show = useCallback((w: number) => setWidth(clampWidth(w, limits)), [limits])
  const keep = useCallback(
    (w: number) => {
      const value = clampWidth(w, limits)
      setWidth(value)
      try {
        localStorage.setItem(key, String(value))
      } catch {
        /* not remembered */
      }
    },
    [key, limits]
  )
  const reset = useCallback(() => {
    setWidth(limits.initial)
    try {
      localStorage.removeItem(key)
    } catch {
      /* nothing kept */
    }
  }, [key, limits])
  return [width, show, keep, reset]
}

/**
 * The handle on a pane's edge (`edge`: the side of the pane it's on): drag it to resize the pane,
 * double-click it to put the pane back to its first width, or focus it (Tab) and use the arrow keys
 * (Shift for bigger steps), Home and End. To assistive tech, a vertical window splitter.
 */
export function ResizeHandle({ edge, label, resize, className }: { edge: 'left' | 'right'; label: string; resize: PaneResize; className?: string }) {
  const { width, min, max, onResize, onCommit, onReset } = resize
  const drag = useRef<{ x: number; start: number; last: number; pointer: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  const finish = (el: HTMLElement, keep: boolean): void => {
    const d = drag.current
    if (!d) return
    drag.current = null
    setDragging(false)
    delete document.body.dataset.resizing
    if (el.hasPointerCapture(d.pointer)) el.releasePointerCapture(d.pointer)
    if (!keep) onResize(d.start)
    else if (d.last !== d.start) onCommit(d.last)
  }
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      title={`${label}: drag to resize, double-click to reset`}
      className={cn('group absolute inset-y-0 z-10 flex w-3 cursor-col-resize touch-none justify-center outline-none', className)}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        // No text selection or focus change from the press; the drag follows the pointer anywhere.
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        drag.current = { x: e.clientX, start: width, last: width, pointer: e.pointerId }
        setDragging(true)
        document.body.dataset.resizing = ''
      }}
      onPointerMove={(e) => {
        const d = drag.current
        if (!d) return
        const next = dragWidth(d.start, e.clientX - d.x, min, max, edge)
        if (next === d.last) return
        d.last = next
        onResize(next)
      }}
      onPointerUp={(e) => finish(e.currentTarget, true)}
      onPointerCancel={(e) => finish(e.currentTarget, false)}
      onLostPointerCapture={(e) => finish(e.currentTarget, true)}
      onDoubleClick={onReset}
      onKeyDown={(e) => {
        const next = keyWidth(e.key, width, min, max, edge, e.shiftKey)
        if (next === null) return
        e.preventDefault()
        if (next !== width) onCommit(next)
      }}
    >
      <span
        aria-hidden
        className={cn(
          'my-4 w-[3px] rounded-full transition-colors',
          dragging ? 'bg-primary/70' : 'bg-transparent group-hover:bg-primary/40 group-focus-visible:bg-primary/70'
        )}
      />
    </div>
  )
}
