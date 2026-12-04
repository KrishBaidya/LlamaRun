import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { Boxes, Download, ExternalLink, Heart, LoaderCircle, LogIn, RefreshCw, RotateCcw, Save, Sparkles } from 'lucide-react'
import { toast } from 'sonner'
import type { Settings, UpdateStatus, UserProfile } from '@shared/types'
import { findModel, useModelCatalog } from '@/components/chat/ModelPicker'
import { CapabilityIcons, ProviderIcon, modelSummary } from '@/components/models/model-meta'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { Slider } from '@/components/ui/slider'
import { Switch } from '@/components/ui/switch'
import { api, useIpcEvent, useProfile, useSettings } from '@/hooks/use-llamarun'
import { cn, errorMessage } from '@/lib/utils'
import { Page, PageHeader, SettingRow } from '../components'
import { HotkeyRecorder, prettyAccelerator } from '../HotkeyRecorder'
import { SyncCard } from '../SyncCard'

type Draft = Pick<
  Settings,
  | 'appOpacity'
  | 'startupEnabled'
  | 'hotkey'
  | 'windowWidthPct'
  | 'windowHeightPct'
  | 'overlayNewChatAfterMinutes'
  | 'autoCompact'
  | 'autoCompactPercent'
  | 'telemetryEnabled'
  | 'notifyWhenDone'
>

const OVERLAY_TIMEOUTS: [number, string][] = [
  [5, 'After 5 minutes'],
  [15, 'After 15 minutes'],
  [30, 'After 30 minutes'],
  [60, 'After 1 hour'],
  [0, 'Never (always continue)']
]

function pick(s: Settings): Draft {
  const { appOpacity, startupEnabled, hotkey, windowWidthPct, windowHeightPct, overlayNewChatAfterMinutes } = s
  return {
    appOpacity,
    startupEnabled,
    hotkey,
    windowWidthPct,
    windowHeightPct,
    overlayNewChatAfterMinutes,
    autoCompact: s.autoCompact !== false,
    autoCompactPercent: s.autoCompactPercent ?? 80,
    telemetryEnabled: s.telemetryEnabled !== false,
    notifyWhenDone: s.notifyWhenDone !== false
  }
}

function shortDate(iso: string | null | undefined): string | null {
  if (!iso) return null
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
}

/** One line under the plan badge: what happens next with the subscription. */
function planNote(plan: NonNullable<UserProfile['plan']>): string | null {
  const end = shortDate(plan.currentPeriodEnd)
  if (plan.tier === 'free') return plan.status === 'pending' ? 'Your Pro subscription is being activated.' : null
  switch (plan.status) {
    case 'cancelled':
      return end ? `Cancels on ${end}` : 'Cancelled'
    case 'halted':
      return 'Payment failed. Update your payment method to keep Pro.'
    case 'pending':
      return 'Activating…'
    default:
      return end ? `Renews on ${end}` : null
  }
}

function AccountCard({ profile }: { profile: UserProfile }) {
  useEffect(() => {
    // Re-read the account if the cached copy is more than a few minutes old (cloud replies refresh it too).
    if (profile.signedIn) void api.account.refresh()
  }, [profile.signedIn])

  if (!profile.signedIn) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Account</CardTitle>
          <CardDescription>
            Sign in to use cloud models like Gemini and OpenAI. The free plan includes 200 cloud model requests a month.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button onClick={() => void api.auth.signIn()}>
            <LogIn /> Sign In
          </Button>
        </CardContent>
      </Card>
    )
  }

  const { plan, usage } = profile
  const pro = plan?.tier === 'pro'
  const note = plan ? planNote(plan) : null
  const pct = usage && usage.limit > 0 ? Math.min(100, (usage.used / usage.limit) * 100) : 0
  const resets = shortDate(usage?.periodEnd)

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          Plan
          {plan && (
            <Badge variant={pro ? 'default' : 'secondary'}>
              {pro && <Sparkles />}
              {pro ? 'Pro' : 'Free'}
            </Badge>
          )}
        </CardTitle>
        <CardDescription>
          {note ?? (pro ? 'Thanks for supporting LlamaRun.' : 'Cloud models run through your LlamaRun account.')}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {usage ? (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-baseline justify-between gap-3 text-xs">
              <span className="font-medium">Cloud model requests this month</span>
              <span className="text-muted-foreground tabular-nums">
                {usage.used.toLocaleString()} / {usage.limit.toLocaleString()}
              </span>
            </div>
            <div
              className="relative h-1.5 overflow-hidden rounded-full bg-muted"
              role="progressbar"
              aria-label="Cloud model requests used"
              aria-valuemin={0}
              aria-valuemax={usage.limit}
              aria-valuenow={usage.used}
            >
              <div
                className={cn('h-full rounded-full transition-[width]', pct >= 90 ? 'bg-destructive' : 'bg-primary')}
                style={{ width: `${pct}%` }}
              />
            </div>
            {resets && <div className="text-2xs text-muted-foreground">Resets {resets}</div>}
          </div>
        ) : (
          !plan && <p className="text-xs text-muted-foreground">Plan details aren’t available from this server.</p>
        )}
        {plan && (
          <div className="flex flex-wrap gap-2">
            {pro ? (
              <Button variant="outline" onClick={() => void api.account.openAccount()}>
                <ExternalLink /> Manage subscription
              </Button>
            ) : (
              <Button onClick={() => void api.account.openUpgrade()}>
                <Sparkles /> Upgrade to Pro
              </Button>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  )
}

export function HomePage() {
  const [settings, update] = useSettings()
  const [draft, setDraft] = useState<Draft | null>(null)
  const catalog = useModelCatalog()
  const navigate = useNavigate()
  const profile = useProfile()
  const [activeHotkey, setActiveHotkey] = useState<string | null | undefined>(undefined)

  useEffect(() => {
    void api.settings.hotkeyStatus().then((s) => setActiveHotkey(s.active))
  }, [settings])
  useEffect(() => {
    if (settings && !draft) setDraft(pick(settings))
  }, [settings, draft])

  const dirty = useMemo(
    () => !!settings && !!draft && JSON.stringify(pick(settings)) !== JSON.stringify(draft),
    [settings, draft]
  )

  if (!draft || !settings) return null
  const set = <K extends keyof Draft>(key: K, value: Draft[K]): void => setDraft({ ...draft, [key]: value })

  const save = async (): Promise<void> => {
    try {
      const next = await update(draft)
      setDraft(pick(next))
      const status = await api.settings.hotkeyStatus()
      if (status.active !== status.requested) {
        toast.warning(
          status.active
            ? `${status.requested} is taken; using ${status.active} instead.`
            : `Could not register ${status.requested}. Try another shortcut.`
        )
      } else toast.success('Settings saved')
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }

  const reset = async (): Promise<void> => {
    const next = await api.settings.reset()
    setDraft(pick(next))
    toast.success('Settings reset to defaults')
  }

  const current = findModel(catalog, settings.selectedModel)

  return (
    <Page>
      <PageHeader
        title="General"
        description="Default model, shortcut, and how Llama Run looks and starts."
        actions={
          <>
            <Button variant="outline" onClick={() => void reset()}>
              <RotateCcw /> Reset to Defaults
            </Button>
            <Button onClick={() => void save()} disabled={!dirty}>
              <Save /> Save Settings
            </Button>
          </>
        }
      />

      {profile && <AccountCard profile={profile} />}
      {profile?.signedIn && <SyncCard />}

      <Card>
        <CardHeader>
          <CardTitle>Default model</CardTitle>
          <CardDescription>Used for new chats. Cloud models run through your LlamaRun account; Ollama models run locally.</CardDescription>
        </CardHeader>
        <CardContent className="flex items-center gap-3">
          {current ? (
            <>
              <ProviderIcon provider={current.provider} className="size-10" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-sm font-medium">{current.name}</span>
                  <CapabilityIcons capabilities={current.capabilities} />
                </div>
                <div className="truncate text-xs text-muted-foreground">{modelSummary(current) || current.id}</div>
              </div>
            </>
          ) : (
            <div className="min-w-0 flex-1 text-sm text-muted-foreground">
              {settings.selectedModel
                ? catalog
                  ? `${settings.selectedModel} isn’t available right now.`
                  : settings.selectedModel
                : 'No default model selected.'}
            </div>
          )}
          <Button variant="outline" onClick={() => void navigate('/models')}>
            <Boxes /> Browse models
          </Button>
        </CardContent>
      </Card>

      <Card className="gap-0">
        <CardHeader className="pb-2">
          <CardTitle>Appearance &amp; Behavior</CardTitle>
        </CardHeader>
        <CardContent>
          <SettingRow
            title="Global shortcut"
            description={
              activeHotkey !== undefined && settings.hotkey !== activeHotkey ? (
                <span className="text-warning">
                  {activeHotkey
                    ? `${prettyAccelerator(settings.hotkey).join('+')} is used by another app, so ${prettyAccelerator(activeHotkey).join('+')} is active instead.`
                    : 'This shortcut could not be registered. Choose another one.'}
                </span>
              ) : (
                'Shows or hides the Llama Run overlay from anywhere.'
              )
            }
          >
            <HotkeyRecorder value={draft.hotkey} onChange={(v) => set('hotkey', v)} />
          </SettingRow>
          <Separator />
          <SettingRow
            title="Overlay conversation"
            description="The overlay continues your last chat. Start a fresh one after this much inactivity."
          >
            <Select
              value={String(draft.overlayNewChatAfterMinutes)}
              onValueChange={(v) => set('overlayNewChatAfterMinutes', Number(v))}
            >
              <SelectTrigger className="w-48">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {OVERLAY_TIMEOUTS.map(([v, label]) => (
                  <SelectItem key={v} value={String(v)}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>
          <Separator />
          <SettingRow title="Tinted glass" description="Plum-tinted glass instead of the neutral grey. Only the colours change, in every window, straight away.">
            <Switch checked={settings?.tintedGlass === true} onCheckedChange={(v) => void update({ tintedGlass: v })} />
          </SettingRow>
          <Separator />
          <SettingRow title="Animation Opacity" description="Strength of the glow shown while a response is generating in the hotkey overlay.">
            <Slider
              className="w-48"
              min={0}
              max={100}
              step={1}
              value={[draft.appOpacity]}
              onValueChange={([v]) => set('appOpacity', v)}
            />
            <span className="w-10 text-right text-sm tabular-nums">{draft.appOpacity}%</span>
          </SettingRow>
          <Separator />
          <SettingRow title="Overlay size" description="Width, and how tall it can grow while answering, as a percentage of the screen.">
            <div className="flex flex-col gap-3">
              {(['windowWidthPct', 'windowHeightPct'] as const).map((key) => (
                <div key={key} className="flex items-center gap-3">
                  <span className="w-16 text-xs text-muted-foreground">{key === 'windowWidthPct' ? 'Width' : 'Max height'}</span>
                  <Slider className="w-36" min={25} max={90} step={1} value={[draft[key]]} onValueChange={([v]) => set(key, v)} />
                  <span className="w-10 text-right text-sm tabular-nums">{draft[key]}%</span>
                </div>
              ))}
            </div>
          </SettingRow>
          <Separator />
          <SettingRow
            title="Notify me when a task finishes"
            description="While you're in another app: a notification when a reply that used tools finishes, or when a chat needs your OK."
          >
            <Switch checked={draft.notifyWhenDone} onCheckedChange={(v) => set('notifyWhenDone', v)} />
          </SettingRow>
          <Separator />
          <div className="flex items-center gap-3 py-4">
            <Checkbox
              id="startup"
              checked={draft.startupEnabled}
              onCheckedChange={(v) => set('startupEnabled', v === true)}
            />
            <Label htmlFor="startup">Launch Llama Run automatically when {window.llamarun.platform === 'darwin' ? 'you log in' : 'Windows starts'}</Label>
          </div>
        </CardContent>
      </Card>

      <Card className="gap-0">
        <CardHeader className="pb-2">
          <CardTitle>Long conversations</CardTitle>
          <CardDescription>
            Like Claude, Llama Run summarises older messages when a chat nears its model's context window (or 120K tokens, whichever comes first), so long chats keep
            working. Each model has its own window; set per-model overrides on the Models page. Type <code>/compact</code> in a
            chat to do it now.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <SettingRow title="Auto-compact" description="Summarise older messages automatically when the conversation gets close to the limit.">
            <Switch checked={draft.autoCompact} onCheckedChange={(v) => set('autoCompact', v)} />
          </SettingRow>
          <Separator />
          <SettingRow title="Compact at" description="How full the model's context window gets before compacting (models can override this).">
            <Slider
              className="w-48"
              min={50}
              max={95}
              step={5}
              disabled={!draft.autoCompact}
              value={[draft.autoCompactPercent]}
              onValueChange={([v]) => set('autoCompactPercent', v)}
            />
            <span className="w-10 text-right text-sm tabular-nums">{draft.autoCompactPercent}%</span>
          </SettingRow>
        </CardContent>
      </Card>

      <Card className="gap-0">
        <CardHeader className="pb-2">
          <CardTitle>Privacy</CardTitle>
        </CardHeader>
        <CardContent>
          <SettingRow
            title="Share anonymous usage data"
            description="Counts which features are used and how replies perform, to help improve Llama Run. Never your messages, replies, files or memories."
          >
            <Switch checked={draft.telemetryEnabled} onCheckedChange={(v) => set('telemetryEnabled', v)} />
          </SettingRow>
        </CardContent>
      </Card>

      <UpdatesCard />

      <footer className="flex items-center justify-center gap-1.5 pt-2 text-sm text-muted-foreground">
        Made with <Heart aria-label="love" className="size-4 animate-pulse fill-primary text-primary" /> by
        <button className="text-primary hover:underline" onClick={() => void api.app.openExternal('https://github.com/krishbaidya')}>
          Krish Baidya
        </button>
      </footer>
    </Page>
  )
}

/** The running version and app updates: checked in the background, installed when you restart. */
function UpdatesCard() {
  const [status, setStatus] = useState<UpdateStatus | null>(null)
  useEffect(() => void api.updates.status().then(setStatus), [])
  useIpcEvent('updates:changed', setStatus)
  if (!status) return null
  const note =
    status.state === 'unsupported'
      ? 'A development build: it doesn’t update itself.'
      : status.state === 'checking'
        ? 'Looking for a new version…'
        : status.state === 'downloading'
          ? `Downloading ${status.available ?? 'the new version'}${status.progress ? ` · ${status.progress}%` : ''}`
          : status.state === 'ready'
            ? `Version ${status.available} is ready. It installs when you restart (or next time you quit).`
            : status.state === 'error'
              ? `Couldn’t check for updates: ${status.error ?? 'unknown error'}`
              : status.checkedAt
                ? 'You have the latest version.'
                : 'Updates download in the background and install when you restart.'
  return (
    <Card className="gap-0">
      <CardHeader className="pb-2">
        <CardTitle>Updates</CardTitle>
      </CardHeader>
      <CardContent>
        <SettingRow title={`Llama Run ${status.version}`} description={note}>
          {status.state === 'ready' ? (
            <Button onClick={() => void api.updates.install()}>
              <Download /> Restart to update
            </Button>
          ) : status.state === 'unsupported' ? null : (
            <Button variant="outline" disabled={status.state === 'checking' || status.state === 'downloading'} onClick={() => void api.updates.check().then(setStatus)}>
              {status.state === 'checking' || status.state === 'downloading' ? <LoaderCircle className="animate-spin" /> : <RefreshCw />}
              Check for updates
            </Button>
          )}
        </SettingRow>
      </CardContent>
    </Card>
  )
}
