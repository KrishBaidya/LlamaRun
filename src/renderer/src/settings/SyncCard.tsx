import { useEffect, useState } from 'react'
import { KeyRound, LoaderCircle, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import type { SyncKind, SyncStatus } from '@shared/types'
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
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { api, useIpcEvent } from '@/hooks/use-llamarun'
import { errorMessage } from '@/lib/utils'
import { SettingRow } from './components'

const KINDS: { kind: SyncKind; title: string; description: string }[] = [
  { kind: 'settings', title: 'Settings', description: 'Default model, appearance, compacting and the like. Shortcuts, window sizes and what may run without asking stay per computer.' },
  { kind: 'chats', title: 'Chats', description: 'Every conversation. A chat changed on two computers at once keeps both versions.' },
  { kind: 'mcp', title: 'MCP servers', description: 'Their settings. Keys and tokens in them stay on each computer.' },
  { kind: 'skills', title: 'Skills', description: 'Skills in Llama Run’s skills folder. Synced scripts still ask before they first run.' }
]

function ago(ms: number): string {
  const s = Math.round((Date.now() - ms) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`
  return new Date(ms).toLocaleDateString()
}

function describe(status: SyncStatus): string {
  if (status.state === 'syncing') return 'Syncing…'
  if (status.state === 'locked') return status.error ?? 'Enter your passphrase to keep syncing on this computer.'
  if (status.state === 'error') return `Couldn’t sync: ${status.error}`
  const notes = [status.lastSyncedAt ? `Last synced ${ago(status.lastSyncedAt)}` : 'Waiting to sync']
  if (status.conflicts) notes.push(`${status.conflicts} chat${status.conflicts === 1 ? ' was' : 's were'} changed on two computers at once; both versions were kept`)
  if (status.skipped) notes.push(`${status.skipped} too large to sync`)
  return notes.join(' · ')
}

type Mode = 'enable' | 'unlock' | 'reset'

/** The passphrase: set it up, enter it on another computer, or choose a new one. */
function PassphraseDialog({ mode, onClose, onDone }: { mode: Mode | null; onClose: () => void; onDone: (s: SyncStatus) => void }) {
  const [passphrase, setPassphrase] = useState('')
  const [again, setAgain] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    setPassphrase('')
    setAgain('')
  }, [mode])
  const confirm = mode !== 'unlock'
  const mismatch = confirm && again.length > 0 && again !== passphrase
  const submit = async (): Promise<void> => {
    if (!mode || !passphrase || (confirm && again !== passphrase)) return
    setBusy(true)
    try {
      onDone(mode === 'reset' ? await api.sync.resetPassphrase(passphrase) : await api.sync.enable(passphrase))
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  const copy = {
    enable: {
      title: 'Turn on sync',
      body: 'Already syncing on another computer? Enter the same passphrase. Otherwise choose one (8 characters or more) and keep it somewhere safe: LlamaRun never sees it and can’t recover it.',
      action: 'Turn on'
    },
    unlock: { title: 'Enter your passphrase', body: 'The passphrase sync uses on your other computers.', action: 'Unlock' },
    reset: {
      title: 'Choose a new passphrase',
      body: 'Everything synced so far is deleted from the server. Each computer keeps its own copies and uploads them again once it has the new passphrase.',
      action: 'Use new passphrase'
    }
  }[mode ?? 'enable']
  return (
    <Dialog open={!!mode} onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{copy.title}</DialogTitle>
          <DialogDescription>{copy.body}</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="sync-passphrase">Passphrase</Label>
            <Input id="sync-passphrase" type="password" autoFocus autoComplete="new-password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} />
          </div>
          {confirm && (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="sync-passphrase-again">Type it again</Label>
              <Input id="sync-passphrase-again" type="password" autoComplete="new-password" value={again} aria-invalid={mismatch} onChange={(e) => setAgain(e.target.value)} />
              {mismatch && <p className="text-xs text-destructive">The two don’t match.</p>}
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || !passphrase || (confirm && again !== passphrase)}>
              {busy && <LoaderCircle className="animate-spin" />}
              {copy.action}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** Opt-in sync between the account's computers, encrypted with a passphrase only the user knows. */
export function SyncCard() {
  const [status, setStatus] = useState<SyncStatus | null>(null)
  const [mode, setMode] = useState<Mode | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  useEffect(() => void api.sync.status().then(setStatus), [])
  useIpcEvent('sync:changed', setStatus)
  if (!status) return null

  const run = async (task: () => Promise<SyncStatus>): Promise<void> => {
    try {
      setStatus(await task())
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }

  return (
    <Card className="gap-0">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2">
          Sync
          {status.enabled && <ShieldCheck className="size-4 text-primary" aria-label="End-to-end encrypted" />}
        </CardTitle>
        <CardDescription>
          Keep settings, chats, MCP servers and skills the same on every computer you sign in on. It’s encrypted on this computer with a passphrase only you
          know, so LlamaRun stores it but can’t read it.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col">
        {!status.enabled ? (
          <SettingRow title="Off" description="Nothing leaves this computer until you turn it on.">
            <Button onClick={() => setMode('enable')}>Turn on sync…</Button>
          </SettingRow>
        ) : (
          <>
            <SettingRow title={status.state === 'locked' ? 'Paused' : 'On'} description={describe(status)}>
              <div className="flex gap-2">
                {status.state === 'locked' ? (
                  <Button onClick={() => setMode('unlock')}>
                    <KeyRound /> Enter passphrase
                  </Button>
                ) : (
                  <Button variant="outline" disabled={status.state === 'syncing'} onClick={() => void run(() => api.sync.now())}>
                    {status.state === 'syncing' ? <LoaderCircle className="animate-spin" /> : <RefreshCw />} Sync now
                  </Button>
                )}
                <Button variant="outline" onClick={() => void run(() => api.sync.disable())}>
                  Turn off
                </Button>
              </div>
            </SettingRow>
            {KINDS.map(({ kind, title, description }) => (
              <SettingRow key={kind} title={title} description={description}>
                <Switch checked={status.kinds[kind]} onCheckedChange={(on) => void run(() => api.sync.setKinds({ [kind]: on }))} aria-label={`Sync ${title}`} />
              </SettingRow>
            ))}
            <div className="flex flex-wrap gap-2 pt-3">
              <Button variant="ghost" size="sm" onClick={() => setMode('reset')}>
                <KeyRound /> Forgot the passphrase?
              </Button>
              <Button variant="ghost" size="sm" className="text-destructive" onClick={() => setConfirmDelete(true)}>
                <Trash2 /> Delete synced data…
              </Button>
            </div>
          </>
        )}
      </CardContent>
      <PassphraseDialog
        mode={mode}
        onClose={() => setMode(null)}
        onDone={(s) => {
          setStatus(s)
          setMode(null)
          toast.success('Sync is on')
        }}
      />
      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete synced data from the server?</AlertDialogTitle>
            <AlertDialogDescription>
              Everything synced is deleted from LlamaRun’s server and sync turns off here. Your computers keep their own copies. This can’t be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void run(() => api.sync.deleteServerData())}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  )
}
