import { useCallback, useEffect, useState } from 'react'
import type { PluginInfo } from '@shared/types'
import { api, useIpcEvent } from '@/hooks/use-llamarun'
import { cn } from '@/lib/utils'

/** The plugins installed as apps, kept current as plugins change. */
export function useInstalledApps(): PluginInfo[] | null {
  const [plugins, setPlugins] = useState<PluginInfo[] | null>(null)
  const refresh = useCallback(() => void api.plugins.list().then(setPlugins).catch(() => setPlugins([])), [])
  useEffect(refresh, [refresh])
  useIpcEvent('plugins:changed', setPlugins)
  return plugins && plugins.filter((p) => p.app?.installed).sort((a, b) => (a.app?.name ?? a.name).localeCompare(b.app?.name ?? b.name))
}

/** The same colours as the generated app icons (src/main/plugins/monogram.ts), so a tile matches its shortcut. */
const COLOURS = ['#6b3fa0', '#2f5da8', '#1f7a6d', '#2e7d32', '#a14e0d', '#b0304a', '#5b4b8a', '#455a64']

function colourFor(id: string): string {
  let h = 2166136261
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619)
  return COLOURS[(h >>> 0) % COLOURS.length]
}

/** An app's icon: the one its shortcut uses, else its icon.png, else its initial on its colour. */
export function AppIcon({ plugin, className }: { plugin: PluginInfo; className?: string }) {
  const name = plugin.app?.name ?? plugin.name
  const src = plugin.app?.icon ?? plugin.icon
  if (src) return <img src={src} alt="" className={cn('size-8 shrink-0 rounded-[9px] object-contain', className)} />
  const letter = (/[A-Za-z0-9]/.exec(name.normalize('NFD')) ?? /[A-Za-z0-9]/.exec(plugin.id))?.[0].toUpperCase() ?? '•'
  return (
    <span aria-hidden className={cn('grid size-8 shrink-0 place-items-center rounded-[9px] text-sm font-semibold text-white', className)} style={{ background: colourFor(plugin.id) }}>
      {letter}
    </span>
  )
}

/** Installed apps as tiles; clicking one opens it. */
export function AppTiles({ apps, onOpened, max }: { apps: PluginInfo[]; onOpened?: () => void; max?: number }) {
  const shown = max ? apps.slice(0, max) : apps
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(76px,1fr))] gap-1">
      {shown.map((p) => {
        const name = p.app?.name ?? p.name
        return (
          <button
            key={p.id}
            type="button"
            title={`Open ${name}`}
            onClick={() => {
              void api.plugins.openApp(p.id)
              onOpened?.()
            }}
            className="flex min-w-0 flex-col items-center gap-1.5 rounded-[10px] px-1 py-2 text-center hover:bg-(--accent-soft)"
          >
            <AppIcon plugin={p} />
            <span className="w-full truncate text-xs">{name}</span>
          </button>
        )
      })}
    </div>
  )
}
