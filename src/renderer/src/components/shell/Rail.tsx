import { useEffect, useState, type ReactNode } from 'react'
import { BarChart3, Blocks, CircleHelp, Folder, FolderOpen, LogIn, LogOut, MessageSquare, Search, Settings, SquarePen, User } from 'lucide-react'
import { folderName } from '@/components/chat/ProjectPicker'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { api, useProfile } from '@/hooks/use-llamarun'
import { cn } from '@/lib/utils'
import { SHELL } from './SplitBar'

/** A rail button: 32px, quiet until hovered; plum when its panel is open. */
function RailButton({ title, active, onClick, children }: { title: string; active?: boolean; onClick?: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        'relative inline-flex size-8 shrink-0 items-center justify-center rounded-[10px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground [&_svg]:size-4',
        active && 'bg-(--accent-soft) text-primary hover:bg-(--accent-soft) hover:text-primary'
      )}
    >
      {children}
    </button>
  )
}

const SHORTCUTS: [string, string][] = [
  ['Ctrl N', 'New chat'],
  ['Ctrl B', 'Show or hide the chat list'],
  ['Ctrl K', 'Search chats'],
  ['Ctrl ,', 'Settings'],
  ['Shift Tab', 'Plan mode on or off (in the chat box)'],
  ['/plan', 'Plan before changing anything; /plan again leaves it'],
  ['Esc', 'Stop the reply'],
  ['F1', 'This list']
]

function ShortcutsDialog({ open, onOpenChange, hotkey }: { open: boolean; onOpenChange: (open: boolean) => void; hotkey: string }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogDescription>Llama Run is always one shortcut away: {hotkey} from any app.</DialogDescription>
        </DialogHeader>
        <dl className="grid grid-cols-[max-content_1fr] items-center gap-x-4 gap-y-2 text-sm">
          {SHORTCUTS.map(([keys, what]) => (
            <div key={keys} className="contents">
              <dt>
                <kbd className="rounded-[5px] border border-border bg-(--glass-chip) px-1.5 py-px font-mono text-[11px] text-muted-foreground">{keys}</kbd>
              </dt>
              <dd className="text-muted-foreground">{what}</dd>
            </div>
          ))}
        </dl>
      </DialogContent>
    </Dialog>
  )
}

/** The account popover: plan and cloud usage, Settings, usage, help, sign in or out. */
function AccountMenu({ onClose, onHelp }: { onClose: () => void; onHelp: () => void }) {
  const profile = useProfile()
  const usage = profile?.usage
  const tier = profile?.plan?.tier === 'pro' ? 'Pro plan' : 'Free plan'
  const pct = usage && usage.limit > 0 ? Math.min(100, Math.round((usage.used / usage.limit) * 100)) : 0
  const row = (icon: ReactNode, label: string, onClick: () => void, keys?: string): ReactNode => (
    <button
      type="button"
      onClick={() => {
        onClose()
        onClick()
      }}
      className="flex h-9 w-full items-center gap-2.5 rounded-[10px] px-2.5 text-left text-sm transition-colors hover:bg-(--accent-soft) [&_svg]:size-4 [&_svg]:text-muted-foreground"
    >
      {icon}
      {label}
      {keys && <span className="ms-auto text-xs text-muted-foreground">{keys}</span>}
    </button>
  )
  return (
    <div className="flex flex-col">
      <div className="mb-1 flex items-center gap-2.5 border-b border-border px-2.5 pt-2.5 pb-3">
        <Avatar photo={profile?.signedIn ? profile.photoURL : ''} name={profile?.signedIn ? profile.name : ''} />
        <div className="min-w-0 flex-1">
          <div className="truncate font-semibold">{profile?.signedIn ? profile.name || 'Your account' : 'Not signed in'}</div>
          <div className="truncate text-xs text-muted-foreground">
            {profile?.signedIn ? (usage ? `${tier} · ${usage.used} of ${usage.limit} cloud messages` : tier) : 'Local models need no account'}
          </div>
          {profile?.signedIn && usage && (
            <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-border">
              <i className="block h-full rounded-full bg-primary" style={{ width: `${pct}%` }} />
            </div>
          )}
        </div>
      </div>
      {row(<Settings />, 'Settings', () => void api.app.openSettings('/'), 'Ctrl ,')}
      {profile?.signedIn && row(<BarChart3 />, 'Usage and plan', () => void api.account.openAccount())}
      {row(<CircleHelp />, 'Help and shortcuts', onHelp, 'F1')}
      {profile?.signedIn
        ? row(<LogOut />, 'Sign out', () => void api.auth.signOut())
        : row(<LogIn />, 'Sign in', () => void api.auth.signIn())}
    </div>
  )
}

function Avatar({ photo, name, ring }: { photo?: string; name?: string; ring?: boolean }) {
  return (
    <span
      className={cn(
        'grid size-8 shrink-0 place-items-center overflow-hidden rounded-full bg-(--accent-soft) text-xs font-bold text-primary',
        ring && 'shadow-[0_0_0_2px_var(--primary)]'
      )}
    >
      {photo ? <img src={photo} alt="" className="size-full object-cover" /> : name ? name.slice(0, 1).toUpperCase() : <User className="size-4" />}
    </span>
  )
}

/**
 * The slim glass rail on the left: New chat, Chats (the drawer, Ctrl B), Search (Ctrl K)
 * and Projects at the top; Plugins and the account at the bottom. Settings live in the
 * account menu. No logo here: the mark stays out of the app's own interface.
 */
export function Rail({
  drawerOpen,
  onNew,
  onToggleDrawer,
  onSearch,
  recentProjects,
  onNewInProject
}: {
  drawerOpen: boolean
  onNew: () => void
  onToggleDrawer: () => void
  onSearch: () => void
  recentProjects: string[]
  onNewInProject: (folder: string) => void
}) {
  const profile = useProfile()
  const [account, setAccount] = useState(false)
  const [help, setHelp] = useState(false)
  const [hotkey, setHotkey] = useState('Ctrl+Shift+A')

  useEffect(() => {
    void api.settings.hotkeyStatus().then((s) => setHotkey((s.active ?? s.requested).replace('CommandOrControl', 'Ctrl')))
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'F1') {
        e.preventDefault()
        setHelp(true)
      } else if ((e.ctrlKey || e.metaKey) && e.key === ',') {
        e.preventDefault()
        void api.app.openSettings('/')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const chooseFolder = (): void => void api.chats.pickFolder().then((folder) => folder && onNewInProject(folder))

  return (
    <nav className="glass-side flex shrink-0 flex-col items-center gap-1 py-3" style={{ width: SHELL.rail }} aria-label="Llama Run">
      <RailButton title="New chat (Ctrl N)" onClick={onNew}>
        <SquarePen />
      </RailButton>
      <RailButton title="Chats (Ctrl B)" active={drawerOpen} onClick={onToggleDrawer}>
        <MessageSquare />
      </RailButton>
      <RailButton title="Search chats (Ctrl K)" onClick={onSearch}>
        <Search />
      </RailButton>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            title="Projects"
            aria-label="Projects"
            className="inline-flex size-8 items-center justify-center rounded-[10px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground data-[state=open]:bg-(--accent-soft) data-[state=open]:text-primary [&_svg]:size-4"
          >
            <Folder />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="right" align="start" sideOffset={14} className="w-64">
          <DropdownMenuLabel className="text-xs font-medium text-muted-foreground">New chat in a project</DropdownMenuLabel>
          {recentProjects.slice(0, 8).map((f) => (
            <DropdownMenuItem key={f} onSelect={() => onNewInProject(f)} title={f}>
              <Folder className="text-muted-foreground" />
              <span className="truncate">{folderName(f)}</span>
            </DropdownMenuItem>
          ))}
          {recentProjects.length > 0 && <DropdownMenuSeparator />}
          <DropdownMenuItem onSelect={chooseFolder}>
            <FolderOpen className="text-muted-foreground" /> Choose a folder…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <span className="flex-1" />

      <RailButton title="Plugins" onClick={() => void api.app.openSettings('/plugins')}>
        <Blocks />
      </RailButton>
      <Popover open={account} onOpenChange={setAccount}>
        <PopoverTrigger asChild>
          <button type="button" title="Account" aria-label="Account" className="mt-1 rounded-full">
            <Avatar photo={profile?.signedIn ? profile.photoURL : ''} name={profile?.signedIn ? profile.name : ''} ring={account} />
          </button>
        </PopoverTrigger>
        <PopoverContent side="right" align="end" sideOffset={SHELL.pad + 12} className="w-[272px] rounded-2xl p-1.5" onOpenAutoFocus={(e) => e.preventDefault()}>
          <AccountMenu onClose={() => setAccount(false)} onHelp={() => setHelp(true)} />
        </PopoverContent>
      </Popover>
      <ShortcutsDialog open={help} onOpenChange={setHelp} hotkey={hotkey} />
    </nav>
  )
}
