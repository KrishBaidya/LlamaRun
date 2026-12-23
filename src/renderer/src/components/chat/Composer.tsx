import { forwardRef, useImperativeHandle, useRef, useState, type ReactNode } from 'react'
import { ArrowUp, X } from 'lucide-react'
import type { ChatAttachment, SlashCommand } from '@shared/types'
import { cn } from '@/lib/utils'
import { PluginButtons } from '@/components/plugins/surfaces'
import { AttachmentStrip, PlusMenu, useAttachments } from './attachments'
import { SlashMenu, useSlashMenu } from './slash'
import { ModePicker, nextMode, type ChatMode } from './ModePicker'

export interface ComposerHandle {
  focus: () => void
  /** Puts text in the box (a starter, a suggestion) and focuses it. */
  insert: (text: string) => void
}

interface Props {
  /** Manual, Accept edits or Plan, picked from the mode chip; Shift+Tab goes to the next one. In Plan mode the box gets a plum ring. */
  mode?: ChatMode
  onModeChange?: (mode: ChatMode) => void
  busy: boolean
  /** Resolving to null, or failing, means it wasn't sent: the box gets its text and files back. */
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
  /** The reply waits for an answer (a plan to approve): Enter sends the text as that answer, though the reply is busy. */
  answering?: boolean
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
 * [+] [mode] … [model · thinking] [context] [send]. The mode is Manual, Accept edits
 * or Plan: from the chip, with Shift+Tab, or /plan.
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
    answering,
    above,
    sheet,
    plugins,
    chatId,
    mode,
    onModeChange,
    project,
    recentProjects,
    onProjectChange
  },
  ref
) {
  const [text, setText] = useState('')
  /** A /command picked from the menu, shown as a chip before the text; sent with it on Enter. */
  const [command, setCommand] = useState<SlashCommand | null>(null)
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
    const putBack = (): void => {
      setText((now) => now || text)
      setCommand((now) => now ?? command)
      files.putBack(attachments)
    }
    setText('')
    setCommand(null)
    if (attachments.length) files.clear()
    onSend(value, attachments)?.then((sent) => sent === null && putBack(), putBack)
  }
  const slash = useSlashMenu(text, setText, (c) => {
    setCommand(c)
    input.current?.focus()
  })
  const canSend = (!!text.trim() || !!command || files.items.length > 0) && !files.pending
  /** What goes out: the chip's command, then the text. */
  const full = (): string => (command ? `/${command.name}${text.trim() ? ` ${text.trim()}` : ''}` : text.trim())

  const submit = (): void => {
    if (!canSend) return
    // An answer is text only: attached files wait in the box for the next message.
    if (answering) return void (full() && send(full(), []))
    if (busy) {
      // Files can't go into a running reply; they wait in the box.
      if (!onQueue || files.items.length || !full()) return
      onQueue(full())
      setText('')
      setCommand(null)
      return
    }
    send(full(), files.items)
  }

  const hero = size === 'hero'
  return (
    <div
      {...files.dropProps}
      className={cn(
        // A size container: the bottom row's labels shrink to icons when the box is narrow.
        '@container/composer glass-raised relative mx-auto w-full max-w-[680px] rounded-[20px] transition-[box-shadow,border-color]',
        mode === 'plan' && 'plan-ring',
        files.dragging && 'border-primary/60',
        className
      )}
    >
      <SlashMenu menu={slash} className={cn('absolute inset-x-2 z-10', hero ? 'top-full mt-2' : 'bottom-full mb-2')} />
      {sheet}
      {above}
      <AttachmentStrip state={files} className="px-3 pt-3" />
      <div className="flex items-start">
      {command && (
        <span
          className={cn('group/chip ms-3.5 inline-flex shrink-0 items-center gap-1 rounded-md bg-(--accent-soft) py-0.5 ps-1.5 pe-1 font-mono text-[13px] font-medium text-primary', hero ? 'mt-[19px]' : 'mt-[13px]')}
          title={command.description}
        >
          /{command.name}
          <button type="button" aria-label={`Remove /${command.name}`} className="grid size-4 place-items-center rounded opacity-60 hover:opacity-100" onClick={() => (setCommand(null), input.current?.focus())}>
            <X className="size-3" />
          </button>
        </span>
      )}
      <textarea
        ref={input}
        value={text}
        autoFocus={autoFocus}
        rows={1}
        spellCheck
        placeholder={
          files.dragging
            ? 'Drop to attach'
            : command
              ? command.args
                ? `${command.args.replace(/^\[|\]$/g, '')}, or Enter to run it`
                : 'Enter to run it'
              : busy && onQueue && !answering
                ? 'Add a follow-up: it is sent when the reply finishes'
                : placeholder
        }
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (slash.onKeyDown(e)) return
          // Backspace at the start takes the chip off.
          if (command && e.key === 'Backspace' && e.currentTarget.selectionStart === 0 && e.currentTarget.selectionEnd === 0) {
            e.preventDefault()
            setCommand(null)
            return
          }
          if (e.key === 'Tab' && e.shiftKey && onModeChange) {
            // Shift+Tab goes to the next mode, as in Claude Code.
            e.preventDefault()
            onModeChange(nextMode(mode ?? 'manual'))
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
          'block max-h-60 min-w-0 flex-1 resize-none bg-transparent pb-1 outline-none [field-sizing:content] placeholder:text-muted-foreground',
          command ? 'ps-2 pe-4' : 'px-4',
          hero ? 'min-h-16 pt-4 text-[17px]' : 'min-h-[46px] pt-3.5 text-sm'
        )}
      />
      </div>
      <div className="flex items-center gap-1.5 px-2 pt-1.5 pb-2">
        <PlusMenu
          onFiles={files.add}
          chatId={chatId}
          project={project}
          recentProjects={recentProjects}
          onProjectChange={onProjectChange}
          side={hero ? 'bottom' : 'top'}
        />
        {onModeChange && <ModePicker value={mode ?? 'manual'} onChange={onModeChange} />}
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
            title={answering ? 'Send (Enter)' : 'Queue (Enter): sent when the reply finishes'}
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
