import '@xterm/xterm/css/xterm.css'
import { useEffect, useRef, useSyncExternalStore } from 'react'
import { Eraser, RotateCcw, SquareTerminal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DRAFT, terminalFor } from './terminals'

/**
 * The side panel's Terminal tab: the chat's own shell (PowerShell on Windows), started in its
 * project folder the first time the tab opens. It's the user's: the model can't type into it or read
 * it; the commands the model runs show in its run_command steps in the chat.
 */
export function TerminalView({ chatId, folder }: { chatId: string | null; folder?: string }) {
  const session = terminalFor(chatId ?? DRAFT)
  const status = useSyncExternalStore(session.subscribe, session.snapshot)
  const host = useRef<HTMLDivElement>(null)

  // The shell starts (and restarts) in the chat's project folder as it is then.
  useEffect(() => {
    session.folder = folder
  }, [session, folder])

  useEffect(() => {
    const el = host.current
    if (!el) return
    session.attach(el)
    return () => session.detach()
  }, [session])

  const info = status.kind === 'running' || status.kind === 'exited' ? status.info : null
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-w-0 items-center gap-1.5 border-b border-border py-1 ps-3.5 pe-1.5 text-[12px]">
        <SquareTerminal className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="shrink-0 font-medium text-foreground">{info?.shell ?? 'Terminal'}</span>
        {info && (
          <span className="min-w-0 truncate text-muted-foreground" title={info.cwd}>
            {info.cwd}
          </span>
        )}
        {status.kind === 'starting' && <span className="text-muted-foreground">Starting…</span>}
        <div className="ms-auto flex shrink-0 items-center">
          <Button variant="ghost" size="icon-sm" title="Clear" aria-label="Clear the terminal" onClick={() => (session.clear(), session.focus())}>
            <Eraser className="size-3.5" />
          </Button>
          <Button variant="ghost" size="icon-sm" title="New shell" aria-label="Restart the shell" onClick={() => (session.restart(), session.focus())}>
            <RotateCcw className="size-3.5" />
          </Button>
        </div>
      </div>
      {status.kind === 'exited' && (
        <Notice>
          The shell exited with code {status.code}.
          <Button variant="link" size="sm" className="h-auto px-0" onClick={() => (session.restart(), session.focus())}>
            Start a new one
          </Button>
        </Notice>
      )}
      {status.kind === 'failed' && (
        <Notice error>
          The terminal couldn’t start: {status.error}
          <Button variant="link" size="sm" className="h-auto px-0" onClick={() => session.restart()}>
            Try again
          </Button>
        </Notice>
      )}
      <div ref={host} className="min-h-0 flex-1 overflow-hidden ps-3 pe-1 pt-2 pb-1" onClick={() => session.focus()} />
    </div>
  )
}

function Notice({ children, error }: { children: React.ReactNode; error?: boolean }) {
  return (
    <div className={`flex flex-wrap items-center gap-x-1.5 border-b border-border px-3.5 py-1.5 text-[12px] ${error ? 'text-destructive' : 'text-muted-foreground'}`}>
      {children}
    </div>
  )
}
