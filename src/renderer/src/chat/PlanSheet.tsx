import { useMemo } from 'react'
import type { ApprovalRequest } from '@shared/types'
import { api } from '@/hooks/use-llamarun'
import { cn } from '@/lib/utils'
import { planSteps, planTitle } from '@shared/planState'

const BUTTON = 'inline-flex h-8 items-center rounded-[10px] border px-3 text-[13px] font-medium transition-colors'

/**
 * When the plan needs you, the chat box grows this sheet: what will happen and the
 * choices. Typing in the box and sending keeps planning with what you wrote.
 * It goes away once you answer.
 */
export function PlanSheet({ request, onKeepPlanning, onShowPlan }: { request: ApprovalRequest; onKeepPlanning: () => void; onShowPlan: () => void }) {
  const steps = useMemo(() => planSteps(request.detail).length, [request.detail])
  const title = useMemo(() => planTitle(request.detail), [request.detail])
  return (
    <div className="flex flex-col gap-2 border-b border-border px-4 py-3.5" role="group" aria-label="The plan is ready">
      <div className="flex min-w-0 items-baseline gap-2.5">
        <small className="shrink-0 text-xs font-semibold text-primary">The plan is ready</small>
        <b className="min-w-0 truncate text-[14.5px] font-semibold">{title}</b>
      </div>
      <div className="flex gap-3 font-mono text-xs text-muted-foreground">
        {steps > 0 && <span>{steps} steps</span>}
        <span>Nothing has changed yet</span>
      </div>
      <div className="flex flex-wrap gap-1.5">
        <button type="button" className={cn(BUTTON, 'border-transparent bg-primary text-primary-foreground hover:opacity-90')} onClick={() => void api.chats.answerApproval(request.id, 'once')}>
          Approve and run
        </button>
        <button type="button" className={cn(BUTTON, 'glass-chip hover:bg-accent')} onClick={onKeepPlanning} title="Type what should change in the box below, then send">
          Keep planning
        </button>
        <button type="button" className={cn(BUTTON, 'glass-chip hover:bg-accent')} onClick={() => void api.chats.answerApproval(request.id, 'deny')} title="Don’t run it; Plan mode stays on">
          Skip
        </button>
        <button type="button" className={cn(BUTTON, 'glass-chip hover:bg-accent')} onClick={onShowPlan}>
          Show plan
        </button>
      </div>
    </div>
  )
}
