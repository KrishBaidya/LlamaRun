import { useCallback } from 'react'
import { createHashRouter, NavLink, Outlet, RouterProvider, useLocation, useNavigate } from 'react-router'
import { AlarmClock, Blocks, Boxes, Brain, MessageCircle, Webhook, Home, LogIn, LogOut, MessagesSquare, MousePointerClick, Plug, Sparkles } from 'lucide-react'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { api, useIpcEvent, useProfile } from '@/hooks/use-llamarun'
import { usePluginSurfaces } from '@/hooks/use-plugin-surfaces'
import { Icon as PluginIcon } from '@/plugin-kit/icons'
import { cn } from '@/lib/utils'
import { SHELL, SplitBar } from '@/components/shell/SplitBar'
import { HomePage } from './pages/HomePage'
import { toast } from 'sonner'

const NAV_LINK =
  'flex h-[34px] items-center gap-2.5 rounded-[10px] px-2.5 text-sm text-sidebar-foreground transition-colors hover:bg-sidebar-row-hover [&>svg]:text-sidebar-muted-foreground'
const NAV_ACTIVE = 'bg-sidebar-row-selected font-medium shadow-[inset_0_0_0_1px_var(--glass-edge)] hover:bg-sidebar-row-selected'
/** The settings list's width (px). */
const NAV_WIDTH = 240

/** Pages plugins added to Settings (SDK 1.6), under a heading of their own. */
function PluginPagesNav() {
  const { settingsPages } = usePluginSurfaces()
  if (!settingsPages.length) return null
  return (
    <>
      <div className="px-2.5 pt-3 pb-1 text-xs font-semibold text-sidebar-muted-foreground">From plugins</div>
      {settingsPages.map((p) => (
        <NavLink
          key={`${p.plugin}:${p.id}`}
          to={`/plugin-page/${encodeURIComponent(p.plugin)}/${encodeURIComponent(p.id)}`}
          title={`${p.title} (${p.pluginName})`}
          className={({ isActive }) => cn(NAV_LINK, isActive && NAV_ACTIVE)}
        >
          {p.icon ? <PluginIcon name={p.icon} className="size-4" /> : <Blocks className="size-4" />}
          <span className="min-w-0 truncate">{p.title}</span>
        </NavLink>
      ))}
    </>
  )
}

const NAV = [
  { to: '/', label: 'General', icon: Home, end: true },
  { to: '/models', label: 'Models', icon: Boxes, end: false },
  { to: '/memory', label: 'Memory', icon: Brain, end: false },
  { to: '/skills', label: 'Skills', icon: Sparkles, end: false },
  { to: '/routines', label: 'Routines', icon: AlarmClock, end: false },
  { to: '/hooks', label: 'Hooks', icon: Webhook, end: false },
  { to: '/channels', label: 'Channels', icon: MessageCircle, end: false },
  { to: '/computer', label: 'Computer use', icon: MousePointerClick, end: false },
  { to: '/plugins', label: 'Plugins', icon: Blocks, end: false },
  { to: '/mcp', label: 'MCP Servers', icon: Plug, end: false }
]

function UserCard() {
  const profile = useProfile()
  if (!profile) return null
  if (!profile.signedIn) {
    return (
      <div className="glass-card space-y-2 rounded-[12px] p-3">
        <p className="text-2xs text-muted-foreground">Sign in to use cloud models like Gemini and OpenAI. Free plan included.</p>
        <Button className="w-full" size="sm" onClick={() => void api.auth.signIn()}>
          <LogIn /> Sign In
        </Button>
      </div>
    )
  }
  return (
    <div className="glass-card flex items-center gap-2.5 rounded-[12px] p-2">
      <Avatar className="size-8">
        {profile.photoURL && <AvatarImage src={profile.photoURL} alt="" />}
        <AvatarFallback>{profile.name.slice(0, 1).toUpperCase()}</AvatarFallback>
      </Avatar>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-sm font-medium">{profile.name}</span>
          {profile.plan && (
            <Badge variant={profile.plan.tier === 'pro' ? 'default' : 'secondary'} className="px-1.5 py-0 text-2xs">
              {profile.plan.tier === 'pro' ? 'Pro' : 'Free'}
            </Badge>
          )}
        </div>
        <div className="truncate text-2xs text-muted-foreground">{profile.email || 'Signed in'}</div>
      </div>
      <Button
        size="icon"
        variant="ghost"
        title="Sign out"
        onClick={() => void api.auth.signOut().then(() => toast.success('Signed out'))}
      >
        <LogOut />
      </Button>
    </div>
  )
}

/** The page's name for the bar, from the route. */
function usePageTitle(): string {
  const { pathname } = useLocation()
  const item = [...NAV].sort((a, b) => b.to.length - a.to.length).find((n) => (n.end ? pathname === n.to : pathname.startsWith(n.to)))
  return item?.label ?? ''
}

function Layout() {
  const navigate = useNavigate()
  const title = usePageTitle()
  useIpcEvent(
    'settings:navigate',
    useCallback((route: string) => void navigate(route), [navigate])
  )

  return (
    <TooltipProvider>
      <div className="flex h-full flex-col">
        <SplitBar
          leftWidth={SHELL.pad + NAV_WIDTH + SHELL.pad}
          leftAlign="start"
          left={<span className="ps-3 text-[13.5px] font-semibold">Settings</span>}
          middle={<span className="ps-4 text-[13.5px] font-semibold text-muted-foreground">{title}</span>}
        />
        <div className="flex min-h-0 flex-1" style={{ gap: SHELL.pad, padding: `0 ${SHELL.pad}px ${SHELL.pad}px` }}>
          <aside className="glass-side flex shrink-0 flex-col" style={{ width: NAV_WIDTH }}>
            <nav className="flex min-h-0 flex-1 flex-col gap-px overflow-y-auto p-2">
              {NAV.map(({ to, label, icon: Icon, end }) => (
                <NavLink key={to} to={to} end={end} className={({ isActive }) => cn(NAV_LINK, isActive && NAV_ACTIVE)}>
                  <Icon className="size-4" /> {label}
                </NavLink>
              ))}
              <PluginPagesNav />
            </nav>
            <div className="flex flex-col gap-2 border-t border-border p-2">
              <button onClick={() => void api.app.openChat()} className={NAV_LINK}>
                <MessagesSquare className="size-4" /> Back to chats
              </button>
              <UserCard />
            </div>
          </aside>
          <main className="glass-panel flex min-w-0 flex-1 flex-col overflow-hidden">
            <div className="min-h-0 flex-1 overflow-y-auto">
              <Outlet />
            </div>
          </main>
        </div>
      </div>
      <Toaster position="bottom-right" richColors />
    </TooltipProvider>
  )
}

const router = createHashRouter([
  {
    path: '/',
    element: <Layout />,
    children: [
      { index: true, element: <HomePage /> },
      // Other pages load when first opened.
      { path: 'models', lazy: async () => ({ Component: (await import('./pages/ModelsPage')).ModelsPage }) },
      { path: 'memory', lazy: async () => ({ Component: (await import('./pages/MemoryPage')).MemoryPage }) },
      { path: 'skills', lazy: async () => ({ Component: (await import('./pages/SkillsPage')).SkillsPage }) },
      { path: 'routines', lazy: async () => ({ Component: (await import('./pages/RoutinesPage')).RoutinesPage }) },
      { path: 'hooks', lazy: async () => ({ Component: (await import('./pages/HooksPage')).HooksPage }) },
      { path: 'channels', lazy: async () => ({ Component: (await import('./pages/ChannelsPage')).ChannelsPage }) },
      { path: 'computer', lazy: async () => ({ Component: (await import('./pages/ComputerPage')).ComputerPage }) },
      { path: 'plugins', lazy: async () => ({ Component: (await import('./pages/PluginsPage')).PluginsPage }) },
      { path: 'plugins/:id', lazy: async () => ({ Component: (await import('./pages/PluginDetailsPage')).PluginDetailsPage }) },
      { path: 'plugin-page/:plugin/:page', lazy: async () => ({ Component: (await import('./pages/PluginPage')).PluginPage }) },
      { path: 'mcp', lazy: async () => ({ Component: (await import('./pages/McpPage')).McpPage }) },
      { path: 'mcp/server/:id', lazy: async () => ({ Component: (await import('./pages/McpServerDetailsPage')).McpServerDetailsPage }) }
    ]
  }
])

export function SettingsApp() {
  return <RouterProvider router={router} />
}
