import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { AppWindow, ArrowLeft, Blocks, ChevronDown, FolderOpen, HardDrive, History, LoaderCircle, MoreHorizontal, Play, RefreshCw, ShieldAlert, Sparkles, Trash2, Wand2 } from 'lucide-react'
import { toast } from 'sonner'
import type { PermissionInfo, PluginAppPermission, PluginHealth, PluginInfo, PluginPermission, PluginRepairState, PluginSettingsView, PluginVersionInfo } from '@shared/types'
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
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Switch } from '@/components/ui/switch'
import { api, useIpcEvent } from '@/hooks/use-llamarun'
import { errorMessage } from '@/lib/utils'
import { TreeRenderer, type Values } from '@/plugin-kit/TreeRenderer'
import { Page } from '../components'
import { PermissionConsentDialog, type ConsentRequest } from '../PermissionConsentDialog'
import { StateBadge } from './PluginsPage'

function Section({ title, description, children }: { title: string; description?: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <div>
        <h2 className="text-sm font-semibold">{title}</h2>
        {description && <p className="text-xs text-muted-foreground">{description}</p>}
      </div>
      {children}
    </section>
  )
}

function SettingsForm({ plugin }: { plugin: PluginInfo }) {
  const [view, setView] = useState<PluginSettingsView | null>(null)
  const [values, setValues] = useState<Values>({})
  const [saving, setSaving] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pending = useRef<Values>({})

  const load = useCallback(() => {
    void api.plugins.settings(plugin.id).then((v) => {
      setView(v)
      setValues((current) => ({ ...v.values, ...pending.current, ...(Object.keys(pending.current).length ? current : {}) }))
    })
  }, [plugin.id])
  useEffect(load, [load])
  useIpcEvent(
    'plugins:settingsChanged',
    useCallback((id: string) => id === plugin.id && load(), [plugin.id, load])
  )

  const onChange = (name: string, value: unknown): void => {
    setValues((v) => ({ ...v, [name]: value }))
    pending.current = { ...pending.current, [name]: value }
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      const patch = pending.current
      pending.current = {}
      setSaving(true)
      api.plugins
        .saveSettings(plugin.id, patch)
        .catch((err) => toast.error(errorMessage(err)))
        .finally(() => setSaving(false))
    }, 400)
  }

  if (!view?.schema) {
    return (
      <Card className="px-5 py-4 text-sm text-muted-foreground">
        {plugin.loaded
          ? 'This plugin has no settings.'
          : 'Settings appear here while the plugin is running.'}
      </Card>
    )
  }
  return (
    <Card className="relative px-5 py-5">
      {saving && <LoaderCircle className="absolute top-4 right-4 size-4 animate-spin text-muted-foreground" />}
      <TreeRenderer tree={view.schema} values={values} onChange={onChange} />
    </Card>
  )
}

/** Its app (SDK 1.9): install it in the Start menu and on the desktop, open it, remove it, and what it may do. */
const ON_START = '__start__'

function AppSection({ plugin, onChanged }: { plugin: PluginInfo; onChanged: (list: PluginInfo[]) => void }) {
  const [busy, setBusy] = useState(false)
  const app = plugin.app
  const [pick, setPick] = useState<string | null>(() => app?.opensWith ?? null)
  if (!app) return null
  // A plugin that doesn't declare its app may open its window as it starts or from one of its actions.
  const choosable = !app.declared && plugin.actions.length > 0
  const opensWith = app.installed ? (app.opensWith ?? null) : pick
  const run = async (fn: () => Promise<PluginInfo[] | void>, success?: string): Promise<void> => {
    setBusy(true)
    try {
      const list = await fn()
      if (list) onChanged(list)
      if (success) toast.success(success)
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  const granted = new Set(app.granted)
  const toggle = (id: PluginAppPermission, on: boolean): Promise<void> =>
    run(() => api.plugins.setAppPermissions(plugin.id, app.permissions.map((p) => p.id).filter((x) => (x === id ? on : granted.has(x)))))
  return (
    <Section
      title="App"
      description={
        app.installed
          ? `“${app.name}” is in the Start menu and on the desktop. It opens in its own window, works offline, and gets this plugin's updates and fixes.`
          : `Open ${app.name} from the Start menu or the desktop in its own window, even with Llama Run's windows closed. Works offline.`
      }
    >
      <Card className="gap-0 divide-y py-0">
        <div className="flex items-center gap-3 px-5 py-3">
          <AppWindow className="size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1 text-sm font-medium">{app.installed ? 'Installed as an app' : 'Not installed as an app'}</div>
          {app.installed ? (
            <>
              <Button size="sm" variant="outline" disabled={busy || !plugin.loaded} onClick={() => void run(() => api.plugins.openApp(plugin.id))}>
                Open
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(() => api.plugins.removeApp(plugin.id), `${app.name} removed from the Start menu and desktop`)}>
                Remove app
              </Button>
            </>
          ) : (
            <Button size="sm" disabled={busy || !plugin.module} onClick={() => void run(() => api.plugins.installApp(plugin.id, choosable ? opensWith : undefined))}>
              Install as app
            </Button>
          )}
        </div>
        {choosable && (
          <div className="flex items-center justify-between gap-4 px-5 py-3">
            <div className="min-w-0">
              <div className="text-sm font-medium">Opens with</div>
              <p className="text-xs text-muted-foreground">Which of its actions opens its window, if its window doesn't open by itself.</p>
            </div>
            <Select
              value={opensWith ?? ON_START}
              disabled={busy}
              onValueChange={(v) => {
                const action = v === ON_START ? null : v
                if (app.installed) void run(() => api.plugins.setAppAction(plugin.id, action))
                else setPick(action)
              }}
            >
              <SelectTrigger className="w-56 shrink-0">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ON_START}>Its own window</SelectItem>
                {plugin.actions.map((a) => (
                  <SelectItem key={a} value={a}>
                    {a}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        {app.installed &&
          app.permissions.map((p) => (
            <div key={p.id} className="flex items-start justify-between gap-4 px-5 py-3">
              <div className="min-w-0">
                <div className="text-sm font-medium">{p.id === 'shortcut' && app.shortcut ? `${p.label} (${app.shortcut})` : p.label}</div>
                <p className="text-xs text-muted-foreground">{p.description}</p>
              </div>
              <Switch checked={granted.has(p.id)} disabled={busy} onCheckedChange={(on) => void toggle(p.id, on)} aria-label={p.label} />
            </div>
          ))}
      </Card>
    </Section>
  )
}

function Permissions({
  plugin,
  catalog,
  onChange
}: {
  plugin: PluginInfo
  catalog: PermissionInfo[]
  onChange: (grants: PluginPermission[]) => void
}) {
  const info = (id: PluginPermission): PermissionInfo | undefined => catalog.find((p) => p.id === id)
  const granted = new Set(plugin.granted)
  if (plugin.permissions.length === 0) {
    return <Card className="px-5 py-4 text-sm text-muted-foreground">This plugin needs no permissions. It can only use its own data folder.</Card>
  }
  return (
    <Card className="gap-0 divide-y py-0">
      {plugin.permissions.map((id) => {
        const p = info(id)
        const blocked = plugin.blocked.includes(id)
        return (
          <div key={id} className="flex items-start justify-between gap-4 px-5 py-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                {p?.label ?? id}
                {p && p.risk === 'high' && <Badge variant="destructive">high risk</Badge>}
                {!p?.enforced && p && <Badge variant="outline">not enforced</Badge>}
              </div>
              <p className="text-xs text-muted-foreground">{p?.description}</p>
              {blocked && !granted.has(id) && (
                <p className="mt-1 flex items-center gap-1 text-xs text-warning">
                  <ShieldAlert className="size-3.5" /> The plugin recently tried to use this and was blocked.
                </p>
              )}
            </div>
            {plugin.legacy ? (
              <Badge variant={granted.has(id) ? 'secondary' : 'outline'}>{granted.has(id) ? 'Allowed' : 'Not allowed'}</Badge>
            ) : (
              <Switch
                checked={granted.has(id)}
                disabled={plugin.state === 'needs-consent'}
                onCheckedChange={(on) => onChange(plugin.permissions.filter((x) => (x === id ? on : granted.has(x))))}
                aria-label={p?.label ?? id}
              />
            )}
          </div>
        )
      })}
      {/* Permissions the sandbox blocked that the plugin never asked for: a manifest bug worth surfacing. */}
      {plugin.blocked
        .filter((id) => !plugin.permissions.includes(id))
        .map((id) => (
          <div key={id} className="flex items-center gap-2 px-5 py-3 text-xs text-warning">
            <ShieldAlert className="size-3.5" /> Tried to use “{info(id)?.label ?? id}”, which it doesn't request in plugin.json.
          </div>
        ))}
    </Card>
  )
}

/** What went wrong lately, and a way to have Llama Run fix it (it reads these, proposes a change, and you review the diff). */
function Failures({ plugin }: { plugin: PluginInfo }) {
  const [health, setHealth] = useState<PluginHealth | null>(null)
  useEffect(() => void api.plugins.health(plugin.id).then(setHealth), [plugin.id, plugin.failures])
  const events = (health?.version === plugin.version ? health.events : []).slice(-8).reverse()
  if (!events.length) return null
  const fix = async (): Promise<void> => {
    try {
      const chatId = await api.chats.send(null, `The ${plugin.name} plugin keeps failing. Find out why from its failures and code, and propose a fix.`)
      await api.app.openChat(chatId)
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }
  return (
    <Section title="Recent failures" description="Crashes, failed loads, and hooks or tools that threw, for this version.">
      <Card className="gap-0 py-2">
        {events.map((e) => (
          <div key={`${e.at}-${e.message}`} className="flex gap-4 px-5 py-1.5 text-xs">
            <span className="w-32 shrink-0 text-muted-foreground">{new Date(e.at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}</span>
            <span className="w-12 shrink-0 text-muted-foreground">{e.kind}</span>
            <span className="min-w-0 break-words" data-selectable>
              {e.message}
            </span>
          </div>
        ))}
        {!plugin.linked && (
          <div className="px-5 pt-2 pb-1">
            <Button size="sm" variant="outline" onClick={() => void fix()}>
              <Sparkles /> Fix with Llama Run
            </Button>
          </div>
        )}
      </Card>
    </Section>
  )
}

const when = (at: number): string => new Date(at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })

/**
 * What Llama Run changed in this plugin (each with Undo while the version before it is kept),
 * fixes that wait for you, and the switch that lets it change the plugin at all.
 */
function SelfRepair({ plugin, onChanged }: { plugin: PluginInfo; onChanged: (list: PluginInfo[]) => void }) {
  const [state, setState] = useState<PluginRepairState | null>(null)
  const [kept, setKept] = useState<string[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  useEffect(() => {
    void api.plugins.repairs(plugin.id).then(setState)
    void api.plugins.versions(plugin.id).then((v) => setKept(v.map((x) => x.version)))
  }, [plugin.id, plugin.version])
  if (!state || (!state.eligible && !state.changes.length)) return null
  const upgrade = (pkg: string): Promise<void> =>
    act(`up-${pkg}`, async () => {
      setState(await api.plugins.upgradeNow(plugin.id, pkg))
      onChanged(await api.plugins.list())
    })
  const act = async (key: string, fn: () => Promise<void>): Promise<void> => {
    setBusy(key)
    try {
      await fn()
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(null)
    }
  }
  const undo = (version: string): Promise<void> =>
    act(`undo-${version}`, async () => {
      onChanged(await api.plugins.undoChange(plugin.id, version))
      setState(await api.plugins.repairs(plugin.id))
    })
  const apply = (fixId: string): Promise<void> =>
    act(fixId, async () => {
      setState(await api.plugins.applyFix(plugin.id, fixId))
      onChanged(await api.plugins.list())
    })
  const latest = state.changes.find((c) => !c.undone && !c.note && !c.setting)?.version
  const latestSetting = (key: string) => state.changes.find((c) => c.setting?.key === key && !c.undone)
  return (
    <>
      {state.eligible && (
        <Card className="flex-row items-center gap-3 px-5 py-3">
          <Wand2 className="size-4 text-muted-foreground" />
          <div className="flex-1 text-sm">
            Let Llama Run improve this plugin
            <p className="text-xs text-muted-foreground">It fixes failures by itself and tells you in chat. Anything that reaches somewhere new waits below for you.</p>
          </div>
          <Switch
            checked={state.enabled}
            onCheckedChange={(on) => void act('switch', async () => setState(await api.plugins.setRepairEnabled(plugin.id, on)))}
            aria-label="Let Llama Run improve this plugin"
          />
        </Card>
      )}

      {state.eligible && state.enabled && (
        <Card className="flex-row items-center gap-3 px-5 py-3">
          <HardDrive className="size-4 text-muted-foreground" />
          <div className="flex-1 text-sm">
            Keep this plugin on this computer
            <p className="text-xs text-muted-foreground">Its fixes and rebuilds run on a local model only, even when a cloud model is selected. With no local model installed, they wait.</p>
          </div>
          <Switch
            checked={state.local}
            onCheckedChange={(on) => void act('local', async () => setState(await api.plugins.setRepairLocal(plugin.id, on)))}
            aria-label="Keep this plugin on this computer"
          />
        </Card>
      )}

      {state.fixes.length > 0 && (
        <Section title="Fix" description="Fixes Llama Run wrote that need your OK first.">
          <Card className="gap-0 divide-y py-0">
            {state.fixes.map((f) => (
              <div key={f.id} className="px-5 py-2.5 text-sm">
                <div className="flex items-center gap-3">
                  <button type="button" className="flex flex-1 items-center gap-2 text-left" onClick={() => setOpen(open === f.id ? null : f.id)}>
                    <ChevronDown className={`size-4 text-muted-foreground transition-transform ${open === f.id ? '' : '-rotate-90'}`} />
                    <span className="flex-1">
                      {f.what}
                      <span className="block text-xs text-muted-foreground">{f.reasons.join(' · ')}</span>
                    </span>
                  </button>
                  <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void act(`x-${f.id}`, async () => setState(await api.plugins.dismissFix(plugin.id, f.id)))}>
                    Dismiss
                  </Button>
                  <Button size="sm" variant="outline" disabled={!!busy} onClick={() => void apply(f.id)}>
                    {busy === f.id && <LoaderCircle className="animate-spin" />} Apply
                  </Button>
                </div>
                {open === f.id && (
                  <pre className="mt-2 max-h-72 overflow-auto rounded-md bg-muted p-2 text-2xs" data-selectable>
                    {f.diff}
                  </pre>
                )}
              </div>
            ))}
          </Card>
        </Section>
      )}

      {(state.changes.length > 0 || state.upgrades.length > 0) && (
        <Section title="Changes" description="What Llama Run changed in this plugin.">
          <Card className="gap-0 divide-y py-0">
            {state.upgrades.map((u) => (
              <div key={u.package} className="flex items-center gap-3 px-5 py-2.5 text-sm">
                <RefreshCw className="size-4 text-muted-foreground" />
                <span className="flex-1">
                  A fix for {plugin.name} is {Math.max(0, Math.floor((Date.now() - u.releasedAt) / 86_400_000))} days old
                  <span className="block text-xs text-muted-foreground">
                    {u.package} {u.from} → {u.to}
                  </span>
                </span>
                <Button size="sm" variant="outline" disabled={!!busy} onClick={() => void upgrade(u.package)}>
                  {busy === `up-${u.package}` && <LoaderCircle className="animate-spin" />} Update now
                </Button>
              </div>
            ))}
            {state.changes.map((c) => (
              <div key={`${c.version}-${c.at}`} className="flex items-center gap-3 px-5 py-2.5 text-sm">
                <History className="size-4 text-muted-foreground" />
                <span className="flex-1">
                  <span className={c.undone && !c.note ? 'line-through' : ''}>{c.what}</span>
                  <span className="block text-xs text-muted-foreground">
                    {when(c.at)}
                    {c.setting || c.note ? '' : ` · ${c.previous} → ${c.version}`}
                    {c.note
                      ? ''
                      : c.undone === 'recurred'
                        ? ' · put back: the failure came back'
                        : c.undone === 'reach'
                          ? ' · put back: it reached somewhere new'
                          : c.undone === 'update'
                            ? ' · not carried over by the update'
                            : c.undone
                              ? ' · undone'
                              : c.by === 'auto'
                                ? ' · by itself'
                                : ''}
                  </span>
                </span>
                {!c.undone && !c.note && (c.setting ? latestSetting(c.setting.key) === c : c.version === latest && c.version === plugin.version && kept.includes(c.previous)) && (
                  <Button size="sm" variant="outline" disabled={!!busy} onClick={() => void undo(c.version)}>
                    {busy === `undo-${c.version}` && <LoaderCircle className="animate-spin" />} Undo
                  </Button>
                )}
              </div>
            ))}
          </Card>
        </Section>
      )}
    </>
  )
}

/** Versions kept when another replaced this one: going back is one click. */
function EarlierVersions({ plugin, onRestored }: { plugin: PluginInfo; onRestored: (list: PluginInfo[]) => void }) {
  const [versions, setVersions] = useState<PluginVersionInfo[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  useEffect(() => void api.plugins.versions(plugin.id).then(setVersions), [plugin.id, plugin.version])
  const shown = versions.filter((v) => v.version !== plugin.version)
  if (plugin.linked || !shown.length) return null
  const restore = async (version: string): Promise<void> => {
    setBusy(version)
    try {
      onRestored(await api.plugins.rollback(plugin.id, version))
      toast.success(`${plugin.name} is back on ${version}`)
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(null)
    }
  }
  return (
    <Section title="Earlier versions" description="Kept when an update or an improvement replaced them.">
      <Card className="gap-0 divide-y py-0">
        {shown.map((v) => (
          <div key={v.version} className="flex items-center gap-3 px-5 py-2.5 text-sm">
            <History className="size-4 text-muted-foreground" />
            <span className="flex-1">
              {v.version} <span className="text-xs text-muted-foreground">· kept {new Date(v.savedAt).toLocaleDateString()}</span>
            </span>
            <Button size="sm" variant="outline" disabled={!!busy} onClick={() => void restore(v.version)}>
              {busy === v.version && <LoaderCircle className="animate-spin" />} Go back to this
            </Button>
          </div>
        ))}
      </Card>
    </Section>
  )
}

function Facts({ plugin }: { plugin: PluginInfo }) {
  const rows: [string, React.ReactNode][] = [
    ['Module', <code key="m">{plugin.module || '—'}</code>],
    ['SDK', plugin.sdkVersion || '—'],
    ['Folder', <span key="f" className="break-all">{plugin.folder}</span>]
  ]
  const deps = Object.entries(plugin.dependencies)
  if (deps.length) rows.push(['Depends on', deps.map(([m, v]) => `${m} ${v}`).join(', ')])
  if (plugin.tools?.length) rows.push(['Tools for your models', plugin.tools.join(', ')])
  if (plugin.services.length) rows.push(['Offers to other plugins', plugin.services.join(', ')])
  if (plugin.subscriptions.length) rows.push(['Listens to', plugin.subscriptions.join(', ')])
  if (plugin.hooks.length) rows.push(['Chat hooks', plugin.hooks.map((h) => h.replace(/_/g, ' ')).join(', ')])
  if (plugin.panels.length) rows.push(['Panels', plugin.panels.join(', ')])
  return (
    <Card className="gap-0 py-2">
      {rows.map(([k, v]) => (
        <div key={k} className="flex gap-4 px-5 py-1.5 text-xs">
          <span className="w-44 shrink-0 text-muted-foreground">{k}</span>
          <span className="min-w-0" data-selectable>
            {v}
          </span>
        </div>
      ))}
    </Card>
  )
}

export function PluginDetailsPage() {
  const { id = '' } = useParams()
  const navigate = useNavigate()
  const [plugin, setPlugin] = useState<PluginInfo | null | undefined>(undefined)
  const [catalog, setCatalog] = useState<PermissionInfo[]>([])
  const [consent, setConsent] = useState<ConsentRequest | null>(null)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [busy, setBusy] = useState(false)

  const pick = useCallback((list: PluginInfo[]) => setPlugin(list.find((p) => p.id === id) ?? null), [id])
  useEffect(() => {
    void api.plugins.list().then(pick)
    void api.plugins.permissionCatalog().then(setCatalog)
  }, [pick])
  useIpcEvent('plugins:changed', pick)

  const run = async (fn: () => Promise<PluginInfo[] | void>, success?: string): Promise<void> => {
    setBusy(true)
    try {
      const list = await fn()
      if (list) pick(list)
      if (success) toast.success(success)
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  if (plugin === undefined) return null
  if (plugin === null) {
    return (
      <Page>
        <Button variant="ghost" className="w-fit" onClick={() => navigate('/plugins')}>
          <ArrowLeft /> Plugins
        </Button>
        <p className="text-sm text-muted-foreground">This plugin isn't installed any more.</p>
      </Page>
    )
  }

  const review = (): void =>
    setConsent({
      title: `Allow ${plugin.name}?`,
      name: plugin.name,
      author: plugin.author,
      version: plugin.version,
      permissions: plugin.permissions.map((p) => catalog.find((c) => c.id === p)!).filter(Boolean),
      confirmLabel: 'Allow and start'
    })

  return (
    <Page>
      <Button variant="ghost" size="sm" className="-ms-2 w-fit text-muted-foreground" onClick={() => navigate('/plugins')}>
        <ArrowLeft /> Plugins
      </Button>

      <div className="flex items-start gap-4">
        <div className="flex size-12 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-accent">
          {plugin.icon ? <img src={plugin.icon} alt="" className="size-full object-cover" /> : <Blocks className="size-6" />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-semibold tracking-tight">{plugin.name}</h1>
            <StateBadge plugin={plugin} />
            <Badge variant="outline" title="Plugins are Python programs on your computer. The permissions below stop accidents and show what a plugin does; they don't contain a plugin written to get around them.">
              Full access
            </Badge>
          </div>
          <div className="text-xs text-muted-foreground">
            {plugin.author || 'Unknown author'} · {plugin.version}
            {plugin.linked && ' · linked for development'}
          </div>
          {plugin.description && <p className="mt-1 text-sm text-muted-foreground">{plugin.description}</p>}
        </div>
        <div className="flex items-center gap-2">
          {plugin.state !== 'needs-consent' && (
            <Switch checked={plugin.enabled} disabled={busy || !plugin.module} onCheckedChange={(on) => void run(() => api.plugins.setEnabled(plugin.id, on))} aria-label="Enabled" />
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" aria-label="More">
                <MoreHorizontal />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              {plugin.actions.length > 0 && <DropdownMenuLabel>Actions</DropdownMenuLabel>}
              {plugin.actions.map((action) => (
                <DropdownMenuItem key={action} disabled={!plugin.loaded} onSelect={() => void run(() => api.plugins.runAction(plugin.id, action))}>
                  <Play /> {action}
                </DropdownMenuItem>
              ))}
              <DropdownMenuItem onSelect={() => void run(() => api.plugins.reload(plugin.id), `${plugin.name} reloaded`)}>
                <RefreshCw /> Reload Plugin
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void api.plugins.openDataFolder(plugin.id)}>
                <FolderOpen /> Open Data Folder
              </DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onSelect={() => setConfirmRemove(true)}>
                <Trash2 /> {plugin.linked ? 'Unlink Plugin' : 'Delete Plugin'}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {plugin.state === 'needs-consent' && (
        <Card className="flex-row items-center gap-3 border-warning/40 px-5 py-4">
          <ShieldAlert className="size-5 shrink-0 text-warning" />
          <div className="flex-1 text-sm">
            <div className="font-medium">Waiting for your approval</div>
            <div className="text-xs text-muted-foreground">Review what this plugin can do before it starts.</div>
          </div>
          <Button onClick={review}>Review</Button>
        </Card>
      )}
      {(plugin.state === 'error' || plugin.state === 'crashed') && plugin.error && (
        <Card className="border-destructive/40 px-5 py-4">
          <div className="text-sm font-medium text-destructive">{plugin.state === 'crashed' ? 'Crashed' : 'Couldn’t start'}</div>
          <pre className="mt-1 max-h-48 overflow-auto text-xs whitespace-pre-wrap text-muted-foreground" data-selectable>
            {plugin.error}
          </pre>
        </Card>
      )}

      {plugin.actions.length > 0 && plugin.loaded && (
        <div className="flex flex-wrap gap-2">
          {plugin.actions.map((action) => (
            <Button key={action} variant="outline" size="sm" onClick={() => void run(() => api.plugins.runAction(plugin.id, action))}>
              <Play /> {action}
            </Button>
          ))}
        </div>
      )}

      <AppSection plugin={plugin} onChanged={pick} />

      <Section title="Settings">
        <SettingsForm plugin={plugin} />
      </Section>

      <Section title="Permissions" description="Turning one off restarts the plugin.">
        <Permissions plugin={plugin} catalog={catalog} onChange={(grants) => void run(() => api.plugins.setGrants(plugin.id, grants))} />
      </Section>

      <SelfRepair plugin={plugin} onChanged={pick} />

      <Failures plugin={plugin} />

      <Section title="Details">
        <Facts plugin={plugin} />
      </Section>

      <EarlierVersions plugin={plugin} onRestored={pick} />

      <PermissionConsentDialog
        request={consent}
        busy={busy}
        onCancel={() => setConsent(null)}
        onConfirm={(grants) => {
          setConsent(null)
          void run(() => api.plugins.setGrants(plugin.id, grants), `${plugin.name} allowed`)
        }}
      />

      <AlertDialog open={confirmRemove} onOpenChange={setConfirmRemove}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{plugin.linked ? 'Unlink plugin?' : 'Remove plugin?'}</AlertDialogTitle>
            <AlertDialogDescription>
              {plugin.linked
                ? `${plugin.name} will stop and be removed from Llama Run. Its source folder is left alone.`
                : `${plugin.name} will be unloaded and its folder deleted. Its saved data and settings are kept, so reinstalling restores them.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() =>
                void run(async () => {
                  await api.plugins.remove(plugin.id)
                  navigate('/plugins')
                }, `${plugin.name} removed`)
              }
            >
              {plugin.linked ? 'Unlink' : 'Remove'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Page>
  )
}
