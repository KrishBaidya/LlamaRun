import { useEffect, useState } from 'react'
import { CloudUpload, LoaderCircle, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { syncOutcome } from '@shared/syncOutcome'
import type { SyncStatus } from '@shared/types'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { api, useIpcEvent } from '@/hooks/use-llamarun'
import { errorMessage } from '@/lib/utils'
import { SettingRow } from './components'

function ago(ms: number): string {
  const s = Math.round((Date.now() - ms) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`
  return new Date(ms).toLocaleDateString()
}

function describe(status: SyncStatus): string {
  if (status.state === 'syncing') return 'Syncing…'
  if (status.state === 'error') return `Couldn’t sync: ${status.error}`
  const notes = [status.lastSyncedAt ? `Last synced ${ago(status.lastSyncedAt)}` : 'Syncs in a moment']
  if (status.conflicts) notes.push(`${status.conflicts} chat${status.conflicts === 1 ? ' was' : 's were'} changed on two computers at once; both versions were kept`)
  if (status.skipped) notes.push(`${status.skipped} too large to sync`)
  return notes.join(' · ')
}

/** Sync with the account: always on when signed in, like a website. */
export function SyncCard() {
  const [status, setStatus] = useState<SyncStatus | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => void api.sync.status().then(setStatus), [])
  useIpcEvent('sync:changed', setStatus)
  if (!status || status.state === 'off') return null

  const run = async (task: () => Promise<SyncStatus>, report = false): Promise<void> => {
    setBusy(true)
    try {
      const next = await task()
      setStatus(next)
      if (report) {
        const outcome = syncOutcome(next)
        if (outcome.ok) toast.success(outcome.message)
        else toast.error(outcome.message)
      }
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card className="gap-0">
      <CardHeader className="pb-2">
        <CardTitle>Sync</CardTitle>
        <CardDescription>
          Settings, chats, skills and store plugins follow your account. Keys, local servers and plugin data stay on each computer.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col">
        <SettingRow title="Synced with your account" description={describe(status)}>
          <Button variant="outline" disabled={busy || status.state === 'syncing'} onClick={() => void run(() => api.sync.now())}>
            {status.state === 'syncing' ? <LoaderCircle className="animate-spin" /> : <RefreshCw />} Sync now
          </Button>
        </SettingRow>
        {!!status.localChats && (
          <SettingRow
            title={`${status.localChats} chat${status.localChats === 1 ? '' : 's'} on this computer only`}
            description="Answered by local models, so not uploaded."
          >
            <Button disabled={busy} onClick={() => void run(() => api.sync.localChats(), true)}>
              <CloudUpload /> Sync them
            </Button>
          </SettingRow>
        )}
      </CardContent>
    </Card>
  )
}
