import { forwardRef, useImperativeHandle, useRef, useState, type ReactNode } from 'react'
import { ArrowUp, ListTodo } from 'lucide-react'
import type { ChatAttachment } from '@shared/types'
import { cn } from '@/lib/utils'
import { PluginButtons } from '@/components/plugins/surfaces'
import { AttachmentStrip, PlusMenu, useAttachments } from './attachments'
import { SlashMenu, useSlashMenu } from './slash'

export interface ComposerHandle {
  focus: () => void
  /** Puts text in the box (a starter, a suggestion) and focuses it. */
  insert: (text: string) => void
}

interface Props {
  /** Plan mode is on: the box gets a plum ring, a reminder line and a chip that turns it off. Shift+Tab switches it. */
  planMode?: boolean
  onPlanModeChange?: (on: boolean) => void
  busy: boolean
  onSend: (text: string, attachments: ChatAttachment[]) => Promise<unknown> | void
  onStop: () => void
  placeholder?: string
  /** Right side of the row, before the send button: the model pill. */
  toolbar?: ReactNode
  /** Right side, after the toolbar: context usage, plugin status. */
  status?: ReactNode
  onEscape?: () => void
  autoFocus?: boolean
  className?: string
  /** Larger text for the empty state. */
  size?: 'default' | 'hero'
  /** While busy: Enter queues the text (sent when the reply ends) instead of being ignored. */
  onQueue?: (text: string) => void
  /** Shown above the prompt (the queued messages). */
  above?: ReactNode
  /** A decision the box asks for before the prompt (the plan to approve), above everything else. */
  sheet?: ReactNode
  /** Show what plugins added to the chat box: buttons and + menu sources (SDK 1.6). */
  plugins?: boolean
  /** The chat it writes in, for plugins' buttons; null before the chat exists. */
  chatId?: string | null
  /** The folder the chat works in, for the + menu. */
  project?: string
  recentProjects?: string[]
  onProjectChange?: (folder: string | undefined) => void
}

/**
 * The chat box: one frosted card with the prompt, then a row of
 * [+] [Plan mode] … [model · thinking] [context] [send]. Plan mode is entered with
 * /plan or Shift+Tab; there is no plan button.
 */
export const Composer = forwardRef<ComposerHandle, Props>(function Composer(
  {
    busy,
    onSend,
    onStop,
    placeholder = 'Ask anything…',
    toolbar,
    status,
    onEscape,
    autoFocus,
    className,
    size = 'default',
    onQueue,
    above,
    sheet,
    plugins,
    chatId,
    planMode,
    onPlanModeChange,
    project,
    recentProjects,
    onProjectChange
  },
  ref
) {
  const [text, setText] = useState('')
  const input = useRef<HTMLTextAreaElement>(null)
  const files = useAttachments()
  useImperativeHandle(
    ref,
    () => ({
      focus: () => input.current?.focus(),
      insert: (t: string) => {
        setText(t)
        requestAnimationFrame(() => {
          const el = input.current
          if (!el) return
          el.focus()
          el.setSelectionRange(t.length, t.length)
        })
      }
    }),
    []
  )

  const send = (value: string, attachments: ChatAttachment[]): void => {
    setText('')
    files.clear()
    void onSend(value, attachments)
  }
  const slash = useSlashMenu(text, setText, (command) => send(command, []))
  const canSend = (!!text.trim() || files.items.length > 0) && !files.pending

  const submit = (): void => {
    if (!canSend) return
    if (busy) {
      // Files can't go into a running reply; they wait in the box.
      if (!onQueue || files.items.length || !text.trim()) return
      onQueue(text.trim())
      setText('')
      return
    }
    send(text.trim(), files.items)
  }

  const hero = size === 'hero'
  return (
    <div
      {...files.dropProps}
      className={cn(
        'glass-raised relative mx-auto w-full max-w-[680px] rounded-[20px] transition-[box-shadow,border-color]',
        planMode && 'plan-ring',
        files.dragging && 'border-primary/60',
        className
      )}
    >
      <SlashMenu menu={slash} className={cn('absolute inset-x-2 z-10', hero ? 'top-full mt-2' : 'bottom-full mb-2')} />
      {sheet}
      {above}
      <AttachmentStrip state={files} className="px-3 pt-3" />
      <textarea
        ref={input}
        value={text}
        autoFocus={autoFocus}
        rows={1}
        spellCheck
        placeholder={files.dragging ? 'Drop to attach' : busy && onQueue ? 'Add a follow-up: it is sent when the reply finishes' : placeholder}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (slash.onKeyDown(e)) return
          if (e.key === 'Tab' && e.shiftKey && onPlanModeChange) {
            // Shift+Tab switches plan mode, as in Claude Code.
            e.preventDefault()
            onPlanModeChange(!planMode)
            return
          }
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            submit()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            if (busy) onStop()
            else onEscape?.()
          }
        }}
        className={cn(
          'block max-h-60 w-full resize-none bg-transparent px-4 pb-1 outline-none [field-sizing:content] placeholder:text-muted-foreground',
          hero ? 'min-h-16 pt-4 text-[17px]' : 'min-h-[46px] pt-3.5 text-sm'
        )}
      />
      {planMode && (
        <p className="mx-4 text-xs text-muted-foreground">
          Nothing changes until you run it. Type <code className="rounded-md bg-(--accent-soft) px-1.5 py-px font-mono text-[0.92em] font-medium text-primary">/plan</code> to leave.
        </p>
      )}
      <div className="flex items-center gap-1.5 px-2 pt-1.5 pb-2">
        <PlusMenu
          onFiles={files.add}
          chatId={chatId}
          project={project}
          recentProjects={recentProjects}
          onProjectChange={onProjectChange}
          side={hero ? 'bottom' : 'top'}
        />
        {planMode && onPlanModeChange && (
          <button
            type="button"
            onClick={() => onPlanModeChange(false)}
            title="Plan mode: Llama Run reads and plans, and changes nothing until you approve the plan. Click (or Shift+Tab) to leave."
            className="inline-flex h-7 items-center gap-1.5 rounded-[10px] bg-(--accent-soft) px-2.5 text-[13px] font-semibold text-primary transition-opacity hover:opacity-80"
          >
            <ListTodo className="size-3.5" />
            Plan mode
          </button>
        )}
        {plugins && (
          <PluginButtons
            where="composer"
            context={() => ({ chatId: chatId ?? null, draft: text })}
            onInsert={(t) => {
              setText((prev) => (prev ? `${prev}${/\s$/.test(prev) ? '' : ' '}${t}` : t))
              input.current?.focus()
            }}
          />
        )}
        <span className="min-w-0 flex-1" />
        {toolbar}
        {status}
        {busy && onQueue && text.trim() && !files.items.length && (
          <button
            type="button"
            title="Queue (Enter): sent when the reply finishes"
            onClick={submit}
            className="grid size-8 shrink-0 place-items-center rounded-[12px] border border-(--glass-edge) text-foreground hover:bg-accent"
          >
            <ArrowUp className="size-4" strokeWidth={2.2} />
          </button>
        )}
        {busy ? (
          <button type="button" title="Stop (Esc)" aria-label="Stop" onClick={onStop} className="grid size-8 shrink-0 place-items-center rounded-[12px] bg-primary text-primary-foreground transition-opacity hover:opacity-90">
            <span className="size-2.5 rounded-[2px] bg-current" />
          </button>
        ) : (
          <button
            type="button"
            title="Send (Enter)"
            aria-label="Send"
            disabled={!canSend}
            onClick={submit}
            className="grid size-8 shrink-0 place-items-center rounded-[12px] bg-primary text-primary-foreground transition-opacity hover:opacity-90 disabled:bg-border disabled:text-muted-foreground"
          >
            <ArrowUp className="size-4" strokeWidth={2.2} />
          </button>
        )}
      </div>
    </div>
  )
})
