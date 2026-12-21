import { chatWentToCloud } from '@shared/chatSync'
import { planPanelMove, type PlanPanelState } from '@shared/planPanel'
import { CHAT_LIST, CHAT_LIST_KEY, SIDE_PANEL, SIDE_PANEL_KEY, fitPanes, widest, widestFloating } from '@shared/paneWidths'
import { syncOutcome } from '@shared/syncOutcome'
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { CloudUpload, Download, Ellipsis, FoldVertical, Folder, ListTodo, Monitor, PanelLeft, PanelRight, Plus, Share, Trash2, Wrench, X } from 'lucide-react'
import type { ApprovalRequest, ChatAttachment, ChatSetup, ThinkingChoice } from '@shared/types'
import { ProfileMark } from '@/components/brand/ProfileMark'
import { McpAppFullScreen, McpAppPanelProvider, McpAppSidePanel } from '@/components/chat/McpApp'
import { folderName } from '@/components/chat/ProjectPicker'
import { Composer, type ComposerHandle } from '@/components/chat/Composer'
import { ContextRing } from '@/components/chat/ContextRing'
import { MessageList } from '@/components/chat/MessageList'
import { ModelPill } from '@/components/chat/ModelPill'
import type { ChatMode } from '@/components/chat/ModePicker'
import { QueuedMessages } from '@/components/chat/QueuedMessages'
import { PluginStatusItems } from '@/components/plugins/surfaces'
import { Rail } from '@/components/shell/Rail'
import { usePaneWidth, type PaneResize } from '@/components/shell/ResizeHandle'
import { adoptDraftTerminal } from '@/components/terminal/terminals'
import { BarButton, SHELL, SplitBar, useWindowWidth } from '@/components/shell/SplitBar'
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
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Toaster } from '@/components/ui/sonner'
import { toast } from 'sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useChat, useChatList } from '@/hooks/use-chat'
import { api, useIpcEvent, useProfile, useSettings } from '@/hooks/use-llamarun'
import { findModel, useModelCatalog } from '@/components/chat/ModelPicker'
import { errorMessage } from '@/lib/utils'
import { SidePane, type PaneView, type SidePaneHandle } from './SidePane'
import { PlanSheet } from './PlanSheet'
import { PANEL_TABS, SidePanel, type PanelTab } from './SidePanel'
import { AgentPanel, ChatAgents, OpenChat } from '@/components/chat/agentPanel'

function initialChatId(): string | null {
  const m = /^#\/c\/(.+)$/.exec(window.location.hash)
  return m ? decodeURIComponent(m[1]) : null
}

/** The side pane's pin, remembered per computer. Pinned: docked beside the rail. */
const PIN_KEY = 'llamarun.chatListPinned'
function loadPinned(): boolean {
  try {
    return localStorage.getItem(PIN_KEY) !== 'false'
  } catch {
    return true
  }
}

/** Below these widths the side panel hides and a pinned side pane floats instead of docking. */
const PANEL_MIN_WIDTH = 1100
const DOCK_MIN_WIDTH = 960
/** How long the pointer rests on a rail item before its view peeks open (ms). */
const PEEK_DELAY = 300

export function ChatApp() {
  const [settings] = useSettings()
  const chats = useChatList()
  const [chatId, setChatId] = useState<string | null>(initialChatId)
  const [draftModel, setDraftModel] = useState('')
  const [draftThinking, setDraftThinking] = useState<ThinkingChoice | undefined>()
  const [draftSetup, setDraftSetup] = useState<ChatSetup>({})
  const composer = useRef<ComposerHandle>(null)
  const pane = useRef<SidePaneHandle>(null)
  const width = useWindowWidth()

  // The side pane (the rail's views: Chats, Search, Projects, Routines, Plugins): docked when
  // pinned and there is room, else floating over the chat.
  const [pinned, setPinned] = useState(loadPinned)
  const narrow = width < DOCK_MIN_WIDTH
  const [paneOpen, setPaneOpen] = useState(() => loadPinned() && window.innerWidth >= DOCK_MIN_WIDTH)
  const [paneView, setPaneView] = useState<PaneView>('chats')
  const docked = pinned && paneOpen && !narrow
  // Too narrow to dock, a pinned pane would cover the chat: it closes, and comes back when there's room again.
  useEffect(() => {
    setPaneOpen(narrow ? false : pinned)
    // Only on crossing the width; pinning and unpinning manage paneOpen themselves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [narrow])
  // Resting the pointer on a rail item peeks its view open over the chat; it closes when the pointer leaves.
  const [peek, setPeek] = useState<PaneView | null>(null)
  const peekTimer = useRef<number | undefined>(undefined)
  const floating = (paneOpen && !docked) || (!!peek && !docked)
  const shownView = peek ?? paneView
  const hoverRail = useCallback(
    (view: PaneView | null) => {
      window.clearTimeout(peekTimer.current)
      if (view && !paneOpen) peekTimer.current = window.setTimeout(() => setPeek(view), PEEK_DELAY)
      else if (!view) peekTimer.current = window.setTimeout(() => setPeek(null), 250)
    },
    [paneOpen]
  )
  const hoverPane = useCallback((inside: boolean) => {
    window.clearTimeout(peekTimer.current)
    if (!inside) peekTimer.current = window.setTimeout(() => setPeek(null), 250)
  }, [])
  useEffect(() => () => window.clearTimeout(peekTimer.current), [])
  // The side panel: Plan, Agents, Tasks, Changes, Files, Terminal.
  const [panelOpen, setPanelOpen] = useState(false)
  const [panelTab, setPanelTab] = useState<PanelTab>('plan')
  const [agentId, setAgentId] = useState<string | null>(null)
  const panelAllowed = width >= PANEL_MIN_WIDTH
  const panelVisible = panelOpen && panelAllowed

  // Their widths: as the user dragged them, kept across restarts; shown narrower when the window
  // can't fit them beside the chat (see fitPanes).
  const [listWant, showList, keepList, resetList] = usePaneWidth(CHAT_LIST_KEY, CHAT_LIST)
  const [panelWant, showPanel, keepPanel, resetPanel] = usePaneWidth(SIDE_PANEL_KEY, SIDE_PANEL)
  const fitted = fitPanes(width, docked ? listWant : null, panelVisible ? panelWant : null)
  const listWidth = fitted.list ?? Math.min(listWant, widestFloating(width))
  const panelWidth = fitted.panel ?? panelWant
  const listMax = docked ? widest(CHAT_LIST, width, fitted.panel) : widestFloating(width)
  const panelMax = widest(SIDE_PANEL, width, fitted.list)
  const listResize = useMemo<PaneResize>(
    () => ({ width: listWidth, min: CHAT_LIST.min, max: listMax, onResize: showList, onCommit: keepList, onReset: resetList }),
    [listWidth, listMax, showList, keepList, resetList]
  )
  const panelResize = useMemo<PaneResize>(
    () => ({ width: panelWidth, min: SIDE_PANEL.min, max: panelMax, onResize: showPanel, onCommit: keepPanel, onReset: resetPanel }),
    [panelWidth, panelMax, showPanel, keepPanel, resetPanel]
  )

  const select = useCallback((id: string | null) => {
    setChatId(id)
    history.replaceState(null, '', id ? `#/c/${encodeURIComponent(id)}` : '#/')
    requestAnimationFrame(() => composer.current?.focus())
  }, [])
  /** The chat the draft's first message just made: it carries on what the draft had open. */
  const created = useRef<string | null>(null)
  const onCreated = useCallback(
    (id: string) => {
      created.current = id
      adoptDraftTerminal(id)
      select(id)
    },
    [select]
  )

  const { chat, busy, compacting, approval, send, compact, stop, retry, error, queued, queue, steer, unqueue } = useChat(chatId, onCreated)

  useEffect(() => {
    if (settings) setDraftModel((m) => m || settings.selectedModel)
  }, [settings])

  // Something the chat couldn't do (send, compact) is a small notice, not text over the chat.
  useEffect(() => {
    if (error) toast(error)
  }, [error])

  useIpcEvent(
    'chat:open',
    useCallback((id: string | null) => select(id), [select])
  )

  const togglePin = useCallback(() => {
    setPinned((p) => {
      try {
        localStorage.setItem(PIN_KEY, String(!p))
      } catch {
        /* not remembered */
      }
      return !p
    })
    // A peeking view that gets pinned stays.
    setPeek((v) => {
      if (v) setPaneView(v)
      return null
    })
    setPaneOpen(true)
  }, [])
  /** A rail item: open its view; clicking the view already open closes the pane. */
  const openView = useCallback(
    (view: PaneView) => {
      window.clearTimeout(peekTimer.current)
      setPeek(null)
      if (paneOpen && paneView === view) return setPaneOpen(false)
      setPaneView(view)
      setPaneOpen(true)
    },
    [paneOpen, paneView]
  )
  const togglePane = useCallback(() => {
    window.clearTimeout(peekTimer.current)
    if (peek) {
      setPaneView(peek)
      setPeek(null)
      return setPaneOpen(true)
    }
    setPaneOpen((o) => !o)
  }, [peek])
  const searchAll = useCallback(() => {
    setPeek(null)
    setPaneView('search')
    setPaneOpen(true)
    requestAnimationFrame(() => pane.current?.focusSearch())
  }, [])

  // Picking a chat from a floating pane closes it; a docked pane stays.
  const pick = useCallback(
    (id: string) => {
      select(id)
      setPeek(null)
      if (!docked) setPaneOpen(false)
    },
    [select, docked]
  )

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const ctrl = e.ctrlKey || e.metaKey
      const key = e.key.toLowerCase()
      if (ctrl && key === 'n') {
        e.preventDefault()
        select(null)
      } else if (ctrl && key === 'b') {
        e.preventDefault()
        togglePane()
      } else if (ctrl && key === 'k') {
        e.preventDefault()
        searchAll()
      } else if (key === 'escape' && floating) {
        setPaneOpen(false)
        setPeek(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [select, togglePane, searchAll, floating])

  // Everything the composer shows comes from these, which don't change while a reply streams in,
  // so the composer (and its pickers) skip re-rendering on every token.
  const id = chat?.id ?? null
  const model = chat?.model || draftModel
  // Before the chat exists, the choices wait here and go with its first message.
  const thinking = chat ? chat.thinking : draftThinking
  const plan = chat ? !!chat.plan : !!draftSetup.plan
  const mode: ChatMode = plan ? 'plan' : ((chat ? chat.permissionMode : draftSetup.permissionMode) ?? 'manual')
  const project = chat ? chat.project : draftSetup.project
  const hasThread = !!chat?.messages.length
  // A chat only local models answered stays on this computer until the user syncs it.
  const catalog = useModelCatalog()
  const profile = useProfile()
  const cloud = (m?: string): boolean => !!m && !!findModel(catalog, m)?.cloud
  const localOnly = !!profile?.signedIn && !!catalog && hasThread && !chatWentToCloud(chat!, cloud)
  const last = chat?.messages[chat.messages.length - 1]
  const version = `${id}:${chat?.messages.length}:${last?.status}:${chat?.compaction?.createdAt ?? 0}`
  const recentProjects = useMemo(() => [...new Set((chats ?? []).map((c) => c.project).filter((p): p is string => !!p))], [chats])
  const planApproval = approval?.kind === 'plan' ? approval : null

  // Plan mode leaves the side panel as it is: the panel opens on the Plan tab when the model
  // presents a plan. Approving it leaves Plan mode mid-reply, and the panel stays to show progress;
  // leaving Plan mode otherwise closes a panel a plan opened (see planPanelMove).
  const pendingPlan = planApproval?.id ?? null
  const planPanel = useRef<PlanPanelState>({ plan, pendingPlan, busy })
  /** The panel is open because a plan arrived, and the user hasn't since closed it or changed its tab. */
  const openedByPlan = useRef(false)
  useEffect(() => {
    const now = { plan, pendingPlan, busy }
    const move = planPanelMove(planPanel.current, now, openedByPlan.current && panelOpen && panelTab === 'plan')
    planPanel.current = now
    if (move === 'open') {
      setPanelTab('plan')
      setPanelOpen(true)
      openedByPlan.current = true
    } else if (move === 'close') {
      setPanelOpen(false)
      openedByPlan.current = false
    }
  }, [plan, pendingPlan, busy, panelOpen, panelTab])
  // A different chat starts from its own state: the panel open only with a plan waiting.
  // The chat the first message just made from the draft is the same conversation: the panel stays.
  useEffect(() => {
    planPanel.current = { plan, pendingPlan, busy }
    setAgentId(null)
    if (id && id === created.current) {
      created.current = null
      return
    }
    openedByPlan.current = !!pendingPlan
    setPanelOpen(!!pendingPlan)
    setPanelTab('plan')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])

  const setModel = useCallback((m: string) => (id ? void api.chats.setModel(id, m) : setDraftModel(m)), [id])
  const setThinking = useCallback((t: ThinkingChoice | undefined) => (id ? void api.chats.setThinking(id, t ?? null) : setDraftThinking(t)), [id])
  const setMode = useCallback(
    (m: ChatMode) => {
      if (m === 'plan') return id ? void api.chats.setPlan(id, true) : setDraftSetup((s) => ({ ...s, plan: true }))
      // Manual or Accept edits leaves plan mode.
      if (id) return void api.chats.setPermissionMode(id, m)
      setDraftSetup((s) => ({ ...s, plan: undefined, permissionMode: m === 'manual' ? undefined : m }))
    },
    [id]
  )
  const setProject = useCallback(
    (folder: string | undefined) => (id ? void api.chats.setProject(id, folder ?? null) : setDraftSetup((s) => ({ ...s, project: folder }))),
    [id]
  )
  const onSend = useCallback(
    (text: string, attachments: ChatAttachment[]): Promise<unknown> | void => {
      if (/^\/new\s*$/i.test(text)) return select(null)
      // With the plan waiting, what you type is what should change: planning goes on.
      if (planApproval && text.trim()) return api.chats.answerQuestion(planApproval.id, text.trim())
      return send(text, model, attachments, id ? undefined : draftThinking, id ? undefined : draftSetup)
    },
    [select, send, model, id, draftThinking, draftSetup, planApproval]
  )
  const onCompact = useCallback(() => void compact(), [compact])
  const onNew = useCallback(() => select(null), [select])
  const onNewInProject = useCallback(
    (folder: string) => {
      select(null)
      setDraftSetup((s) => ({ ...s, project: folder }))
      setPeek(null)
      if (!docked) setPaneOpen(false)
    },
    [select, docked]
  )
  const showPlan = useCallback(() => {
    setPanelTab('plan')
    setPanelOpen(true)
  }, [])
  // An agent pill or answer in the chat opens that sub-agent in the side panel.
  const openAgent = useCallback((agent: string) => {
    setAgentId(agent)
    setPanelTab('agents')
    setPanelOpen(true)
  }, [])
  const agents = useMemo(() => chat?.agents ?? [], [chat?.agents])
  const agentPanel = useMemo(() => (panelAllowed ? { open: openAgent, agents } : null), [panelAllowed, openAgent, agents])

  const composerEl = (
    <ChatComposer
      composerRef={composer}
      chatId={id}
      busy={busy}
      hasThread={hasThread}
      model={model}
      thinking={thinking}
      plan={plan}
      mode={mode}
      project={project}
      recentProjects={recentProjects}
      version={version}
      queued={queued}
      planApproval={planApproval}
      onShowPlan={showPlan}
      onSend={onSend}
      onStop={stop}
      onQueue={queue}
      onSteer={steer}
      onUnqueue={unqueue}
      onCompact={onCompact}
      setModel={setModel}
      setThinking={setThinking}
      setMode={setMode}
      setProject={setProject}
    />
  )

  const leftWidth = SHELL.pad + SHELL.rail + SHELL.pad + (docked ? listWidth + SHELL.pad : 0)
  const tabLabel = PANEL_TABS.find((t) => t.id === panelTab)?.label ?? 'Plan'

  return (
    <TooltipProvider>
      <McpAppPanelProvider chatId={hasThread ? chat!.id : null}>
        <div className="flex h-full flex-col">
          <SplitBar
            leftWidth={leftWidth}
            left={
              <BarButton title="Show or hide the side pane (Ctrl B)" onClick={togglePane}>
                <PanelLeft />
              </BarButton>
            }
            middle={
              <ChatTitle
                title={hasThread ? chat!.title : 'New chat'}
                project={project}
                chatId={hasThread ? chat!.id : null}
                localOnly={localOnly}
                busy={busy}
                onCompact={onCompact}
                onDeleted={onNew}
                panelOpen={panelVisible}
                onOpenPanel={() => setPanelOpen(true)}
              />
            }
            rightWidth={panelVisible ? panelWidth + SHELL.pad : undefined}
            right={
              panelVisible ? (
                <>
                  <span className="glass-chip no-drag ms-0 inline-flex h-[30px] items-center gap-2 rounded-[10px] ps-2.5 pe-1.5 text-[13px] font-medium">
                    <PanelTabIcon tab={panelTab} />
                    {tabLabel}
                    <button type="button" title="Close the side panel" aria-label="Close the side panel" className="grid size-5 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground" onClick={() => setPanelOpen(false)}>
                      <X className="size-3" />
                    </button>
                  </span>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <BarButton title="Open another tab">
                        <Plus />
                      </BarButton>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" className="w-44">
                      {PANEL_TABS.map((t) => (
                        <DropdownMenuItem key={t.id} onSelect={() => setPanelTab(t.id)}>
                          <PanelTabIcon tab={t.id} /> {t.label}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </>
              ) : undefined
            }
          />

          <div className="relative flex min-h-0 flex-1" style={{ gap: SHELL.pad, padding: `0 ${SHELL.pad}px ${SHELL.pad}px` }}>
            <Rail view={paneOpen ? paneView : peek} onNew={onNew} onView={openView} onHover={hoverRail} chatId={hasThread ? chat!.id : null} />
            {docked && (
              <SidePane ref={pane} view={paneView} chats={chats} activeId={chatId} docked onSelect={pick} onNew={onNew} onNewInProject={onNewInProject} onTogglePin={togglePin} resize={listResize} />
            )}

            <main className="glass-panel relative flex min-w-0 flex-1 flex-col overflow-hidden">
              {chats === null ? (
                <div className="grid flex-1 place-items-center">
                  <ProfileMark size={88} mode="launch" />
                </div>
              ) : hasThread ? (
                <>
                  <McpAppFullScreen>
                    <ChatAgents.Provider value={agents}>
                    <AgentPanel.Provider value={agentPanel}>
                    <OpenChat.Provider value={select}>
                    <MessageList
                      chatId={chat!.id}
                      messages={chat!.messages}
                      busy={busy}
                      onRetry={retry}
                      compaction={chat!.compaction}
                      compacting={compacting}
                      approval={approval}
                      planInComposer
                      planInPanel={panelVisible && panelTab === 'plan'}
                      className="[mask-image:linear-gradient(to_bottom,black_calc(100%-28px),transparent)]"
                    />
                    </OpenChat.Provider>
                    </AgentPanel.Provider>
                    </ChatAgents.Provider>
                  </McpAppFullScreen>
                  {/* The box sits under the thread: messages end above it and never scroll behind it. */}
                  <div className="shrink-0 px-6 pb-4">{composerEl}</div>
                </>
              ) : (
                <Hero composer={composerEl} onStarter={(text) => composer.current?.insert(text)} onPickFolder={setProject} />
              )}
            </main>

            {panelVisible && (
              <SidePanel
                tab={panelTab}
                onTab={setPanelTab}
                chat={hasThread ? chat : null}
                chats={chats ?? []}
                approval={approval}
                planMode={plan}
                project={project}
                agentId={agentId}
                onAgent={setAgentId}
                onOpenChat={select}
                resize={panelResize}
              />
            )}
            <McpAppSidePanel />

            {floating && (
              <>
                {paneOpen && <div className="absolute inset-0 z-20" aria-hidden onClick={() => setPaneOpen(false)} />}
                <SidePane
                  ref={pane}
                  view={shownView}
                  chats={chats}
                  activeId={chatId}
                  docked={false}
                  onSelect={pick}
                  onNew={onNew}
                  onNewInProject={onNewInProject}
                  onTogglePin={togglePin}
                  onHover={peek ? hoverPane : undefined}
                  resize={listResize}
                />
              </>
            )}
          </div>
        </div>
      </McpAppPanelProvider>
      <Toaster position="bottom-right" />
    </TooltipProvider>
  )
}

function PanelTabIcon({ tab }: { tab: PanelTab }) {
  const Icon = PANEL_TABS.find((t) => t.id === tab)?.icon ?? ListTodo
  return <Icon className="size-[13px] text-primary" />
}

/** The middle of the bar: the chat's title and project, then More and Share (and the side panel toggle). */
function ChatTitle({
  title,
  project,
  chatId,
  localOnly,
  busy,
  onCompact,
  onDeleted,
  panelOpen,
  onOpenPanel
}: {
  title: string
  project?: string
  chatId: string | null
  /** Only local models answered: it's on this computer until synced. */
  localOnly: boolean
  busy: boolean
  onCompact: () => void
  onDeleted: () => void
  panelOpen: boolean
  onOpenPanel: () => void
}) {
  const [confirm, setConfirm] = useState(false)
  return (
    <>
      <div className="flex min-w-0 items-center gap-1.5 ps-4 text-[13.5px] font-semibold whitespace-nowrap">
        <span className="min-w-0 truncate">{title}</span>
        {project && (
          <span className="shrink-0 font-normal text-muted-foreground" title={project}>
            · {folderName(project)}
          </span>
        )}
      </div>
      <span className="min-w-4 flex-1" />
      {chatId && (
        <>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <BarButton title="More">
                <Ellipsis />
              </BarButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              <DropdownMenuItem disabled={busy} onSelect={onCompact}>
                <FoldVertical /> Compact the conversation
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void api.chats.export(chatId)}>
                <Download /> Export…
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={() => setConfirm(true)}>
                <Trash2 /> Delete chat
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          {localOnly && (
            <button
              type="button"
              title="Only local models answered in this chat, so it's only on this computer. Sync saves it to your account."
              onClick={() =>
                void api.sync
                  .chat(chatId)
                  .then((status) => {
                    const outcome = syncOutcome(status)
                    if (outcome.ok) toast.success(outcome.message)
                    else toast.error(outcome.message)
                  })
                  .catch((err) => toast.error(errorMessage(err)))
              }
              className="glass-chip no-drag ms-1.5 inline-flex h-[30px] items-center gap-1.5 rounded-[10px] px-3 text-[13px] font-medium transition-colors hover:bg-accent"
            >
              <CloudUpload className="size-3.5" /> Sync
            </button>
          )}
          <button
            type="button"
            title="Share: save this chat as a file"
            onClick={() => void api.chats.export(chatId)}
            className="glass-chip no-drag mx-1.5 inline-flex h-[30px] items-center gap-1.5 rounded-[10px] px-3 text-[13px] font-medium transition-colors hover:bg-accent"
          >
            <Share className="size-3.5" /> Share
          </button>
        </>
      )}
      {!panelOpen && (
        <BarButton title="Open the side panel" onClick={onOpenPanel}>
          <PanelRight />
        </BarButton>
      )}
      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete chat?</AlertDialogTitle>
            <AlertDialogDescription>"{title}" will be permanently deleted.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                setConfirm(false)
                if (chatId) void api.chats.delete(chatId)
                onDeleted()
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

const STARTERS: { icon: ReactNode; label: string; text?: string; folder?: boolean }[] = [
  { icon: <Folder />, label: 'Summarise a folder', text: 'Summarise what is in this folder: what it is for and how it is organised.', folder: true },
  { icon: <Wrench />, label: 'Fix a failing test', text: 'A test is failing. Find out why and fix it: ' },
  { icon: <ListTodo />, label: 'Plan a feature with /plan', text: '/plan ' },
  { icon: <Monitor />, label: 'Explain my screen', text: 'Look at my screen and explain what I am looking at.' }
]

/** A new chat: a greeting, the chat box and a few ways to start. */
function Hero({ composer, onStarter, onPickFolder }: { composer: ReactNode; onStarter: (text: string) => void; onPickFolder: (folder: string) => void }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-[22px] overflow-y-auto px-6 pb-[7%]">
      <div className="flex flex-col items-center gap-3 text-center">
        <h1 className="text-[36px] leading-[1.1] font-semibold tracking-[-0.03em]">Good to see you. What’s next?</h1>
        <p className="text-muted-foreground">Ask, attach a project folder, or begin with /plan.</p>
      </div>
      {/* Above the starters, so the / menu that opens under the box covers them. */}
      <div className="relative z-20 w-full">{composer}</div>
      <div className="relative z-0 flex max-w-[680px] flex-wrap justify-center gap-2">
        {STARTERS.map((s) => (
          <button
            key={s.label}
            type="button"
            onClick={() => {
              if (s.folder) void api.chats.pickFolder().then((folder) => folder && (onPickFolder(folder), onStarter(s.text!)))
              else onStarter(s.text!)
            }}
            className="glass-chip inline-flex items-center gap-[7px] rounded-[10px] px-3 py-[7px] text-[13px] text-muted-foreground backdrop-blur-[18px] transition-colors hover:text-foreground [&_svg]:size-3.5"
          >
            {s.icon}
            {s.label}
          </button>
        ))}
      </div>
    </div>
  )
}

const ChatComposer = memo(function ChatComposer(props: {
  composerRef: React.RefObject<ComposerHandle | null>
  chatId: string | null
  busy: boolean
  hasThread: boolean
  model: string
  thinking: ThinkingChoice | undefined
  plan: boolean
  mode: ChatMode
  project: string | undefined
  recentProjects: string[]
  version: string
  queued: ReturnType<typeof useChat>['queued']
  planApproval: ApprovalRequest | null
  onShowPlan: () => void
  onSend: (text: string, attachments: ChatAttachment[]) => Promise<unknown> | void
  onStop: () => void
  onQueue: ReturnType<typeof useChat>['queue']
  onSteer: ReturnType<typeof useChat>['steer']
  onUnqueue: ReturnType<typeof useChat>['unqueue']
  onCompact: () => void
  setModel: (m: string) => void
  setThinking: (t: ThinkingChoice | undefined) => void
  setMode: (m: ChatMode) => void
  setProject: (folder: string | undefined) => void
}) {
  const { chatId, busy, hasThread, model, planApproval } = props
  return (
    <Composer
      ref={props.composerRef}
      busy={busy}
      autoFocus
      size={hasThread ? 'default' : 'hero'}
      placeholder={planApproval ? 'Or tell me what to change…' : props.plan ? 'Ask about the plan or change a step…' : hasThread ? 'Reply…' : 'Ask anything, or type / for commands'}
      onSend={props.onSend}
      onStop={props.onStop}
      onQueue={chatId ? props.onQueue : undefined}
      plugins
      chatId={chatId}
      mode={props.mode}
      onModeChange={props.setMode}
      project={props.project}
      recentProjects={props.recentProjects}
      onProjectChange={props.setProject}
      sheet={planApproval ? <PlanSheet request={planApproval} onKeepPlanning={() => props.composerRef.current?.focus()} onShowPlan={props.onShowPlan} /> : undefined}
      above={<QueuedMessages items={props.queued} busy={busy} onSteer={props.onSteer} onRemove={props.onUnqueue} />}
      toolbar={<ModelPill model={model} onModel={props.setModel} thinking={props.thinking} onThinking={props.setThinking} />}
      status={
        <>
          <PluginStatusItems />
          <ContextRing chatId={hasThread ? chatId : null} model={model} version={props.version} onCompact={props.onCompact} />
        </>
      }
    />
  )
})
