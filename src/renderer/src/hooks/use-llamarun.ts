import { useEffect, useState, useLayoutEffect, useSyncExternalStore, type RefObject } from 'react'
import type { EventChannel, EventChannels } from '@shared/ipc'
import type { Settings, UserProfile } from '@shared/types'

export const api = window.llamarun

/** Subscribe to a main-process push channel for the lifetime of the component. */
export function useIpcEvent<E extends EventChannel>(channel: E, listener: (payload: EventChannels[E]) => void): void {
  useEffect(() => api.on(channel, listener), [channel, listener])
}

// The window's one copy of the settings: asked for once and kept up to date, however many components use it.
let settings: Settings | null = null
let watching = false
const settingsListeners = new Set<() => void>()

function settingsArrived(next: Settings): void {
  settings = next
  for (const listener of settingsListeners) listener()
}

function watchSettings(listener: () => void): () => void {
  settingsListeners.add(listener)
  if (!watching) {
    watching = true
    api.on('settings:changed', settingsArrived)
    // A change that arrives first is newer than this answer.
    void api.settings.get().then((first) => settings ?? settingsArrived(first))
  }
  return () => void settingsListeners.delete(listener)
}

async function updateSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = await api.settings.set(patch)
  settingsArrived(next)
  return next
}

export function useSettings(): [Settings | null, (patch: Partial<Settings>) => Promise<Settings>] {
  return [useSyncExternalStore(watchSettings, () => settings), updateSettings]
}

export function useProfile(): UserProfile | null {
  const [profile, setProfile] = useState<UserProfile | null>(null)
  useEffect(() => {
    void api.auth.profile().then(setProfile)
    return api.on('auth:changed', setProfile)
  }, [])
  return profile
}

/** Tells the main process how tall the content is, now and whenever it changes: the window is exactly as tall. */
export function useContentHeight(content: RefObject<HTMLElement | null>, resize: (height: number) => unknown): void {
  useLayoutEffect(() => {
    const el = content.current
    if (!el) return
    const report = (): void => void resize(Math.ceil(el.getBoundingClientRect().height))
    report()
    const observer = new ResizeObserver(report)
    observer.observe(el)
    return () => observer.disconnect()
  }, [content, resize])
}

/** Debounce a changing value. */
export function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return debounced
}
