import { useEffect, useState, type ReactNode } from 'react'
import { CHAT_LIST, SHELL_PAD, SHELL_RAIL, SIDE_PANEL } from '@shared/paneWidths'
import { cn, currentPlatform } from '@/lib/utils'

/** Window geometry shared by the bar and the panels under it (px). */
export const SHELL = {
  /** Space around and between the glass panels. */
  pad: SHELL_PAD,
  rail: SHELL_RAIL,
  /** The chat list's and the side panel's first widths; the user can drag them wider or narrower. */
  drawer: CHAT_LIST.initial,
  panel: SIDE_PANEL.initial,
  /** Windows draws its three caption buttons (46px each) over the bar's right end. */
  caps: 138
} as const

const platform = currentPlatform()

/** The window's width, kept up to date. */
export function useWindowWidth(): number {
  const [width, setWidth] = useState(() => window.innerWidth)
  useEffect(() => {
    const onResize = (): void => setWidth(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  return width
}

/**
 * The title bar, split by column: its sections line up with the panels below
 * (left over the rail, middle over the main panel, right over the side panel)
 * and Windows' own minimise, maximise and close sit at the far right end.
 * Empty parts of the bar drag the window; double-click maximises.
 */
export function SplitBar({
  leftWidth,
  left,
  middle,
  right,
  rightWidth,
  leftAlign = 'rail'
}: {
  /** Width of the left section: everything up to the main panel's left edge. */
  leftWidth: number
  left?: ReactNode
  /** "rail": centred over the 60px rail (the chat window); "start": from the left panel's edge (Settings). */
  leftAlign?: 'rail' | 'start'
  middle?: ReactNode
  /** Content over the side panel, when it is open. */
  right?: ReactNode
  /** Width of the side panel's column (panel + outer padding); omitted when it is closed. */
  rightWidth?: number
}) {
  const capsSpace = platform === 'win32' ? SHELL.caps : platform === 'darwin' ? 0 : SHELL.pad
  return (
    <header
      className="drag grid h-(--titlebar-height) shrink-0 select-none"
      style={{
        gridTemplateColumns: `${leftWidth}px minmax(0, 1fr) ${rightWidth ? `${rightWidth}px` : `${capsSpace}px`}`,
        // macOS keeps its traffic lights at the top left.
        paddingLeft: platform === 'darwin' ? 72 : 0
      }}
    >
      <div className="flex min-w-0 items-center" style={{ paddingLeft: SHELL.pad, width: leftWidth }}>
        {leftAlign === 'rail' ? (
          <div className="flex items-center justify-center" style={{ width: SHELL.rail }}>
            {left}
          </div>
        ) : (
          left
        )}
      </div>
      <div className="flex min-w-0 items-center gap-0.5 pe-1.5">{middle}</div>
      <div className="flex min-w-0 items-center gap-1" style={{ paddingRight: rightWidth ? capsSpace : 0 }}>
        {right}
      </div>
    </header>
  )
}

/** A quiet icon button for the bar and the rail. */
export function BarButton({
  title,
  onClick,
  active,
  children,
  className,
  ...rest
}: {
  title: string
  onClick?: () => void
  active?: boolean
  children: ReactNode
  className?: string
} & Omit<React.ComponentProps<'button'>, 'title' | 'onClick' | 'children' | 'className'>) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        'no-drag relative inline-flex size-[30px] shrink-0 items-center justify-center rounded-[10px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground [&_svg]:size-4',
        active && 'bg-(--accent-soft) text-primary hover:bg-(--accent-soft) hover:text-primary',
        className
      )}
      {...rest}
    >
      {children}
    </button>
  )
}
