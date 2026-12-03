import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUp, Clock, MessageSquare, Power, Settings } from 'lucide-react'
import type { ModelCatalog } from '@shared/types'
import { AppTiles, useInstalledApps } from '@/components/AppTiles'
import { findModel } from '@/components/chat/ModelPicker'
import { useChatList } from '@/hooks/use-chat'
import { api, useIpcEvent, useSettings } from '@/hooks/use-llamarun'
import { cn, relativeTime } from '@/lib/utils'

/**
 * The tray flyout, opened from the tray icon: whether Ollama is running and which
 * model is chosen, a quick ask box, plugins installed as apps, recent chats, Open Llama Run and Quit. The
 * native Windows layout, in the app's glass.
 */
export function TrayApp() {
  const [settings] = useSettings()
  const chats = useChatList()
  const apps = useInstalledApps()
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null)
  const [text, setText] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const root = useRef<HTMLDivElement>(null)

  const refresh = useCallback(() => {
    void api.models.list().then(setCatalog).catch(() => setCatalog(null))
    requestAnimationFrame(() => input.current?.focus())
  }, [])
  useEffect(refresh, [refresh])
  useIpcEvent('tray:shown', refresh)

  // The window is exactly as tall as this content.
  useLayoutEffect(() => {
    const el = root.current
    if (!el) return
    const report = (): void => void api.tray.resize(Math.ceil(el.getBoundingClientRect().height))
    report()
    const observer = new ResizeObserver(report)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') void api.tray.hide()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const model = settings?.selectedModel ?? ''
  const modelName = findModel(catalog, model)?.name ?? model
  const status = !catalog ? 'Checking…' : catalog.ollamaRunning ? `Ollama running${modelName ? ` · ${modelName}` : ''}` : `Ollama isn’t running${modelName ? ` · ${modelName}` : ''}`
  const recent = (chats ?? []).slice(0, 3)

  const ask = async (): Promise<void> => {
    const q = text.trim()
    if (!q) return
    setText('')
    const id = await api.chats.send(null, q, model || undefined)
    void api.app.openChat(id)
    void api.tray.hide()
  }
  const open = (id?: string | null): void => {
    void api.app.openChat(id)
    void api.tray.hide()
  }

  return (
    <div ref={root} className="flex flex-col bg-(--glass-raised)">
      <div className="flex items-center gap-3 p-4">
        <div className="min-w-0 flex-1">
          <b className="block font-semibold">Llama Run</b>
          <small className="flex items-center text-xs text-muted-foreground">
            <span className={cn('me-1.5 inline-block size-[7px] rounded-full', catalog?.ollamaRunning ? 'bg-(--ok)' : 'bg-muted-foreground/50')} />
            <span className="truncate">{status}</span>
          </small>
        </div>
        <button
          type="button"
          title="Settings"
          aria-label="Settings"
          className="grid size-8 place-items-center rounded-[10px] text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={() => {
            void api.app.openSettings('/')
            void api.tray.hide()
          }}
        >
          <Settings className="size-4" />
        </button>
      </div>
      <form
        className="glass-chip mx-3.5 mb-3 flex h-9 items-center gap-2 rounded-[12px] ps-3 pe-1.5"
        onSubmit={(e) => {
          e.preventDefault()
          void ask()
        }}
      >
        <input
          ref={input}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Ask anything…"
          aria-label="Ask Llama Run"
          className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
        />
        <button type="submit" title="Ask (Enter)" aria-label="Ask" disabled={!text.trim()} className="grid size-[26px] place-items-center rounded-[10px] bg-primary text-primary-foreground disabled:bg-border disabled:text-muted-foreground">
          <ArrowUp className="size-3.5" strokeWidth={2.2} />
        </button>
      </form>
      {!!apps?.length && (
        <div className="border-t border-border p-1.5">
          <div className="flex items-center px-2.5 pt-1.5 pb-0.5">
            <h4 className="flex-1 text-xs font-semibold text-muted-foreground">Apps</h4>
            {apps.length > 8 && (
              <button
                type="button"
                className="text-xs text-muted-foreground hover:text-foreground"
                onClick={() => {
                  void api.app.openSettings('/plugins')
                  void api.tray.hide()
                }}
              >
                All {apps.length}
              </button>
            )}
          </div>
          <AppTiles apps={apps} max={8} onOpened={() => void api.tray.hide()} />
        </div>
      )}
      <div className="border-t border-border p-1.5">
        <h4 className="px-2.5 pt-1.5 pb-0.5 text-xs font-semibold text-muted-foreground">Recent</h4>
        {recent.length === 0 && <p className="px-2.5 py-2 text-[13px] text-muted-foreground">Your chats appear here.</p>}
        {recent.map((c) => (
          <button key={c.id} type="button" onClick={() => open(c.id)} className="flex h-9 w-full items-center gap-2.5 rounded-[10px] px-2.5 text-left text-sm hover:bg-(--accent-soft)">
            {c.generating ? <Clock className="size-4 shrink-0 text-primary" /> : <MessageSquare className="size-4 shrink-0 text-muted-foreground" />}
            <span className="min-w-0 flex-1 truncate">{c.title}</span>
            <small className={cn('shrink-0 text-xs', c.generating ? 'font-medium text-primary' : 'text-muted-foreground')}>{c.generating ? 'working' : relativeTime(c.updatedAt)}</small>
          </button>
        ))}
      </div>
      <div className="flex gap-2 border-t border-border px-3.5 py-3">
        <button type="button" onClick={() => open()} className="inline-flex h-8 items-center rounded-[10px] bg-primary px-3 text-[13px] font-semibold text-primary-foreground hover:opacity-90">
          Open Llama Run
        </button>
        <span className="flex-1" />
        <button type="button" onClick={() => void api.app.quit()} className="glass-chip inline-flex h-8 items-center gap-1.5 rounded-[10px] px-3 text-[13px] font-medium hover:bg-accent">
          <Power className="size-3.5" /> Quit
        </button>
      </div>
    </div>
  )
}
