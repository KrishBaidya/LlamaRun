import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FoldVertical, MessageSquare } from 'lucide-react'
import type { ChatAttachment, ChatSetup, ThinkingChoice } from '@shared/types'
import { PlanToggle } from '@/components/chat/PlanToggle'
import { McpAppFullScreen, McpAppPanelProvider, McpAppSidePanel } from '@/components/chat/McpApp'
import { ProjectPicker } from '@/components/chat/ProjectPicker'
import { Composer, type ComposerHandle } from '@/components/chat/Composer'
import { ContextRing } from '@/components/chat/ContextRing'
import { MessageList } from '@/components/chat/MessageList'
import { ModelPicker } from '@/components/chat/ModelPicker'
import { QueuedMessages } from '@/components/chat/QueuedMessages'
import { ThinkingPicker } from '@/components/chat/ThinkingPicker'
import { PluginStatusItems } from '@/components/plugins/surfaces'
import { TitleBar } from '@/components/TitleBar'
import { Button } from '@/components/ui/button'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useChat, useChatList } from '@/hooks/use-chat'
import { api, useIpcEvent, useSettings } from '@/hooks/use-llamarun'
import { ChatSidebar } from './ChatSidebar'

function initialChatId(): string | null {
  const m = /^#\/c\/(.+)$/.exec(window.location.hash)
  return m ? decodeURIComponent(m[1]) : null
}

export function ChatApp() {
  const [settings] = useSettings()
  const chats = useChatList()
  const [chatId, setChatId] = useState<string | null>(initialChatId)
  const [draftModel, setDraftModel] = useState('')
  const [draftThinking, setDraftThinking] = useState<ThinkingChoice | undefined>()
  const [draftSetup, setDraftSetup] = useState<ChatSetup>({})
  const composer = useRef<ComposerHandle>(null)

  const select = useCallback((id: string | null) => {
    setChatId(id)
    history.replaceState(null, '', id ? `#/c/${encodeURIComponent(id)}` : '#/')
    requestAnimationFrame(() => composer.current?.focus())
  }, [])

  const { chat, busy, compacting, approval, send, compact, stop, retry, resume, error, queued, queue, steer, unqueue } = useChat(chatId, select)

  useEffect(() => {
    if (settings) setDraftModel((m) => m || settings.selectedModel)
  }, [settings])

  useIpcEvent(
    'chat:open',
    useCallback((id: string | null) => select(id), [select])
  )

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') {
        e.preventDefault()
        select(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [select])

  // Everything the composer shows comes from these, which don't change while a reply streams in,
  // so the composer (and its pickers) skip re-rendering on every token.
  const id = chat?.id ?? null
  const model = chat?.model || draftModel
  // Before the chat exists, the choices wait here and go with its first message.
  const thinking = chat ? chat.thinking : draftThinking
  const plan = chat ? !!chat.plan : !!draftSetup.plan
  const project = chat ? chat.project : draftSetup.project
  const hasThread = !!chat?.messages.length
  const last = chat?.messages[chat.messages.length - 1]
  const version = `${id}:${chat?.messages.length}:${last?.status}:${chat?.compaction?.createdAt ?? 0}`
  const recentProjects = useMemo(() => [...new Set((chats ?? []).map((c) => c.project).filter((p): p is string => !!p))], [chats])

  const setModel = useCallback((m: string) => (id ? void api.chats.setModel(id, m) : setDraftModel(m)), [id])
  const setThinking = useCallback((t: ThinkingChoice | undefined) => (id ? void api.chats.setThinking(id, t ?? null) : setDraftThinking(t)), [id])
  const setPlan = useCallback((p: boolean) => (id ? void api.chats.setPlan(id, p) : setDraftSetup((s) => ({ ...s, plan: p }))), [id])
  const setProject = useCallback(
    (folder: string | undefined) => (id ? void api.chats.setProject(id, folder ?? null) : setDraftSetup((s) => ({ ...s, project: folder }))),
    [id]
  )
  const onSend = useCallback(
    (text: string, attachments: ChatAttachment[]): Promise<unknown> | void => {
      if (/^\/new\s*$/i.test(text)) return select(null)
      return send(text, model, attachments, id ? undefined : draftThinking, id ? undefined : draftSetup)
    },
    [select, send, model, id, draftThinking, draftSetup]
  )
  const onCompact = useCallback(() => void compact(), [compact])
  const onNew = useCallback(() => select(null), [select])

  const composerEl = (
    <ChatComposer
      composerRef={composer}
      chatId={id}
      busy={busy}
      hasThread={hasThread}
      model={model}
      thinking={thinking}
      plan={plan}
      project={project}
      recentProjects={recentProjects}
      version={version}
      queued={queued}
      onSend={onSend}
      onStop={stop}
      onQueue={queue}
      onSteer={steer}
      onUnqueue={unqueue}
      onCompact={onCompact}
      setModel={setModel}
      setThinking={setThinking}
      setPlan={setPlan}
      setProject={setProject}
    />
  )

  return (
    <TooltipProvider>
      <McpAppPanelProvider chatId={hasThread ? chat!.id : null}>
      <div className="flex h-full">
        <ChatSidebar chats={chats} activeId={chatId} onSelect={select} onNew={onNew} />
        <main className="flex min-w-0 flex-1 flex-col">
          <TitleBar>
            <span className="min-w-0 truncate text-sm font-medium">{hasThread ? chat!.title : 'New chat'}</span>
            {hasThread && (
              <Button
                variant="ghost"
                size="sm"
                className="no-drag ms-auto h-7 text-xs text-muted-foreground"
                title="Summarise older messages to free up context (/compact)"
                disabled={busy}
                onClick={() => void compact()}
              >
                <FoldVertical className="size-3.5" /> Compact
              </Button>
            )}
          </TitleBar>

          {hasThread ? (
            <>
              <McpAppFullScreen>
                <MessageList
                  chatId={chat!.id}
                  messages={chat!.messages}
                  busy={busy}
                  onRetry={retry}
                  onContinue={resume}
                  compaction={chat!.compaction}
                  compacting={compacting}
                  approval={approval}
                />
              </McpAppFullScreen>
              <div className="px-5 pb-5">
                {error && <p className="mx-auto mb-2 max-w-3xl px-2 text-xs text-destructive">{error}</p>}
                {composerEl}
              </div>
            </>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-6 px-5 pb-[12vh]">
              <div className="flex flex-col items-center gap-3 text-center">
                <div className="flex size-11 items-center justify-center rounded-2xl bg-linear-to-br from-[#ff00cc]/80 to-[#333399]/80 text-white shadow-lg">
                  <MessageSquare className="size-5" />
                </div>
                <h1 className="text-2xl font-semibold tracking-tight">What can I help with?</h1>
              </div>
              {composerEl}
              {error && <p className="text-xs text-destructive">{error}</p>}
            </div>
          )}
        </main>
        <McpAppSidePanel />
      </div>
      </McpAppPanelProvider>
      <Toaster position="bottom-right" />
    </TooltipProvider>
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
  project: string | undefined
  recentProjects: string[]
  version: string
  queued: ReturnType<typeof useChat>['queued']
  onSend: (text: string, attachments: ChatAttachment[]) => Promise<unknown> | void
  onStop: () => void
  onQueue: ReturnType<typeof useChat>['queue']
  onSteer: ReturnType<typeof useChat>['steer']
  onUnqueue: ReturnType<typeof useChat>['unqueue']
  onCompact: () => void
  setModel: (m: string) => void
  setThinking: (t: ThinkingChoice | undefined) => void
  setPlan: (p: boolean) => void
  setProject: (folder: string | undefined) => void
}) {
  const { chatId, busy, hasThread, model } = props
  return (
    <Composer
      ref={props.composerRef}
      busy={busy}
      autoFocus
      size={hasThread ? 'default' : 'hero'}
      placeholder={hasThread ? 'Reply…' : 'Ask anything…'}
      onSend={props.onSend}
      onStop={props.onStop}
      onQueue={chatId ? props.onQueue : undefined}
      plugins
      chatId={chatId}
      above={<QueuedMessages items={props.queued} busy={busy} onSteer={props.onSteer} onRemove={props.onUnqueue} />}
      toolbar={
        <>
          <ModelPicker value={model} onChange={props.setModel} />
          <ThinkingPicker model={model} value={props.thinking} onChange={props.setThinking} />
          <ProjectPicker value={props.project} recent={props.recentProjects} onChange={props.setProject} />
          <PlanToggle value={props.plan} onChange={props.setPlan} />
        </>
      }
      status={
        <>
          <PluginStatusItems />
          <ContextRing chatId={hasThread ? chatId : null} model={model} version={props.version} onCompact={props.onCompact} />
        </>
      }
    />
  )
})
