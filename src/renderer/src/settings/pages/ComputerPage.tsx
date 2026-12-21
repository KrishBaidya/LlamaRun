import { useState } from 'react'
import { Ban, MousePointerClick, Plus, ShieldCheck, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { useSettings } from '@/hooks/use-llamarun'
import { EmptyState, Page, PageHeader, SettingRow } from '../components'

/** "notepad.exe", "Notepad" -> "notepad", the way the main process matches apps. */
const appKey = (app: string): string =>
  app
    .trim()
    .toLowerCase()
    .replace(/\.exe$/, '')

function AppList({ apps, onRemove, empty }: { apps: string[]; onRemove: (app: string) => void; empty: string }) {
  if (!apps.length) return <div className="py-2 text-2xs text-muted-foreground">{empty}</div>
  return (
    <div className="flex flex-wrap gap-1.5 py-1">
      {apps.map((app) => (
        <Badge key={app} variant="secondary" className="gap-1 pr-1 font-normal">
          {app}
          <button type="button" className="rounded-sm opacity-60 hover:opacity-100" aria-label={`Remove ${app}`} onClick={() => onRemove(app)}>
            <X className="size-3" />
          </button>
        </Badge>
      ))}
    </div>
  )
}

/** Computer use: the AI operates apps on this PC through Cua Driver. */
export function ComputerPage() {
  const [settings, update] = useSettings()
  const [blockDraft, setBlockDraft] = useState('')
  const on = settings?.computerUse === true
  const allowed = settings?.computerAllowedApps ?? []
  const blocked = settings?.computerBlockedApps ?? []

  const block = (): void => {
    const key = appKey(blockDraft)
    if (!key) return
    if (!blocked.includes(key)) void update({ computerBlockedApps: [...blocked, key] })
    setBlockDraft('')
  }

  return (
    <Page>
      <PageHeader
        title="Computer use"
        description="The AI can open apps, click and type on this PC, in the background."
      />
      <Card>
        <CardContent className="divide-y py-0">
          <SettingRow
            title="Let the AI use this computer"
            description="Only in messages you type. It asks before each app."
          >
            <Switch checked={on} onCheckedChange={(v) => void update({ computerUse: v })} />
          </SettingRow>
          <SettingRow
            title="Send screenshots to the model"
            description="Slower, but works in more apps."
          >
            <Switch
              checked={settings?.computerScreenshots !== false}
              disabled={!on}
              onCheckedChange={(v) => void update({ computerScreenshots: v })}
            />
          </SettingRow>
          <SettingRow title="Stop it" description="Ctrl+Alt+Esc, or click the card at the top.">
            <kbd className="rounded border px-1.5 py-0.5 font-mono text-2xs">Ctrl+Alt+Esc</kbd>
          </SettingRow>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ShieldCheck className="size-4" /> Always allowed
          </CardTitle>
          <CardDescription>The AI uses these without asking.</CardDescription>
        </CardHeader>
        <CardContent>
          <AppList
            apps={allowed}
            empty="None yet. The AI asks before it controls an app."
            onRemove={(app) => void update({ computerAllowedApps: allowed.filter((a) => a !== app) })}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Ban className="size-4" /> Never control
          </CardTitle>
          <CardDescription>The AI never touches these apps.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <div className="flex gap-2">
            <Input
              value={blockDraft}
              placeholder="App name, e.g. KeePass or 1Password"
              onChange={(e) => setBlockDraft(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && block()}
            />
            <Button onClick={block} disabled={!blockDraft.trim()}>
              <Plus /> Add
            </Button>
          </div>
          {blocked.length ? (
            <AppList apps={blocked} empty="" onRemove={(app) => void update({ computerBlockedApps: blocked.filter((a) => a !== app) })} />
          ) : (
            <EmptyState icon={<MousePointerClick />} title="No blocked apps">
              Add apps the AI should never open or control.
            </EmptyState>
          )}
        </CardContent>
      </Card>
    </Page>
  )
}
