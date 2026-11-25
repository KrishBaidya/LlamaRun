import { memo, useMemo } from 'react'
import { AlertCircle, Check, FileText, Folder, Plug } from 'lucide-react'
import type { ApprovalRequest, ChatMessage } from '@shared/types'
import { Markdown } from '@/components/LazyMarkdown'
import { folderName } from '@/components/chat/ProjectPicker'
import { cn } from '@/lib/utils'
import { SHELL } from '@/components/shell/SplitBar'
import { activityOf, contextOf, planOf, type StepStatus } from '@shared/planState'

export type PanelTab = 'plan' | 'activity' | 'context'

export const PANEL_TABS: { id: PanelTab; label: string }[] = [
  { id: 'plan', label: 'Plan' },
  { id: 'activity', label: 'Activity' },
  { id: 'context', label: 'Context' }
]

function StepDot({ status, n }: { status: StepStatus; n: number }) {
  return (
    <span
      className={cn(
        'grid size-5 shrink-0 place-items-center rounded-full border-[1.5px] border-border text-[10.5px] font-semibold text-muted-foreground',
        status === 'done' && 'border-primary bg-primary text-primary-foreground',
        status === 'running' && 'step-running border-primary border-t-transparent'
      )}
    >
      {status === 'done' ? <Check className="size-3" strokeWidth={2.6} /> : status === 'pending' ? n : null}
    </span>
  )
}

function PlanTab({ messages, approval, planMode }: { messages: ChatMessage[]; approval: ApprovalRequest | null; planMode: boolean }) {
  const plan = useMemo(() => planOf(messages, approval), [messages, approval])
  if (!plan)
    return (
      <p className="text-[13px] leading-relaxed text-muted-foreground">
        {planMode ? 'Llama Run is reading and planning. The plan appears here, with each step’s progress once you run it.' : 'No plan in this chat yet. Type /plan to plan before anything changes.'}
      </p>
    )
  const done = plan.steps.filter((s) => s.status === 'done').length
  const running = plan.steps.findIndex((s) => s.status === 'running')
  const at = running >= 0 ? running + 1 : done
  return (
    <>
      <div>
        <div className="mb-1.5 flex items-baseline justify-between gap-3 text-[12.5px]">
          <b className="min-w-0 text-sm font-semibold">{plan.title}</b>
          {plan.steps.length > 0 && (
            <span className="shrink-0 text-muted-foreground">{plan.pending ? `${plan.steps.length} steps` : `${at} of ${plan.steps.length}`}</span>
          )}
        </div>
        {plan.steps.length > 0 && (
          <div className="h-1.5 overflow-hidden rounded-full bg-border">
            <i className="block h-full rounded-full bg-primary transition-[width]" style={{ width: `${(done / plan.steps.length) * 100}%` }} />
          </div>
        )}
      </div>
      {plan.steps.length > 0 && (
        <ol className="flex flex-col gap-2.5">
          {plan.steps.map((s, i) => (
            <li key={i} className="grid grid-cols-[20px_minmax(0,1fr)] gap-2.5 text-[13px]">
              <StepDot status={s.status} n={i + 1} />
              <div className={cn('min-w-0 leading-5', s.status === 'running' && 'font-medium')}>
                {s.text}
                {s.status === 'running' && <small className="block text-[11.5px] font-normal text-muted-foreground">Running</small>}
              </div>
            </li>
          ))}
        </ol>
      )}
      {plan.pending && plan.text && (
        <div className="border-t border-border pt-3">
          <div className="mb-1 text-[11.5px] font-semibold text-muted-foreground">The plan</div>
          <Markdown text={plan.text} className="text-[13.5px] leading-[1.6]" />
        </div>
      )}
    </>
  )
}

function ActivityTab({ messages }: { messages: ChatMessage[] }) {
  const items = useMemo(() => activityOf(messages), [messages])
  if (!items.length) return <p className="text-[13px] text-muted-foreground">Tool calls in this chat show up here as they run.</p>
  return (
    <ol className="flex flex-col gap-1.5">
      {items.map((t) => (
        <li key={t.id} className="flex min-w-0 items-center gap-2 text-[12.5px]">
          {t.status === 'running' ? (
            <span className="step-running size-3.5 shrink-0 rounded-full border-2 border-(--accent-soft) border-t-primary" />
          ) : t.status === 'error' ? (
            <AlertCircle className="size-3.5 shrink-0 text-destructive" />
          ) : (
            <Check className="size-3.5 shrink-0 text-(--ok)" />
          )}
          <b className="shrink-0 font-mono text-[12px] font-medium">{t.name}</b>
          <span className="min-w-0 truncate text-muted-foreground">{t.hint}</span>
        </li>
      ))}
    </ol>
  )
}

function Chip({ icon, children, title }: { icon: React.ReactNode; children: React.ReactNode; title?: string }) {
  return (
    <span title={title} className="glass-chip inline-flex max-w-full items-center gap-1.5 rounded-lg px-2 py-0.5 font-mono text-[11.5px] [&_svg]:size-3 [&_svg]:shrink-0 [&_svg]:text-muted-foreground">
      {icon}
      <span className="truncate">{children}</span>
    </span>
  )
}

function ContextTab({ messages, project }: { messages: ChatMessage[]; project?: string }) {
  const ctx = useMemo(() => contextOf(messages, project), [messages, project])
  const name = (p: string): string => p.split(/[\\/]/).pop() || p
  if (!ctx.folder && !ctx.files.length && !ctx.servers.length)
    return <p className="text-[13px] text-muted-foreground">The folder, files and MCP servers this chat uses show up here.</p>
  return (
    <div className="flex flex-wrap gap-1.5">
      {ctx.folder && (
        <Chip icon={<Folder />} title={ctx.folder}>
          {folderName(ctx.folder)}
        </Chip>
      )}
      {ctx.files.map((f) => (
        <Chip key={f} icon={<FileText />} title={f}>
          {name(f)}
        </Chip>
      ))}
      {ctx.servers.map((s) => (
        <Chip key={s} icon={<Plug />}>
          {s} MCP
        </Chip>
      ))}
    </div>
  )
}

/**
 * The side panel on the right: the plan with live step progress, tool activity and
 * what is in context. It opens by itself on /plan and closes when Plan mode ends.
 */
export const SidePanel = memo(function SidePanel({
  tab,
  onTab,
  messages,
  approval,
  planMode,
  project
}: {
  tab: PanelTab
  onTab: (tab: PanelTab) => void
  messages: ChatMessage[]
  approval: ApprovalRequest | null
  planMode: boolean
  project?: string
}) {
  return (
    <aside className="glass-side flex min-h-0 shrink-0 flex-col" style={{ width: SHELL.panel }} aria-label="Side panel">
      <div className="flex gap-1 border-b border-border px-2.5 pt-2.5" role="tablist">
        {PANEL_TABS.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => onTab(t.id)}
            className={cn(
              '-mb-px border-b-2 border-transparent px-2.5 py-2 text-[13px] font-medium text-muted-foreground transition-colors hover:text-foreground',
              tab === t.id && 'border-primary text-foreground'
            )}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto p-3.5">
        {tab === 'plan' && <PlanTab messages={messages} approval={approval} planMode={planMode} />}
        {tab === 'activity' && <ActivityTab messages={messages} />}
        {tab === 'context' && <ContextTab messages={messages} project={project} />}
        {tab === 'plan' && <InContext messages={messages} project={project} />}
      </div>
    </aside>
  )
})

/** "In context" under the plan, as in the design: the chips from the Context tab. */
function InContext({ messages, project }: { messages: ChatMessage[]; project?: string }) {
  const ctx = useMemo(() => contextOf(messages, project), [messages, project])
  if (!ctx.folder && !ctx.files.length && !ctx.servers.length) return null
  return (
    <div className="mt-1 flex flex-col gap-2">
      <div className="text-[11.5px] font-semibold text-muted-foreground">In context</div>
      <ContextTab messages={messages} project={project} />
    </div>
  )
}

