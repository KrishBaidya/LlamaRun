import { forwardRef, useEffect, useState, type ComponentProps, type ReactNode } from 'react'
import { AlarmClock, BarChart3, Blocks, CircleHelp, Folder, LogIn, LogOut, MessageSquare, Search, Settings, SquarePen, User } from 'lucide-react'
import { toast } from 'sonner'
import type { PaneView } from '@/chat/SidePane'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { api, useProfile } from '@/hooks/use-llamarun'
import { usePluginSurfaces } from '@/hooks/use-plugin-surfaces'
import { Icon as PluginIcon } from '@/plugin-kit/icons'
import { cn, errorMessage } from '@/lib/utils'
import { SHELL } from './SplitBar'

/** A rail item: an icon in a soft square with its name under it; plum when its panel is open (or a menu is). */
const RailButton = forwardRef<HTMLButtonElement, { title: string; label: string; active?: boolean; children: ReactNode } & Omit<ComponentProps<'button'>, 'title' | 'children'>>(
  function RailButton({ title, label, active, children, className, ...rest }, ref) {
    return (
      <button
        ref={ref}
        type="button"
        title={title}
        aria-label={title}
        aria-pressed={active}
        className={cn(
          'group/item flex w-full shrink-0 flex-col items-center gap-0.5 py-0.5 text-[10.5px] font-medium text-muted-foreground transition-colors hover:text-foreground data-[state=open]:text-primary',
          active && 'text-primary hover:text-primary',
          className
        )}
        {...rest}
      >
        <span
          className={cn(
            'grid size-9 place-items-center rounded-[10px] transition-colors group-hover/item:bg-accent group-data-[state=open]/item:bg-(--accent-soft) [&_svg]:size-[18px]',
            active && 'bg-(--accent-soft) group-hover/item:bg-(--accent-soft)'
          )}
        >
          {children}
        </span>
        {label}
      </button>
    )
  }
)

const SHORTCUTS: [string, string][] = [
  ['Ctrl N', 'New chat'],
  ['Ctrl B', 'Show or hide the side pane'],
  ['Ctrl K', 'Search all messages'],
  ['Ctrl ,', 'Settings'],
  ['Shift Tab', 'Next mode: Manual, Accept edits, Plan (in the chat box)'],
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
            {profile?.signedIn ? (usage ? `${tier} · ${usage.used} of ${usage.limit} cloud model requests` : tier) : 'Local models need no account'}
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

const VIEWS: { view: PaneView; label: string; title: string; icon: ReactNode }[] = [
  { view: 'chats', label: 'Chats', title: 'Chats (Ctrl B)', icon: <MessageSquare /> },
  { view: 'search', label: 'Search', title: 'Search all messages (Ctrl K)', icon: <Search /> },
  { view: 'projects', label: 'Projects', title: 'Projects: folders and their chats', icon: <Folder /> },
  { view: 'routines', label: 'Routines', title: 'Routines: prompts on a schedule', icon: <AlarmClock /> },
  { view: 'plugins', label: 'Plugins', title: 'Plugins', icon: <Blocks /> }
]

/**
 * The slim glass rail on the left, like VS Code's activity bar: New chat, then one item
 * per side pane view (Chats, Search, Projects, Routines, Plugins), then the buttons
 * plugins add, and the account at the bottom (Settings live in its menu). Resting the
 * pointer on a view's item peeks that view open. No logo here: the mark stays out of
 * the app's own interface.
 */
export function Rail({
  view,
  onNew,
  onView,
  onHover,
  chatId
}: {
  /** The view the side pane shows, or null when it is closed. */
  view: PaneView | null
  onNew: () => void
  /** A view's item was clicked: open that view, or close the pane when it already shows it. */
  onView: (view: PaneView) => void
  /** The pointer rests on a view's item (or left the rail's items: null). */
  onHover?: (view: PaneView | null) => void
  /** The open chat, for plugins' buttons. */
  chatId: string | null
}) {
  const profile = useProfile()
  const { buttons } = usePluginSurfaces()
  const pluginButtons = buttons.filter((b) => b.where === 'sidebar')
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

  return (
    <nav className="glass-side flex shrink-0 flex-col items-center gap-2 overflow-y-auto py-3" style={{ width: SHELL.rail }} aria-label="Llama Run">
      <RailButton title="New chat (Ctrl N)" label="New" onClick={onNew}>
        <SquarePen />
      </RailButton>
      <div className="flex w-full flex-col items-center gap-2" onMouseLeave={() => onHover?.(null)}>
        {VIEWS.map((v) => (
          <RailButton key={v.view} title={v.title} label={v.label} active={view === v.view} onClick={() => onView(v.view)} onMouseEnter={() => onHover?.(v.view)}>
            {v.icon}
          </RailButton>
        ))}
      </div>
      {pluginButtons.length > 0 && (
        <>
          <i aria-hidden className="my-0.5 h-px w-8 shrink-0 bg-border" />
          {pluginButtons.map((b) => (
            <RailButton
              key={`${b.plugin}:${b.id}`}
              title={`${b.tooltip ?? b.label} (${b.pluginName})`}
              label={b.label.length > 9 ? `${b.label.slice(0, 8)}…` : b.label}
              onClick={() => void api.plugins.clickButton(b.plugin, b.id, { chatId }).catch((err: unknown) => toast.error(errorMessage(err)))}
            >
              {b.icon ? <PluginIcon name={b.icon} /> : <Blocks />}
            </RailButton>
          ))}
        </>
      )}

      <span className="flex-1" />

      <Popover open={account} onOpenChange={setAccount}>
        <PopoverTrigger asChild>
          <button type="button" title="Account" aria-label="Account" className="mt-1 shrink-0 rounded-full">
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
