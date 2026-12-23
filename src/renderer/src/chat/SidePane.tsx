import { Fragment, forwardRef, memo, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  AlarmClock,
  Blocks,
  ChevronRight,
  Download,
  Folder,
  FolderOpen,
  GitFork,
  LoaderCircle,
  MoreHorizontal,
  Pause,
  Pencil,
  Pin,
  Play,
  Plus,
  Search,
  Trash2
} from 'lucide-react'
import type { ChatSearchHit, ChatSummary, PluginInfo, Routine } from '@shared/types'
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
import { Switch } from '@/components/ui/switch'
import { ResizeHandle, type PaneResize } from '@/components/shell/ResizeHandle'
import { SHELL } from '@/components/shell/SplitBar'
import { api, useDebounced, useIpcEvent } from '@/hooks/use-llamarun'
import { usePluginSurfaces } from '@/hooks/use-plugin-surfaces'
import { Icon as PluginIcon } from '@/plugin-kit/icons'
import { cn, relativeDay, relativeTime, folderName } from '@/lib/utils'

/** What the side pane shows; each rail item opens its own, like VS Code's activity bar. */
export type PaneView = 'chats' | 'search' | 'projects' | 'routines' | 'plugins'

export const PANE_TITLES: Record<PaneView, string> = {
  chats: 'Chats',
  search: 'Search',
  projects: 'Projects',
  routines: 'Routines',
  plugins: 'Plugins'
}

export interface SidePaneHandle {
  /** Focuses the view's search box (the chat filter, or Search). */
  focusSearch: () => void
}

const ROW = 'group/row relative flex h-[34px] w-full items-center rounded-[10px] text-sm transition-colors hover:bg-sidebar-row-hover'
const ROW_ON = 'bg-sidebar-row-selected font-medium shadow-[inset_0_0_0_1px_var(--glass-edge)] hover:bg-sidebar-row-selected'
const GROUP = 'flex items-center gap-1.5 px-2.5 pt-2.5 pb-1 text-xs font-semibold text-muted-foreground'

function SearchBox({ value, onChange, placeholder, inputRef, hint }: { value: string; onChange: (v: string) => void; placeholder: string; inputRef: React.RefObject<HTMLInputElement | null>; hint?: string }) {
  return (
    <div className="relative mx-2 mb-2">
      <Search className="absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
      <input
        ref={inputRef}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && value) {
            e.stopPropagation()
            onChange('')
          }
        }}
        placeholder={placeholder}
        className={cn('glass-chip h-[34px] w-full rounded-[10px] ps-8 text-sm outline-none placeholder:text-muted-foreground focus:ring-2 focus:ring-ring/30', hint ? 'pe-14' : 'pe-2')}
      />
      {hint && (
        <kbd className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 rounded-[5px] border border-border bg-(--glass-chip) px-1.5 font-mono text-[10.5px] text-muted-foreground">{hint}</kbd>
      )}
    </div>
  )
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="px-3 py-6 text-center text-xs leading-relaxed text-muted-foreground">{children}</p>
}

/** A footer action at the bottom of a view. */
function FootButton({ icon, children, onClick }: { icon: ReactNode; children: ReactNode; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className={cn(ROW, 'gap-2.5 px-2.5 text-muted-foreground hover:text-foreground [&_svg]:size-4')}>
      {icon}
      {children}
    </button>
  )
}

// ------------------------------------------------------------------ chats

interface ChatRowProps {
  chat: ChatSummary
  active: boolean
  /** How deep under the chat that started it a sub-session is. */
  depth: number
  onSelect: (id: string) => void
  onDelete: (chat: ChatSummary) => void
}

/** The list arrives whole, as new objects, on every change to any chat: a row is drawn again only when what it shows changed. */
const sameRow = (a: ChatRowProps, b: ChatRowProps): boolean =>
  a.chat.id === b.chat.id && a.chat.title === b.chat.title && a.chat.generating === b.chat.generating && a.active === b.active && a.depth === b.depth && a.onSelect === b.onSelect && a.onDelete === b.onDelete

const ChatRow = memo(function ChatRow({ chat, active, depth, onSelect, onDelete }: ChatRowProps) {
  const nested = depth > 0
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
    <div className={cn(ROW, active && ROW_ON)} style={nested ? { marginInlineStart: Math.min(depth, 4) * 16 } : undefined}>
      <button onClick={() => onSelect(chat.id)} onDoubleClick={() => setEditing(true)} className="flex h-full min-w-0 flex-1 items-center gap-2 px-2.5 text-left" title={nested ? 'Sub-session' : undefined}>
        {nested && <GitFork className="size-3 shrink-0 text-muted-foreground" />}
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
          <DropdownMenuItem variant="destructive" onSelect={() => onDelete(chat)}>
            <Trash2 /> Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}, sameRow)

/** Every chat: in a project folder grouped under it first, then the rest by day. */
function ChatsView({ chats, activeId, onSelect, onNew, inputRef }: { chats: ChatSummary[] | null; activeId: string | null; onSelect: (id: string) => void; onNew: () => void; inputRef: React.RefObject<HTMLInputElement | null> }) {
  const [query, setQuery] = useState('')
  const [toDelete, setToDelete] = useState<ChatSummary | null>(null)
  const { groups, sessions } = useMemo(() => {
    const q = query.trim().toLowerCase()
    const filtered = (chats ?? []).filter((c) => !q || c.title.toLowerCase().includes(q) || c.preview.toLowerCase().includes(q))
    // Sub-sessions go under the chat that started them, when it's listed too.
    const listed = new Set(filtered.map((c) => c.id))
    const sessions = new Map<string, ChatSummary[]>()
    for (const c of filtered) if (c.parent && listed.has(c.parent)) sessions.set(c.parent, [...(sessions.get(c.parent) ?? []), c])
    const out: { label: string; project?: string; chats: ChatSummary[] }[] = []
    for (const c of filtered) {
      if (c.parent && listed.has(c.parent)) continue
      const label = c.project ? folderName(c.project) : relativeDay(c.updatedAt)
      const group = out.find((g) => (c.project ? g.project === c.project : !g.project && g.label === label))
      if (group) group.chats.push(c)
      else out.push({ label, project: c.project, chats: [c] })
    }
    return { groups: [...out.filter((g) => g.project), ...out.filter((g) => !g.project)], sessions }
  }, [chats, query])
  return (
    <>
      <SearchBox value={query} onChange={setQuery} placeholder="Filter chats" inputRef={inputRef} hint="Ctrl K" />
      <nav className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {groups.map((g) => (
          <div key={g.project ?? g.label} className="mb-1">
            <div className={GROUP} title={g.project}>
              {g.project && <Folder className="size-[13px]" />}
              <span className="truncate">{g.label}</span>
              {g.project && <span className="ms-auto font-medium">{g.chats.length}</span>}
            </div>
            <div className="flex flex-col gap-px">
              {g.chats.map((c) => {
                // A chat, then its sub-sessions under it, theirs under them.
                const rows = (chat: ChatSummary, depth: number, seen: Set<string>): ReactNode => (
                  <Fragment key={chat.id}>
                    <ChatRow chat={chat} depth={depth} active={chat.id === activeId} onSelect={onSelect} onDelete={setToDelete} />
                    {sessions.get(chat.id)?.filter((s) => !seen.has(s.id)).map((s) => rows(s, depth + 1, new Set([...seen, s.id])))}
                  </Fragment>
                )
                return rows(c, 0, new Set([c.id]))
              })}
            </div>
          </div>
        ))}
        {chats && groups.length === 0 && <Empty>{query ? 'No matching chats. Search looks inside messages too.' : 'Your chats will appear here.'}</Empty>}
      </nav>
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
    </>
  )
}

// ----------------------------------------------------------------- search

/** The matching words in a snippet, highlighted. */
function Highlight({ text, query }: { text: string; query: string }) {
  const terms = [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 1))]
  if (!terms.length) return <>{text}</>
  const re = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi')
  return (
    <>
      {text.split(re).map((piece, i) =>
        i % 2 ? (
          <mark key={i} className="rounded-sm bg-(--accent-soft) px-px text-foreground">
            {piece}
          </mark>
        ) : (
          piece
        )
      )}
    </>
  )
}

/** Search inside every chat's messages, not just titles. */
function SearchView({ onSelect, inputRef }: { onSelect: (id: string) => void; inputRef: React.RefObject<HTMLInputElement | null> }) {
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<ChatSearchHit[] | null>(null)
  const debounced = useDebounced(query, 150)
  useEffect(() => {
    if (!debounced.trim()) return setHits(null)
    let live = true
    void api.chats.search(debounced).then((h) => live && setHits(h))
    return () => {
      live = false
    }
  }, [debounced])
  useEffect(() => {
    requestAnimationFrame(() => inputRef.current?.focus())
  }, [inputRef])
  return (
    <>
      <SearchBox value={query} onChange={setQuery} placeholder="Search all messages" inputRef={inputRef} />
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {!query.trim() && <Empty>Search all your chats.</Empty>}
        {query.trim() && hits?.length === 0 && <Empty>Nothing matches “{query.trim()}”.</Empty>}
        {hits?.map((h) => (
          <button key={h.chatId} type="button" onClick={() => onSelect(h.chatId)} className="flex w-full flex-col gap-0.5 rounded-[10px] px-2.5 py-2 text-left transition-colors hover:bg-sidebar-row-hover">
            <span className="flex items-baseline gap-2">
              <b className="min-w-0 flex-1 truncate text-sm font-medium">{h.title}</b>
              <small className="shrink-0 text-[11.5px] text-muted-foreground">{relativeTime(h.updatedAt)}</small>
            </span>
            <span className="line-clamp-2 text-xs leading-snug text-muted-foreground">
              <Highlight text={h.snippet} query={debounced} />
            </span>
          </button>
        ))}
      </div>
    </>
  )
}

// --------------------------------------------------------------- projects

/** Folders chats work in, each with its chats, and a way to start one there. */
function ProjectsView({ chats, activeId, onSelect, onNewInProject }: { chats: ChatSummary[] | null; activeId: string | null; onSelect: (id: string) => void; onNewInProject: (folder: string) => void }) {
  const projects = useMemo(() => {
    const out = new Map<string, ChatSummary[]>()
    for (const c of chats ?? []) if (c.project) out.set(c.project, [...(out.get(c.project) ?? []), c])
    return [...out.entries()]
  }, [chats])
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const choose = (): void => void api.chats.pickFolder().then((f) => f && onNewInProject(f))
  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {projects.length === 0 && <Empty>Chats with a folder show up here.</Empty>}
        {projects.map(([folder, list]) => {
          const expanded = open[folder] ?? list.some((c) => c.id === activeId)
          return (
            <div key={folder} className="mb-0.5">
              <div className={cn(ROW, 'pe-1')} title={folder}>
                <button type="button" onClick={() => setOpen((o) => ({ ...o, [folder]: !expanded }))} className="flex h-full min-w-0 flex-1 items-center gap-2 px-2 text-left">
                  <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', expanded && 'rotate-90')} />
                  <Folder className="size-4 shrink-0 text-muted-foreground" />
                  <span className="truncate font-medium">{folderName(folder)}</span>
                  <span className="ms-auto text-xs text-muted-foreground">{list.length}</span>
                </button>
                <button
                  type="button"
                  title={`New chat in ${folderName(folder)}`}
                  aria-label={`New chat in ${folderName(folder)}`}
                  onClick={() => onNewInProject(folder)}
                  className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground opacity-0 group-hover/row:opacity-100 hover:bg-accent hover:text-foreground"
                >
                  <Plus className="size-4" />
                </button>
              </div>
              {expanded && (
                <div className="ms-5 flex flex-col gap-px border-s border-border ps-1.5">
                  {list.map((c) => (
                    <button key={c.id} type="button" onClick={() => onSelect(c.id)} className={cn(ROW, 'px-2.5 text-left', c.id === activeId && ROW_ON)}>
                      <span className="truncate">{c.title}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )
        })}
      </div>
      <div className="border-t border-border p-2">
        <FootButton icon={<FolderOpen />} onClick={choose}>
          Start a chat in a folder…
        </FootButton>
      </div>
    </>
  )
}

// --------------------------------------------------------------- routines

function when(r: Routine): string {
  if (r.paused) return 'Paused'
  if (!r.next) return r.lastRun ? `Ran ${relativeTime(r.lastRun)} ago` : 'Done'
  const mins = Math.round((r.next - Date.now()) / 60_000)
  if (mins < 1) return 'Runs now'
  if (mins < 60) return `In ${mins} min`
  if (mins < 24 * 60) return `In ${Math.round(mins / 60)} h`
  return new Date(r.next).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })
}

/** Prompts that run on a schedule, each in its own chat. */
function RoutinesView({ onSelect }: { onSelect: (id: string) => void }) {
  const [routines, setRoutines] = useState<Routine[] | null>(null)
  useEffect(() => void api.routines.list().then(setRoutines), [])
  useIpcEvent('routines:changed', setRoutines)
  const act = (id: string, action: 'pause' | 'resume' | 'run'): void => void api.routines.act(id, action).then(setRoutines)
  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {routines?.length === 0 && <Empty>Prompts on a schedule. Ask in a chat to add one.</Empty>}
        {routines?.map((r) => (
          <div key={r.id} className="group/row flex items-start gap-2 rounded-[10px] px-2.5 py-2 transition-colors hover:bg-sidebar-row-hover">
            <AlarmClock className={cn('mt-0.5 size-4 shrink-0', r.paused ? 'text-muted-foreground' : 'text-primary')} />
            <button type="button" disabled={!r.chatId} onClick={() => r.chatId && onSelect(r.chatId)} className="min-w-0 flex-1 text-left disabled:cursor-default">
              <span className="line-clamp-2 text-sm leading-snug">{r.prompt}</span>
              <small className="text-xs text-muted-foreground">
                {r.when} · {when(r)}
                {r.lastStatus === 'error' && <span className="text-destructive"> · last run failed</span>}
              </small>
            </button>
            <span className="flex shrink-0 gap-0.5 opacity-0 group-hover/row:opacity-100">
              <button type="button" title="Run now" aria-label="Run now" onClick={() => act(r.id, 'run')} className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground">
                <Play className="size-3.5" />
              </button>
              <button
                type="button"
                title={r.paused ? 'Resume' : 'Pause'}
                aria-label={r.paused ? 'Resume' : 'Pause'}
                onClick={() => act(r.id, r.paused ? 'resume' : 'pause')}
                className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                {r.paused ? <Play className="size-3.5 fill-current" /> : <Pause className="size-3.5" />}
              </button>
            </span>
          </div>
        ))}
      </div>
      <div className="border-t border-border p-2">
        <FootButton icon={<AlarmClock />} onClick={() => void api.app.openSettings('/routines')}>
          Manage routines
        </FootButton>
      </div>
    </>
  )
}

// ---------------------------------------------------------------- plugins

const STATE_NOTE: Partial<Record<PluginInfo['state'], string>> = { error: 'Error', crashed: 'Crashed', 'needs-consent': 'Needs approval', starting: 'Starting' }

/** Installed plugins at a glance: on or off, what needs attention, and the pages they add. */
function PluginsView() {
  const [plugins, setPlugins] = useState<PluginInfo[] | null>(null)
  const { settingsPages } = usePluginSurfaces()
  useEffect(() => void api.plugins.list().then(setPlugins), [])
  useIpcEvent('plugins:changed', setPlugins)
  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {plugins?.length === 0 && <Empty>Plugins add tools and panels.</Empty>}
        {plugins?.map((p) => (
          <div key={p.id} className="flex items-center gap-2.5 rounded-[10px] px-2.5 py-1.5 transition-colors hover:bg-sidebar-row-hover">
            {p.icon ? <img src={p.icon} alt="" className="size-7 shrink-0 rounded-lg" /> : <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-(--accent-soft) text-primary"><Blocks className="size-4" /></span>}
            <button type="button" onClick={() => void api.app.openSettings(`/plugins/${encodeURIComponent(p.id)}`)} className="min-w-0 flex-1 text-left">
              <span className="block truncate text-sm font-medium">{p.name}</span>
              <small className={cn('block truncate text-xs', STATE_NOTE[p.state] && p.state !== 'starting' ? 'text-destructive' : 'text-muted-foreground')}>
                {STATE_NOTE[p.state] ?? (p.enabled ? `v${p.version}` : 'Off')}
              </small>
            </button>
            <Switch checked={p.enabled} onCheckedChange={(v) => void api.plugins.setEnabled(p.id, v).then(setPlugins)} aria-label={`${p.name} on or off`} />
          </div>
        ))}
        {settingsPages.length > 0 && (
          <>
            <div className={GROUP}>Pages from plugins</div>
            {settingsPages.map((s) => (
              <button
                key={`${s.plugin}:${s.id}`}
                type="button"
                onClick={() => void api.app.openSettings(`/plugin-page/${encodeURIComponent(s.plugin)}/${encodeURIComponent(s.id)}`)}
                className={cn(ROW, 'gap-2.5 px-2.5 text-left [&_svg]:size-4 [&_svg]:text-muted-foreground')}
                title={s.pluginName}
              >
                {s.icon ? <PluginIcon name={s.icon} /> : <Blocks />}
                <span className="truncate">{s.title}</span>
              </button>
            ))}
          </>
        )}
      </div>
      <div className="border-t border-border p-2">
        <FootButton icon={<Blocks />} onClick={() => void api.app.openSettings('/plugins')}>
          Browse and manage plugins
        </FootButton>
      </div>
    </>
  )
}

// ------------------------------------------------------------------- pane

/**
 * The side pane next to the rail: a frosted panel that floats over the chat, or
 * docks beside the rail when pinned. It shows whichever view the rail opened.
 */
export const SidePane = memo(
  forwardRef<
    SidePaneHandle,
    {
      view: PaneView
      chats: ChatSummary[] | null
      activeId: string | null
      docked: boolean
      onSelect: (id: string) => void
      onNew: () => void
      onNewInProject: (folder: string) => void
      onTogglePin: () => void
      /** The pointer entered or left the pane (it peeks open from the rail on hover). */
      onHover?: (inside: boolean) => void
      /** Its width, and the handle on its right edge that changes it. */
      resize: PaneResize
    }
  >(function SidePane({ view, chats, activeId, docked, onSelect, onNew, onNewInProject, onTogglePin, onHover, resize }, ref) {
    const input = useRef<HTMLInputElement>(null)
    useImperativeHandle(ref, () => ({ focusSearch: () => input.current?.focus() }), [])
    return (
      <aside
        className={cn(
          'flex shrink-0 flex-col',
          docked ? 'glass-side relative' : 'glass-raised animate-in fade-in slide-in-from-left-2 absolute top-0 bottom-3 z-30 rounded-2xl shadow-[inset_0_1px_0_var(--glass-hl),0_30px_60px_-20px_var(--glass-drop)] duration-150'
        )}
        style={{ width: resize.width, ...(docked ? {} : { left: SHELL.pad + SHELL.rail + SHELL.pad }) }}
        aria-label={PANE_TITLES[view]}
        onMouseEnter={() => onHover?.(true)}
        onMouseLeave={() => onHover?.(false)}
      >
        <div className="flex h-12 shrink-0 items-center justify-between ps-3.5 pe-2.5">
          <b className="font-semibold">{PANE_TITLES[view]}</b>
          <button
            type="button"
            title={docked ? 'Unpin: float this pane over the chat' : 'Pin: keep this pane open beside the chat'}
            aria-label={docked ? 'Unpin side pane' : 'Pin side pane'}
            onClick={onTogglePin}
            className={cn('inline-flex size-8 items-center justify-center rounded-[10px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground', docked && 'text-primary')}
          >
            <Pin className={cn('size-4', docked && 'fill-current')} />
          </button>
        </div>
        {view === 'chats' && <ChatsView chats={chats} activeId={activeId} onSelect={onSelect} onNew={onNew} inputRef={input} />}
        {view === 'search' && <SearchView onSelect={onSelect} inputRef={input} />}
        {view === 'projects' && <ProjectsView chats={chats} activeId={activeId} onSelect={onSelect} onNewInProject={onNewInProject} />}
        {view === 'routines' && <RoutinesView onSelect={onSelect} />}
        {view === 'plugins' && <PluginsView />}
        {/* Docked, in the gap beside the chat; floating, on the pane's own edge. */}
        <ResizeHandle edge="right" label="Resize the side pane" resize={resize} className={docked ? '-right-3' : '-right-1.5'} />
      </aside>
    )
  })
)
