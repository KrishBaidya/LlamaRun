import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import {
  AlertTriangle,
  Blocks,
  ChevronRight,
  Code2,
  FileArchive,
  FolderOpen,
  FolderPlus,
  LoaderCircle,
  Download,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles
} from 'lucide-react'
import { toast } from 'sonner'
import { ClaudePlugins } from '../ClaudePlugins'
import type { MarketplacePlugin, PluginInfo, PluginInspection, PluginRuntimeStatus } from '@shared/types'
import { isNewer } from '@shared/semver'
import { AppIcon } from '@/components/AppTiles'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { api, useIpcEvent, useSettings } from '@/hooks/use-llamarun'
import { errorMessage } from '@/lib/utils'
import { EmptyState, Page, PageHeader } from '../components'
import { PermissionConsentDialog, type ConsentRequest } from '../PermissionConsentDialog'

export function StateBadge({ plugin }: { plugin: PluginInfo }) {
  switch (plugin.state) {
    case 'running':
      return null
    case 'starting':
      return (
        <Badge variant="secondary">
          <LoaderCircle className="animate-spin" /> Starting
        </Badge>
      )
    case 'crashed':
      return <Badge variant="destructive">Crashed</Badge>
    case 'error':
      return (
        <Badge variant="destructive" title={plugin.error}>
          <AlertTriangle /> Error
        </Badge>
      )
    case 'needs-consent':
      return (
        <Badge variant="outline">
          <ShieldAlert /> Needs approval
        </Badge>
      )
    default:
      return null
  }
}

/** Install flow: pick → review permissions → install. Shared with the details page. */
function useInstaller(onInstalled?: (list: PluginInfo[]) => void) {
  const [inspection, setInspection] = useState<PluginInspection | null>(null)
  const [busy, setBusy] = useState(false)

  const pick = async (kind: PluginInspection['kind']): Promise<void> => {
    try {
      const result = await api.plugins.inspect(kind)
      if (result) setInspection(result)
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }

  /** Downloads a marketplace version (checked against its SHA-256), then the same review as a .zip from disk. */
  const fromMarketplace = async (id: string, version?: string): Promise<void> => {
    setBusy(true)
    try {
      setInspection(await api.marketplace.download(id, version))
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  // The same request until another plugin is inspected: a new one would tick again what the user unticked.
  const request = useMemo<ConsentRequest | null>(() => inspection && {
    title: inspection.existing ? `Update ${inspection.name}?` : inspection.kind === 'link' ? `Link ${inspection.name}?` : `Install ${inspection.name}?`,
    name: inspection.name,
    author: inspection.author,
    version: inspection.version,
    permissions: inspection.permissions,
    previouslyGranted: inspection.existing?.granted,
    note: [
      inspection.kind === 'link' ? 'Linked plugins run from their folder and restart when you save a file.' : '',
      inspection.hasRequirements ? 'Its Python packages (requirements.txt) will be downloaded now.' : '',
      inspection.contributes ? `It adds ${contributionText(inspection.contributes)}.` : ''
    ]
      .filter(Boolean)
      .join(' '),
    confirmLabel: inspection.existing ? 'Update' : inspection.kind === 'link' ? 'Link' : 'Install'
  }, [inspection])

  const confirm = async (grants: PluginInspection['permissions'][number]['id'][]): Promise<void> => {
    if (!inspection) return
    setBusy(true)
    try {
      const list = await api.plugins.install(inspection.source, inspection.kind, grants)
      toast.success(`${inspection.name} ${inspection.existing ? 'updated' : 'installed'}`)
      onInstalled?.(list)
      setInspection(null)
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const dialog = (
    <PermissionConsentDialog request={request} busy={busy} onCancel={() => {
        if (inspection) void api.plugins.discard(inspection.source, inspection.kind).catch(() => undefined)
        setInspection(null)
      }} onConfirm={(g) => void confirm(g)} />
  )
  return { pick, fromMarketplace, dialog, busy }
}

/** The marketplace's plugins, shared by both tabs (Browse, and the update badges on Installed). */
function useMarketplace(): { plugins: MarketplacePlugin[] | null; error: string | null; reload: () => void } {
  const [plugins, setPlugins] = useState<MarketplacePlugin[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const reload = useCallback(() => {
    setError(null)
    void api.marketplace
      .list()
      .then(setPlugins)
      .catch((err) => {
        setPlugins([])
        setError(errorMessage(err))
      })
  }, [])
  useEffect(reload, [reload])
  return { plugins, error, reload }
}

function PluginRow({ plugin, onToggle, onOpen, update, onUpdate }: { plugin: PluginInfo; onToggle: (enabled: boolean) => void; onOpen: () => void; update?: string; onUpdate?: () => void }) {
  const problem = plugin.state === 'error' || plugin.state === 'crashed'
  return (
    <Card
      className="flex-row items-center gap-4 px-4 py-3 transition-colors outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring/50"
      role="button"
      tabIndex={0}
      onClick={onOpen}
      // Only the row's own keys: its switch and buttons take theirs.
      onKeyDown={(e) => e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onOpen())}
    >
      <div className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-accent">
        {plugin.icon ? <img src={plugin.icon} alt="" className="size-full object-cover" /> : <Blocks className="size-5" />}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate font-medium">{plugin.name}</span>
          {plugin.linked && (
            <Badge variant="outline" title={plugin.folder}>
              <Code2 /> Dev
            </Badge>
          )}
          {plugin.legacy && <Badge variant="outline">Full access</Badge>}
          {plugin.evolved && (
            <Badge variant="outline" title="Llama Run changed this version here; updates wait for you">
              <Sparkles /> Improved here
            </Badge>
          )}
          {!!plugin.failures && (
            <Badge variant="outline" className="border-warning/40 text-warning" title="Crashes, failed loads, hooks and tools that threw in the last day">
              {plugin.failures} failure{plugin.failures === 1 ? '' : 's'} today
            </Badge>
          )}
          {update && (
            <Badge className="border-transparent bg-(--accent-soft) text-primary">
              <Download /> Update available · {update}
            </Badge>
          )}
          <StateBadge plugin={plugin} />
        </div>
        <div className="truncate text-xs text-muted-foreground">
          {plugin.author || 'Unknown author'} · {plugin.version || '—'}
        </div>
        {problem && plugin.error ? (
          <div className="mt-1 line-clamp-2 text-xs text-destructive" data-selectable>
            {plugin.error}
          </div>
        ) : (
          plugin.description && <div className="mt-1 line-clamp-1 text-xs text-muted-foreground">{plugin.description}</div>
        )}
      </div>
      <div className="flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
        {update && onUpdate && (
          <Button size="sm" onClick={onUpdate}>
            Update
          </Button>
        )}
        {plugin.state === 'needs-consent' ? (
          <Button size="sm" variant="outline" onClick={onOpen}>
            Review
          </Button>
        ) : (
          <Switch checked={plugin.enabled} onCheckedChange={onToggle} disabled={!plugin.module} aria-label="Enabled" />
        )}
      </div>
      <ChevronRight className="size-4 text-muted-foreground" />
    </Card>
  )
}

function InstalledPlugins({ market }: { market: MarketplacePlugin[] | null }) {
  const navigate = useNavigate()
  const [plugins, setPlugins] = useState<PluginInfo[] | null>(null)
  const [status, setStatus] = useState<PluginRuntimeStatus | null>(null)
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const installer = useInstaller(setPlugins)

  const refreshStatus = useCallback(() => void api.plugins.runtime().then(setStatus), [])
  useEffect(() => {
    void api.plugins
      .list()
      .then(setPlugins)
      .catch((err) => {
        setPlugins([])
        toast.error(errorMessage(err))
      })
      .finally(refreshStatus)
  }, [refreshStatus])
  useIpcEvent(
    'plugins:changed',
    useCallback(
      (list: PluginInfo[]) => {
        setPlugins(list)
        refreshStatus()
      },
      [refreshStatus]
    )
  )

  const run = async (fn: () => Promise<PluginInfo[]>, success?: string): Promise<void> => {
    setBusy(true)
    try {
      setPlugins(await fn())
      if (success) toast.success(success)
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
      refreshStatus()
    }
  }

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!plugins || !q) return plugins
    return plugins.filter((p) => [p.name, p.author, p.description].some((f) => f?.toLowerCase().includes(q)))
  }, [plugins, query])

  const working = busy || installer.busy
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-52 flex-1">
          <Search className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input className="pl-9" placeholder="Search plugins" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button disabled={working}>
              {working ? <LoaderCircle className="animate-spin" /> : <FolderPlus />} Install from Disk
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => void installer.pick('folder')}>
              <FolderPlus /> Plugin folder…
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void installer.pick('zip')}>
              <FileArchive /> Plugin .zip…
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => void installer.pick('link')}>
              <Code2 /> Link folder for development…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Button variant="outline" size="icon" title="Reload all plugins" disabled={working} onClick={() => void run(() => api.plugins.reload(), 'Plugins reloaded')}>
          <RefreshCw />
        </Button>
        <Button variant="outline" size="icon" title="Open plugins folder" onClick={() => void api.plugins.openFolder()}>
          <FolderOpen />
        </Button>
      </div>

      <AutoUpdate />

      {!query && <InstalledApps plugins={plugins ?? []} onRemove={(id) => void run(() => api.plugins.removeApp(id), 'App removed')} disabled={working} />}

      {status?.state === 'unavailable' && (
        <Card className="border-destructive/40 px-5 py-4 text-sm">
          <div className="font-medium text-destructive">Python runtime unavailable</div>
          <div className="text-muted-foreground" data-selectable>
            {status.error}
          </div>
        </Card>
      )}

      {!filtered ? (
        <div className="flex flex-col gap-3">
          {[0, 1].map((i) => (
            <Skeleton key={i} className="h-20 w-full rounded-xl" />
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <EmptyState icon={<Blocks />} title={query ? 'No matching plugins' : 'No plugins installed'}>
          {!query && 'Plugins are Python packages built with the llamarun SDK. Use "Install from Disk" to add one.'}
        </EmptyState>
      ) : (
        <div className="flex flex-col gap-2">
          {filtered.map((p) => (
            <PluginRow
              key={p.id}
              plugin={p}
              onOpen={() => navigate(`/plugins/${encodeURIComponent(p.id)}`)}
              onToggle={(enabled) => void run(() => api.plugins.setEnabled(p.id, enabled))}
              update={newerIn(market, p)}
              onUpdate={() => void installer.fromMarketplace(p.id)}
            />
          ))}
        </div>
      )}
      {installer.dialog}
    </div>
  )
}

/** Verified plugins update themselves; this turns that off, or looks for updates now. */
function AutoUpdate() {
  const [settings, update] = useSettings()
  const [checking, setChecking] = useState(false)
  if (!settings) return null
  const check = async (): Promise<void> => {
    setChecking(true)
    try {
      const result = await api.plugins.checkUpdates()
      const parts = [
        result.updated.length ? `Updated ${result.updated.map((u) => `${u.name} ${u.version}`).join(', ')}` : '',
        result.available.length ? `${result.available.length} waiting for you to update` : '',
        result.failed.length ? `${result.failed.length} couldn’t update` : ''
      ].filter(Boolean)
      toast.success(parts.join(' · ') || 'Every plugin is up to date')
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setChecking(false)
    }
  }
  return (
    <Card className="flex-row items-center gap-4 px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium">Update verified plugins automatically</div>
        <div className="text-xs text-muted-foreground">
          When it asks for nothing new. Rolls back if it fails.
        </div>
      </div>
      <Button variant="outline" size="sm" disabled={checking} onClick={() => void check()}>
        {checking ? <LoaderCircle className="animate-spin" /> : <RefreshCw />} Check now
      </Button>
      <Switch checked={settings.pluginAutoUpdate !== false} onCheckedChange={(on) => void update({ pluginAutoUpdate: on })} aria-label="Update verified plugins automatically" />
    </Card>
  )
}

/** The marketplace's version of an installed plugin, when it is newer. */
function newerIn(market: MarketplacePlugin[] | null, plugin: PluginInfo): string | undefined {
  const listed = market?.find((m) => m.id === plugin.id)
  return listed && plugin.version && isNewer(listed.latest.version, plugin.version) ? listed.latest.version : undefined
}

const CONTRIBUTION_NAMES: Record<string, string> = { commands: 'commands', tools: 'tools', mcpServers: 'MCP servers', skills: 'skills', surfaces: 'panels' }

/** What a plugin adds, in a few words: "2 tools, 1 command". */
function contributionText(contributes: Record<string, string[]>): string {
  return Object.entries(contributes)
    .filter(([, list]) => list.length)
    .map(([kind, list]) => `${list.length} ${CONTRIBUTION_NAMES[kind] ?? kind}`)
    .join(', ')
}

/** Browse: the marketplace's plugins, with Install, Update or Installed. */
function MarketplaceBrowse({ market, error, reload }: { market: MarketplacePlugin[] | null; error: string | null; reload: () => void }) {
  const [installed, setInstalled] = useState<PluginInfo[]>([])
  const [query, setQuery] = useState('')
  const installer = useInstaller(setInstalled)
  useEffect(() => void api.plugins.list().then(setInstalled), [])
  useIpcEvent('plugins:changed', setInstalled)
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return (market ?? []).filter((m) => !q || [m.name, m.description, m.publisher, ...m.tags].some((f) => f.toLowerCase().includes(q)))
  }, [market, query])

  if (!market) return <Skeleton className="h-28 w-full rounded-xl" />
  if (error)
    return (
      <EmptyState icon={<Blocks />} title="The marketplace couldn’t be reached">
        <p>{error}</p>
        <Button variant="outline" size="sm" className="mt-3" onClick={reload}>
          <RefreshCw /> Try again
        </Button>
      </EmptyState>
    )
  if (!market.length)
    return (
      <EmptyState icon={<Blocks />} title="No plugins in the marketplace yet">
        Build one with the SDK, or install from disk.
      </EmptyState>
    )
  return (
    <div className="flex flex-col gap-3">
      <div className="relative">
        <Search className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input className="pl-9" placeholder="Search the marketplace" value={query} onChange={(e) => setQuery(e.target.value)} />
      </div>
      <div className="grid gap-2.5 sm:grid-cols-2">
        {shown.map((m) => {
          const mine = installed.find((p) => p.id === m.id)
          const update = mine?.version && isNewer(m.latest.version, mine.version)
          const adds = contributionText(m.latest.contributes)
          return (
            <Card key={m.id} className="gap-2 px-4 py-3.5">
              <div className="flex items-center gap-3">
                <div className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-[10px] bg-(--accent-soft) text-primary">
                  {m.icon ? <img src={m.icon} alt="" className="size-full object-cover" /> : <Blocks className="size-5" />}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <b className="truncate font-semibold">{m.name}</b>
                    {m.verified && (
                      <span title="Reviewed by LlamaRun" className="text-primary">
                        <ShieldCheck className="size-4" />
                      </span>
                    )}
                  </div>
                  <div className="truncate text-xs text-muted-foreground">
                    {m.publisher || 'Unknown publisher'} · v{m.latest.version}
                    {m.installs ? ` · ${m.installs.toLocaleString()} installs` : ''}
                  </div>
                </div>
                {mine && !update ? (
                  <Badge variant="secondary">Installed</Badge>
                ) : (
                  <Button size="sm" disabled={installer.busy} onClick={() => void installer.fromMarketplace(m.id)}>
                    {installer.busy ? <LoaderCircle className="animate-spin" /> : <Download />}
                    {update ? 'Update' : 'Get'}
                  </Button>
                )}
              </div>
              {m.description && <p className="line-clamp-2 text-[13px] text-muted-foreground">{m.description}</p>}
              {(adds || m.latest.permissions.length > 0) && (
                <p className="text-xs text-muted-foreground">
                  {[adds && `Adds ${adds}`, m.latest.permissions.length ? `asks for ${m.latest.permissions.length} permission${m.latest.permissions.length === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ')}
                </p>
              )}
            </Card>
          )
        })}
      </div>
      {installer.dialog}
    </div>
  )
}

export function PluginsPage() {
  const market = useMarketplace()
  return (
    <Page>
      <PageHeader
        title="Plugins"
        description="Add tools and panels to Llama Run."
      />
      <Tabs defaultValue="installed">
        <TabsList>
          <TabsTrigger value="installed">Installed</TabsTrigger>
          <TabsTrigger value="available">Browse</TabsTrigger>
        </TabsList>
        <TabsContent value="installed" className="pt-2">
          <InstalledPlugins market={market.plugins} />
        </TabsContent>
        <TabsContent value="available" className="pt-2">
          <MarketplaceBrowse market={market.plugins} error={market.error} reload={market.reload} />
        </TabsContent>
      </Tabs>
      <ClaudePlugins />
    </Page>
  )
}

/** Plugins installed as apps (Start menu and desktop shortcuts): open one, or remove its shortcuts. */
function InstalledApps({ plugins, onRemove, disabled }: { plugins: PluginInfo[]; onRemove: (id: string) => void; disabled: boolean }) {
  const apps = plugins.filter((p) => p.app?.installed)
  if (!apps.length) return null
  return (
    <Card className="gap-0 px-2 py-2">
      <div className="px-3 pt-1 pb-1.5 text-xs font-semibold text-muted-foreground">Apps</div>
      {apps.map((p) => {
        const name = p.app?.name ?? p.name
        return (
          <div key={p.id} className="flex items-center gap-3 rounded-lg px-3 py-1.5">
            <AppIcon plugin={p} className="size-7" />
            <span className="min-w-0 flex-1 truncate text-sm">{name}</span>
            <Button size="sm" variant="outline" onClick={() => void api.plugins.openApp(p.id)}>
              Open
            </Button>
            <Button size="sm" variant="ghost" disabled={disabled} title="Delete its Start menu and desktop shortcuts (the plugin stays)" onClick={() => onRemove(p.id)}>
              Remove app
            </Button>
          </div>
        )
      })}
    </Card>
  )
}
