import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'

/** electron-updater, faked: an emitter that records what the app asked of it. */
type FakeUpdater = EventEmitter & {
  setFeedURL: ReturnType<typeof vi.fn>
  checkForUpdates: ReturnType<typeof vi.fn>
  quitAndInstall: ReturnType<typeof vi.fn>
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
}
const updater = vi.hoisted(() => ({ fake: null as FakeUpdater | null }))
vi.mock('electron-updater', async () => {
  const { EventEmitter } = await import('node:events')
  const fake = Object.assign(new EventEmitter(), {
    setFeedURL: vi.fn(),
    checkForUpdates: vi.fn(async () => null),
    quitAndInstall: vi.fn(),
    autoDownload: false,
    autoInstallOnAppQuit: false
  })
  updater.fake = fake as unknown as FakeUpdater
  return { autoUpdater: fake }
})

describe('app updates', () => {
  it('stay off in a development build', async () => {
    vi.resetModules()
    const { updates } = await import('../src/main/updates')
    await updates.start()
    expect(updates.status.state).toBe('unsupported')
  })

  it('read the server’s feed for this platform, download in the background, and restart only when asked', async () => {
    vi.resetModules()
    const { app } = await import('electron')
    const packaged = app as { isPackaged: boolean }
    packaged.isPackaged = true
    try {
      const { updates } = await import('../src/main/updates')
      const { BASE_SERVER_URL } = await import('../src/shared/constants')
      await updates.start()
      const fake = updater.fake!
      expect(fake.setFeedURL).toHaveBeenCalledWith({ provider: 'generic', url: `${BASE_SERVER_URL}/api/v1/updates/${process.platform}/${process.arch}` })
      expect(fake.autoDownload).toBe(true)
      expect(fake.checkForUpdates).toHaveBeenCalled()

      fake.emit('update-available', { version: '9.9.9' })
      fake.emit('download-progress', { percent: 41.6 })
      expect(updates.status).toMatchObject({ state: 'downloading', available: '9.9.9', progress: 42 })
      expect(fake.quitAndInstall).not.toHaveBeenCalled()

      fake.emit('update-downloaded', { version: '9.9.9' })
      expect(updates.status.state).toBe('ready')
      updates.install()
      expect(fake.quitAndInstall).toHaveBeenCalledWith(false, true)
    } finally {
      packaged.isPackaged = false
    }
  })
})
