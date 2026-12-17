import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode
} from 'react'
import {
  AppWindow,
  ArrowRightLeft,
  ArrowUp,
  Calculator,
  FileText,
  LoaderCircle,
  Maximize2,
  MessageSquare,
  Settings2,
  SquarePen
} from 'lucide-react'
import type { ChatAttachment, ChatSummary, PluginSearchResult } from '@shared/types'
import { Icon as PluginIcon, setIconSet } from '@/plugin-kit/icons'
import { AttachButton, AttachmentStrip, useAttachments } from '@/components/chat/attachments'
import { MessageList } from '@/components/chat/MessageList'
import { SlashMenu, useSlashMenu } from '@/components/chat/slash'
import { ModelButton } from '@/components/chat/ModelPicker'
import { Button } from '@/components/ui/button'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useChat, useChatList } from '@/hooks/use-chat'
import { api, useIpcEvent, useSettings } from '@/hooks/use-llamarun'
import { cn, relativeTime } from '@/lib/utils'
import { firstHit, onResultsKey, topResults, type ShownResults } from '@shared/overlaySearch'

const RECENT_COUNT = 5
/** A pause in typing this long asks the plugins' search providers. */
const SEARCH_DELAY_MS = 60

// Icons results commonly use, drawn at once; every other Lucide icon loads with the first results.
setIconSet({ AppWindow, ArrowRightLeft, Calculator, FileText })
let allIcons: Promise<void> | null = null
function loadAllIcons(): Promise<void> {
  allIcons ??= import('lucide-react').then((m) => setIconSet(m.icons))
  return allIcons
}
/** Input row and footer, which stay visible while the conversation scrolls. */
const CHROME_HEIGHT = 56 + 8 + 40 + 2

/**
 * The hotkey overlay, Spotlight-style: a bar near the top of the screen. It stays a
 * single line plus recent chats until you ask something, then grows down with the
 * answer. The window follows the content's height (see windows/overlay.ts).
 */
export function OverlayApp() {
  const [settings] = useSettings()
  const [chatId, setChatId] = useState<string | null>(null)
  const [draftModel, setDraftModel] = useState('')
  const [opacity, setOpacity] = useState(15)
  const [minHeight, setMinHeight] = useState(360)
  const [maxHeight, setMaxHeight] = useState(560)
  /** The model dropdown (its own window, so the bar keeps its size) is open. */
  const [menuOpen, setMenuOpen] = useState(false)
  const menuClosedAt = useRef(0)
  const modelButton = useRef<HTMLButtonElement>(null)
  /** Recent chat picked with the arrow keys; -1 = none. */
  const [picked, setPicked] = useState(-1)
  const input = useRef<InputHandle>(null)
  const root = useRef<HTMLDivElement>(null)
  /** What is typed, and plugins' results for it (SDK 1.10). */
  const [query, setQuery] = useState('')
  /** The results shown, with the text they answer: Enter only trusts them for that text. */
  const [shown, setShownState] = useState<ShownResults>({ query: '', results: [] })
  const shownRef = useRef(shown)
  const setShown = (next: ShownResults): void => {
    shownRef.current = next
    setShownState(next)
  }
  const results = shown.results
  /** Result picked with the arrow keys (or preselected as primary); -1 = none, so Enter asks the model. */
  const [hit, setHit] = useState(-1)
  const searchSeq = useRef(0)

  const onCreated = useCallback((id: string) => {
    setChatId(id)
    void api.overlay.setChat(id)
  }, [])
  const { chat, busy, compacting, approval, send, stop, retry, error } = useChat(chatId, onCreated)
  const recent = useChatList()?.slice(0, RECENT_COUNT) ?? []

  useEffect(() => {
    if (settings) {
      setOpacity(settings.appOpacity)
      setDraftModel((m) => m || settings.selectedModel)
    }
  }, [settings])

  const focusInput = (): void => void requestAnimationFrame(() => input.current?.focus())

  useIpcEvent(
    'overlay:shown',
    useCallback((p) => {
      setOpacity(p.opacity)
      setMinHeight(p.minHeight)
      setMaxHeight(p.maxHeight)
      setChatId(p.chatId)
      setPicked(-1)
      setHit(-1)
      focusInput()
    }, [])
  )

  // The window is exactly as tall as this content.
  useLayoutEffect(() => {
    const el = root.current
    if (!el) return
    const report = (): void => void api.overlay.resize(Math.ceil(el.getBoundingClientRect().height))
    report()
    const observer = new ResizeObserver(report)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const open = useCallback((id: string | null) => {
    setChatId(id)
    setPicked(-1)
    void api.overlay.setChat(id)
    focusInput()
  }, [])

  const openInChats = useCallback(() => void api.app.openChat(chat?.id ?? null), [chat?.id])

  useIpcEvent(
    'overlay:modelMenu',
    useCallback((p) => {
      setMenuOpen(false)
      menuClosedAt.current = Date.now()
      if (p.chosen) setModelRef.current(p.chosen)
      focusInput()
    }, [])
  )

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!(e.ctrlKey || e.metaKey)) return
      if (e.key.toLowerCase() === 'n') {
        e.preventDefault()
        open(null)
      } else if (e.key.toLowerCase() === 'o') {
        e.preventDefault()
        openInChats()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, openInChats])

  const model = chat?.model || draftModel
  const setModel = (m: string): void => {
    if (chat) void api.chats.setModel(chat.id, m)
    else setDraftModel(m)
  }
  const setModelRef = useRef(setModel)
  setModelRef.current = setModel

  const toggleModelMenu = (): void => {
    // Clicking the button while the menu is open closes the menu (by focusing the
    // overlay) just before this click arrives; don't reopen it straight away.
    if (menuOpen || Date.now() - menuClosedAt.current < 250) return
    const r = modelButton.current?.getBoundingClientRect()
    if (!r) return
    setMenuOpen(true)
    void api.modelMenu.open({ x: r.x, y: r.y, width: r.width, height: r.height }, model)
  }
  const hasThread = !!chat?.messages.length

  // Plugins' results for what is typed, while no conversation is open. Answers to older text are dropped.
  const searching = !hasThread && !!query.trim() && !query.trimStart().startsWith('/')
  useEffect(() => {
    const seq = ++searchSeq.current
    if (!searching) {
      setShown({ query: '', results: [] })
      setHit(-1)
      return
    }
    const timer = setTimeout(() => {
      void api.plugins
        .search(query, shownRef.current.results)
        .then((found) => {
          if (seq !== searchSeq.current) return
          const top = topResults(found)
          setShown({ query, results: top })
          setHit(firstHit(top))
        })
        .catch(() => {})
    }, SEARCH_DELAY_MS)
    return () => clearTimeout(timer)
  }, [query, searching])

  const showResults = searching && results.length > 0
  const showRecent = !hasThread && !showResults && recent.length > 0

  const pickResult = (r: PluginSearchResult): void => {
    void api.plugins
      .searchSelect(r.plugin, r.provider, r.id)
      .then((text) => {
        if (text !== null) {
          input.current?.setText(text)
          return
        }
        input.current?.setText('')
        void api.overlay.hide()
      })
      .catch(() => {})
  }

  /** Arrow keys walk the recent chats while the prompt is empty; Enter opens the picked one. */
  const onInputKey = (e: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    const taken = onResultsKey(
      { key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing },
      { searching, query, shown: shownRef.current, hit },
      {
        search: (q, keep) => api.plugins.search(q, keep),
        nextSearch: () => ++searchSeq.current,
        currentSearch: () => searchSeq.current,
        show: (fresh, first) => {
          setShown(fresh)
          setHit(first)
        },
        move: (step) => setHit((i) => Math.max(-1, Math.min(results.length - 1, i + step))),
        pick: pickResult,
        submit: () => input.current?.submit()
      }
    )
    if (taken.handled) {
      e.preventDefault()
      return
    }
    if (showResults) return
    if (!showRecent) return
    const empty = e.currentTarget.value === ''
    if (empty && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault()
      const step = e.key === 'ArrowDown' ? 1 : -1
      setPicked((i) => Math.max(-1, Math.min(recent.length - 1, i + step)))
    } else if (empty && e.key === 'Enter' && picked >= 0) {
      e.preventDefault()
      open(recent[picked].id)
    } else if (e.key === 'Escape' && picked >= 0) {
      e.preventDefault()
      setPicked(-1)
    } else if (e.key.length === 1) {
      setPicked(-1) // typing a question, not picking a chat
    }
  }

  return (
    <TooltipProvider>
      <div ref={root} className="relative isolate flex flex-col overflow-hidden bg-(--glass-raised)" style={{ minHeight, maxHeight }}>
        {/* While a reply is generating, the brand gradient glows in from the top edge.
            Its strength is the "Animation Opacity" setting. */}
        <div
          aria-hidden
          className="loading-gradient pointer-events-none absolute inset-x-0 top-0 -z-10 h-48 [mask-image:linear-gradient(to_bottom,black_15%,transparent)]"
          style={{
            opacity: busy ? Math.min(1, (opacity / 100) * 1.6) : 0,
            transition: busy ? 'opacity 1.2s ease-out' : 'opacity .5s ease-in'
          }}
        />

        <SpotlightInput
          ref={input}
          busy={busy}
          placeholder={hasThread ? 'Ask a follow-up…' : 'Ask anything…'}
          onSend={(text, attachments) => (/^\/new\s*$/i.test(text) ? open(null) : send(text, model, attachments))}
          onStop={stop}
          onEscape={() => void api.overlay.hide()}
          onKeyDown={onInputKey}
          onTextChange={setQuery}
          onExpand={openInChats}
          model={
            <ModelButton
              ref={modelButton}
              value={model}
              aria-haspopup="listbox"
              aria-expanded={menuOpen}
              className={cn('h-7 rounded-[10px] px-2.5 text-[13px] font-medium text-foreground', menuOpen && 'bg-accent')}
              onClick={toggleModelMenu}
            />
          }
        />
        {error && <p className="border-t border-border px-5 py-2 text-xs text-destructive">{error}</p>}

        {hasThread && (
          <div className="flex min-h-0 flex-1 flex-col border-t border-border" style={{ maxHeight: Math.max(120, maxHeight - CHROME_HEIGHT) }}>
            <MessageList
              compact
              chatId={chat!.id}
              messages={chat!.messages}
              busy={busy}
              onRetry={retry}
              compaction={chat!.compaction}
              compacting={compacting}
              approval={approval}
              className="px-5"
            />
          </div>
        )}
        {showResults && <SearchResults results={results} hit={hit} onPick={pickResult} onHover={setHit} />}
        {showRecent && <RecentChats chats={recent} picked={picked} onOpen={open} onHover={setPicked} />}
        {!hasThread && !showRecent && !showResults && (
          <p className="flex flex-1 items-center justify-center border-t border-border px-5 text-sm text-muted-foreground">
            Your recent chats appear here.
          </p>
        )}

        <footer className="flex h-10 shrink-0 items-center gap-1 border-t border-border ps-4 pe-2 text-xs text-muted-foreground">
          {hasThread ? (
            <span className="flex min-w-0 flex-1 items-center gap-4">
              <Hint keys={['↵']}>follow up</Hint>
              <Hint keys={['Esc']}>close</Hint>
              <span className="min-w-0 truncate opacity-80">{chat!.title}</span>
            </span>
          ) : showResults ? (
            <span className="flex min-w-0 flex-1 items-center gap-4">
              <Hint keys={['↵']}>{hit >= 0 ? 'open' : 'ask'}</Hint>
              <Hint keys={['↑↓']}>results</Hint>
              <Hint keys={['Esc']}>close</Hint>
            </span>
          ) : (
            <span className="flex min-w-0 flex-1 items-center gap-4">
              <Hint keys={['↵']}>ask</Hint>
              <Hint keys={['↑↓']}>recent</Hint>
              <Hint keys={['Esc']}>close</Hint>
            </span>
          )}
          {hasThread && (
            <FooterAction keys="Ctrl N" onClick={() => open(null)} icon={<SquarePen />}>
              New chat
            </FooterAction>
          )}
          <FooterAction keys="Ctrl O" onClick={openInChats} icon={<Maximize2 />}>
            Open in Chats
          </FooterAction>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Settings"
            title="Settings"
            className="text-muted-foreground hover:text-foreground"
            onClick={() => void api.app.openSettings('/')}
          >
            <Settings2 />
          </Button>
        </footer>
      </div>
    </TooltipProvider>
  )
}

interface InputHandle {
  focus: () => void
  setText: (text: string) => void
  /** Sends what is typed to the model, as Enter does. */
  submit: () => void
}

/** The bar itself: a borderless prompt that grows to a few lines, the model and send. */
const SpotlightInput = forwardRef<
  InputHandle,
  {
    busy: boolean
    placeholder: string
    model: ReactNode
    onSend: (text: string, attachments: ChatAttachment[]) => Promise<unknown> | void
    onStop: () => void
    onEscape: () => void
    onKeyDown: (e: ReactKeyboardEvent<HTMLTextAreaElement>) => void
    onTextChange: (text: string) => void
    onExpand: () => void
  }
>(function SpotlightInput({ busy, placeholder, model, onSend, onStop, onEscape, onKeyDown, onTextChange, onExpand }, ref) {
  const [text, setText] = useState('')
  const area = useRef<HTMLTextAreaElement>(null)
  const files = useAttachments()
  const submitRef = useRef<() => void>(() => {})
  useImperativeHandle(
    ref,
    () => ({
      submit: () => submitRef.current(),
      focus: () => area.current?.focus(),
      setText: (value: string) => {
        setText(value)
        area.current?.focus()
      }
    }),
    []
  )
  useEffect(() => onTextChange(text), [text, onTextChange])

  const send = (value: string, attachments: ChatAttachment[]): void => {
    setText('')
    files.clear()
    void onSend(value, attachments)
  }
  const slash = useSlashMenu(text, setText)
  const canSend = (!!text.trim() || files.items.length > 0) && !files.pending

  const submit = (): void => {
    if (!canSend || busy) return
    send(text.trim(), files.items)
  }
  submitRef.current = submit

  return (
    <div {...files.dropProps} className={cn('relative shrink-0', files.dragging && 'bg-primary/5')}>
    <SlashMenu menu={slash} className="absolute inset-x-3 top-full z-20 mt-1" />
    <AttachmentStrip state={files} className="px-4 pt-3" />
    <div className="flex min-h-[60px] shrink-0 items-start gap-2 ps-5 pe-3">
      <textarea
        ref={area}
        value={text}
        autoFocus
        rows={1}
        spellCheck
        aria-label="Ask Llama Run"
        placeholder={placeholder}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (slash.onKeyDown(e)) return
          onKeyDown(e)
          if (e.defaultPrevented) return
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            submit()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            if (busy) onStop()
            else onEscape()
          }
        }}
        className="block max-h-32 min-w-0 flex-1 resize-none bg-transparent py-[17px] text-base leading-[26px] outline-none [field-sizing:content] placeholder:text-muted-foreground"
      />
      <div className="mt-[14px] flex shrink-0 items-center gap-1">
        <AttachButton onFiles={files.add} />
        {model}
        {busy ? (
          <button type="button" title="Stop (Esc)" aria-label="Stop" onClick={onStop} className="grid size-8 place-items-center rounded-[12px] bg-primary text-primary-foreground hover:opacity-90">
            <span className="size-2.5 rounded-[2px] bg-current" />
          </button>
        ) : canSend ? (
          <button type="button" title="Ask (Enter)" aria-label="Send" onClick={submit} className="grid size-8 place-items-center rounded-[12px] bg-primary text-primary-foreground hover:opacity-90">
            <ArrowUp className="size-4" strokeWidth={2.2} />
          </button>
        ) : (
          <Button variant="ghost" size="icon-sm" className="size-8 rounded-[10px] text-muted-foreground" title="Open in Llama Run (Ctrl O)" aria-label="Open in Llama Run" onClick={onExpand}>
            <Maximize2 className="size-4" />
          </Button>
        )}
      </div>
    </div>
    </div>
  )
})

/** Plugins' results for what is typed (SDK 1.10), best first; Enter runs the picked one. */
function SearchResults({
  results,
  hit,
  onPick,
  onHover
}: {
  results: PluginSearchResult[]
  hit: number
  onPick: (r: PluginSearchResult) => void
  onHover: (index: number) => void
}) {
  const [, setIconsReady] = useState(false)
  const list = useRef<HTMLDivElement>(null)
  // The window stops growing at its height setting; the list scrolls, so keep the picked row in view.
  useEffect(() => {
    list.current?.children[hit]?.scrollIntoView({ block: 'nearest' })
  }, [hit])
  useEffect(() => {
    let live = true
    void loadAllIcons().then(() => live && setIconsReady(true))
    return () => {
      live = false
    }
  }, [])
  return (
    <section className="min-h-0 flex-1 overflow-y-auto border-t border-border p-1.5" aria-label="Results">
      <div ref={list} className="flex flex-col gap-px" role="listbox">
        {results.map((r, i) => (
          <button
            key={`${r.plugin}:${r.provider}:${r.id}`}
            role="option"
            aria-selected={hit === i}
            onClick={() => onPick(r)}
            onMouseEnter={() => onHover(i)}
            className={cn('relative flex min-h-11 shrink-0 items-center gap-3 rounded-[10px] px-2.5 py-1.5 text-left transition-colors', hit === i && 'bg-(--accent-soft)')}
          >
            {r.image ? (
              <img src={r.image} alt="" className="size-6 shrink-0 object-contain" />
            ) : (
              <span className="grid size-6 shrink-0 place-items-center text-muted-foreground [&_svg]:size-[18px]">
                <PluginIcon name={r.icon || 'circle'} />
              </span>
            )}
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-sm">{r.title}</span>
              {r.subtitle && <span className="truncate text-xs text-muted-foreground">{r.subtitle}</span>}
            </span>
            <span className="shrink-0 text-2xs text-muted-foreground">{r.providerLabel}</span>
          </button>
        ))}
      </div>
    </section>
  )
}

/** The same rows as the chat window's sidebar, picked with the arrow keys. */
function RecentChats({
  chats,
  picked,
  onOpen,
  onHover
}: {
  chats: ChatSummary[]
  picked: number
  onOpen: (id: string) => void
  onHover: (index: number) => void
}) {
  return (
    <section className="flex-1 border-t border-border p-1.5" aria-label="Recent chats">
      <h2 className="px-2.5 pt-1.5 pb-0.5 text-[11.5px] font-semibold text-muted-foreground">Recent</h2>
      <div className="flex flex-col gap-px" role="listbox" onMouseLeave={() => onHover(-1)}>
        {chats.map((c, i) => (
          <button
            key={c.id}
            role="option"
            aria-selected={picked === i}
            onClick={() => onOpen(c.id)}
            onMouseEnter={() => onHover(i)}
            className={cn('relative flex h-9 shrink-0 items-center gap-2.5 rounded-[10px] px-2.5 text-left text-sm transition-colors', picked === i && 'bg-(--accent-soft)')}
          >
            <MessageSquare className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate">{c.title}</span>
            {c.generating ? (
              <LoaderCircle className="size-3 shrink-0 animate-spin text-muted-foreground" />
            ) : (
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{relativeTime(c.updatedAt)}</span>
            )}
          </button>
        ))}
      </div>
    </section>
  )
}

function FooterAction({ keys, icon, onClick, children }: { keys: string; icon: ReactNode; onClick: () => void; children: ReactNode }) {
  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={onClick}
      title={`${children} (${keys.replace(' ', '+')})`}
      className="h-7 gap-1.5 px-2 text-xs font-normal text-muted-foreground hover:text-foreground [&_svg]:size-3.5"
    >
      {icon}
      {children}
    </Button>
  )
}

function Hint({ keys, children }: { keys: string[]; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="inline-flex gap-0.5">
        {keys.map((k) => (
          <kbd key={k} className="rounded-[5px] border border-border bg-(--glass-chip) px-1.5 font-mono text-[10.5px] leading-4 text-muted-foreground">
            {k}
          </kbd>
        ))}
      </span>
      {children}
    </span>
  )
}
