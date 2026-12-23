import { EventEmitter } from 'node:events'
import { app, Notification } from 'electron'
import type { UpdateStatus } from '@shared/types'
import { serverUrl } from './server/client'

/**
 * Updates from the LlamaRun server's feed (/api/v1/updates/{platform}/{arch}/latest.yml,
 * the latest GitHub release). A new version downloads in the background; the user
 * restarts when it suits them ("Restart to update"), or it installs when the app quits.
 * Never a forced restart. Only in packaged builds.
 */

const CHECK_EVERY_MS = 6 * 60 * 60_000

class Updates extends EventEmitter<{ changed: [UpdateStatus] }> {
  private current: UpdateStatus = { state: app.isPackaged ? 'idle' : 'unsupported', version: app.getVersion() }
  private updater: typeof import('electron-updater').autoUpdater | null = null
  private timer: ReturnType<typeof setInterval> | undefined
  /** Kept while it shows, or it is collected and a click does nothing. */
  private note: Notification | undefined

  get status(): UpdateStatus {
    return this.current
  }

  private set(next: Partial<UpdateStatus>): void {
    this.current = { ...this.current, ...next }
    this.emit('changed', this.current)
  }

  /** Starts checking (soon, then every 6 hours). Loaded lazily so development builds never load the updater. */
  async start(): Promise<void> {
    if (!app.isPackaged || this.updater) return
    const { autoUpdater } = await import('electron-updater')
    this.updater = autoUpdater
    autoUpdater.setFeedURL({ provider: 'generic', url: serverUrl(`/api/v1/updates/${process.platform}/${process.arch}`) })
    autoUpdater.autoDownload = true
    autoUpdater.autoInstallOnAppQuit = true
    autoUpdater.on('checking-for-update', () => this.set({ state: 'checking', error: undefined }))
    autoUpdater.on('update-not-available', () => this.set({ state: 'idle', checkedAt: Date.now() }))
    autoUpdater.on('update-available', (info) => this.set({ state: 'downloading', available: info.version, progress: 0 }))
    autoUpdater.on('download-progress', (p) => this.set({ state: 'downloading', progress: Math.round(p.percent) }))
    autoUpdater.on('update-downloaded', (info) => {
      this.set({ state: 'ready', available: info.version, progress: 100, checkedAt: Date.now() })
      if (Notification.isSupported()) {
        this.note = new Notification({ title: `Llama Run ${info.version} is ready`, body: 'Restart Llama Run to update. It also updates the next time you quit.' })
        this.note.on('click', () => this.install())
        this.note.show()
      }
    })
    autoUpdater.on('error', (err) => this.set({ state: 'error', error: String(err?.message ?? err).slice(0, 200), checkedAt: Date.now() }))
    void this.check()
    this.timer = setInterval(() => void this.check(), CHECK_EVERY_MS)
  }

  async check(): Promise<UpdateStatus> {
    if (!this.updater) return this.current
    if (this.current.state === 'downloading' || this.current.state === 'ready') return this.current
    try {
      await this.updater.checkForUpdates()
    } catch (err) {
      this.set({ state: 'error', error: String((err as Error)?.message ?? err).slice(0, 200), checkedAt: Date.now() })
    }
    return this.current
  }

  /** Restarts into the downloaded version. */
  install(): void {
    if (this.current.state !== 'ready' || !this.updater) return
    clearInterval(this.timer)
    this.updater.quitAndInstall(false, true)
  }
}

export const updates = new Updates()
