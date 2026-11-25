import { forwardRef, memo, useImperativeHandle, useMemo, useRef, useState } from 'react'
import { Download, Folder, LoaderCircle, MoreHorizontal, Pencil, Pin, Search, Trash2 } from 'lucide-react'
import type { ChatSummary } from '@shared/types'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { folderName } from '@/components/chat/ProjectPicker'
import { PluginButtons } from '@/components/plugins/surfaces'
import { api } from '@/hooks/use-llamarun'
import { cn, relativeDay } from '@/lib/utils'
import { SHELL } from '@/components/shell/SplitBar'

function ChatRow({ chat, active, onSelect, onDelete }: { chat: ChatSummary; active: boolean; onSelect: () => void; onDelete: () => void }) {
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState(chat.title)

  if (editing) {
    return (
      <input
        autoFocus
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onFocus={(e) => e.currentTarget.select()}
        onBlur={() => {
          setEditing(false)
          if (title.trim() && title !== chat.title) void api.chats.rename(chat.id, title)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
          if (e.key === 'Escape') {
            setTitle(chat.title)
            setEditing(false)
          }
        }}
        className="h-[34px] w-full rounded-[10px] border border-ring/50 bg-(--glass-chip) px-2.5 text-sm outline-none"
      />
    )
  }

  return (
    <div
      className={cn(
        'group/row relative flex h-[34px] items-center rounded-[10px] text-sm transition-colors hover:bg-sidebar-row-hover',
        active && 'bg-sidebar-row-selected font-medium shadow-[inset_0_0_0_1px_var(--glass-edge)] hover:bg-sidebar-row-selected'
      )}
    >
      <button onClick={onSelect} onDoubleClick={() => setEditing(true)} className="flex h-full min-w-0 flex-1 items-center gap-2 px-2.5 text-left">
        <span className="truncate">{chat.title}</span>
        {chat.generating && <LoaderCircle className="ms-auto size-3 shrink-0 animate-spin text-muted-foreground" />}
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            className="me-1 flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 group-hover/row:opacity-100 hover:bg-accent data-[state=open]:opacity-100"
            aria-label="Chat actions"
          >
            <MoreHorizontal className="size-4" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-40">
          <DropdownMenuItem onSelect={() => setEditing(true)}>
            <Pencil /> Rename
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => void api.chats.export(chat.id)}>
            <Download /> Export…
          </DropdownMenuItem>
          <DropdownMenuItem variant="destructive" onSelect={onDelete}>
            <Trash2 /> Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

export interface ChatDrawerHandle {
  focusSearch: () => void
}

/**
 * The chat list: a frosted drawer that floats over the conversation (Chats on the
 * rail, Ctrl B), or docked beside the rail when pinned. Chats in a project folder
 * are grouped under it first, then the rest by day.
 */
export const ChatDrawer = memo(
  forwardRef<
    ChatDrawerHandle,
    {
      chats: ChatSummary[] | null
      activeId: string | null
      docked: boolean
      onSelect: (id: string) => void
      onNew: () => void
      onTogglePin: () => void
      /** The pointer entered or left the drawer (it peeks open from the rail on hover). */
      onHover?: (inside: boolean) => void
    }
  >(function ChatDrawer({ chats, activeId, docked, onSelect, onNew, onTogglePin, onHover }, ref) {
    const [query, setQuery] = useState('')
    const [toDelete, setToDelete] = useState<ChatSummary | null>(null)
    const search = useRef<HTMLInputElement>(null)
    useImperativeHandle(ref, () => ({ focusSearch: () => search.current?.focus() }), [])

    const groups = useMemo(() => {
      const q = query.trim().toLowerCase()
      const filtered = (chats ?? []).filter((c) => !q || c.title.toLowerCase().includes(q) || c.preview.toLowerCase().includes(q))
      const out: { label: string; project?: string; chats: ChatSummary[] }[] = []
      for (const c of filtered) {
        const label = c.project ? folderName(c.project) : relativeDay(c.updatedAt)
        const group = out.find((g) => (c.project ? g.project === c.project : !g.project && g.label === label))
        if (group) group.chats.push(c)
        else out.push({ label, project: c.project, chats: [c] })
      }
      return [...out.filter((g) => g.project), ...out.filter((g) => !g.project)]
    }, [chats, query])

    return (
      <aside
        className={cn(
          'flex shrink-0 flex-col',
          docked ? 'glass-side' : 'glass-raised animate-in fade-in slide-in-from-left-2 absolute top-0 bottom-3 z-30 rounded-2xl shadow-[inset_0_1px_0_var(--glass-hl),0_30px_60px_-20px_var(--glass-drop)] duration-150'
        )}
        style={{ width: SHELL.drawer, ...(docked ? {} : { left: SHELL.pad + SHELL.rail + SHELL.pad }) }}
        aria-label="Chats"
        onMouseEnter={() => onHover?.(true)}
        onMouseLeave={() => onHover?.(false)}
      >
        <div className="flex h-12 shrink-0 items-center justify-between ps-3.5 pe-2.5">
          <b className="font-semibold">Chats</b>
          <button
            type="button"
            title={docked ? 'Unpin: float the list over the chat' : 'Pin: keep the list open beside the chat'}
            aria-label={docked ? 'Unpin chat list' : 'Pin chat list'}
            onClick={onTogglePin}
            className={cn(
              'inline-flex size-8 items-center justify-center rounded-[10px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground',
              docked && 'text-primary'
            )}
          >
            <Pin className={cn('size-4', docked && 'fill-current')} />
          </button>
        </div>
        <div className="relative mx-2 mb-2">
          <Search className="absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <input
            ref={search}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query) {
                e.stopPropagation()
                setQuery('')
              }
            }}
            placeholder="Search chats"
            className="glass-chip h-[34px] w-full rounded-[10px] ps-8 pe-14 text-sm outline-none placeholder:text-muted-foreground focus:ring-2 focus:ring-ring/30"
          />
          <kbd className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 rounded-[5px] border border-border bg-(--glass-chip) px-1.5 font-mono text-[10.5px] text-muted-foreground">
            Ctrl K
          </kbd>
        </div>

        <nav className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
          {groups.map((g) => (
            <div key={g.project ?? g.label} className="mb-1">
              <div className="flex items-center gap-1.5 px-2.5 pt-2.5 pb-1 text-xs font-semibold text-muted-foreground" title={g.project}>
                {g.project && <Folder className="size-[13px]" />}
                <span className="truncate">{g.label}</span>
                {g.project && <span className="ms-auto font-medium">{g.chats.length}</span>}
              </div>
              <div className="flex flex-col gap-px">
                {g.chats.map((c) => (
                  <ChatRow key={c.id} chat={c} active={c.id === activeId} onSelect={() => onSelect(c.id)} onDelete={() => setToDelete(c)} />
                ))}
              </div>
            </div>
          ))}
          {chats && groups.length === 0 && (
            <p className="px-2.5 py-6 text-center text-xs text-muted-foreground">{query ? 'No matching chats' : 'Your chats will appear here.'}</p>
          )}
        </nav>

        <PluginFooter activeId={activeId} />

        <AlertDialog open={!!toDelete} onOpenChange={(o) => !o && setToDelete(null)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete chat?</AlertDialogTitle>
              <AlertDialogDescription>"{toDelete?.title}" will be permanently deleted.</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                onClick={() => {
                  const c = toDelete!
                  setToDelete(null)
                  void api.chats.delete(c.id)
                  if (c.id === activeId) onNew()
                }}
              >
                Delete
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </aside>
    )
  })
)

/** Buttons plugins added to the chat list (SDK 1.6), at its foot. */
function PluginFooter({ activeId }: { activeId: string | null }) {
  return (
    <div className="border-t border-border p-2 empty:hidden [&:not(:has(button))]:hidden">
      <PluginButtons where="sidebar" context={() => ({ chatId: activeId })} />
    </div>
  )
}
