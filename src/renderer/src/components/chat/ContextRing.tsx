import { useEffect, useState } from 'react'
import type { ContextBreakdown, ContextUsage } from '@shared/types'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { api } from '@/hooks/use-llamarun'
import { cn } from '@/lib/utils'
import { formatTokens } from '@shared/text'


const SOURCE: Record<ContextUsage['source'], string> = {
  model: "the model's own size",
  override: 'your override for this model',
  fallback: "the model doesn't report one, so 8K is assumed"
}

/** Where a request's tokens go: tools, instructions, conversation, attachments. */
function partsText(p: ContextBreakdown): string {
  const tools = `tools ${formatTokens(p.tools)} (${p.toolCount}${p.deferredTools ? `, ${p.deferredTools} more by name` : ''})`
  return [tools, `instructions ${formatTokens(p.instructions)}`, `conversation ${formatTokens(p.conversation)}`, p.attachments ? `attachments ${formatTokens(p.attachments)}` : '']
    .filter(Boolean)
    .join(' · ')
}

/**
 * How full the chat's model's context window is. Each model has its own
 * window; clicking compacts the chat now (like /compact).
 */
export function ContextRing({
  chatId,
  model,
  version,
  onCompact,
  className
}: {
  chatId: string | null
  model: string
  /** Changes whenever the conversation does, to re-measure. */
  version: string
  onCompact?: () => void
  className?: string
}) {
  // A measurement belongs to one chat and model: another chat (a new one, say) never shows it while its own loads.
  const key = `${chatId ?? 'new'}:${model}`
  const [measured, setMeasured] = useState<{ key: string; usage: ContextUsage } | null>(null)
  useEffect(() => {
    if (!model) return
    let alive = true
    const t = setTimeout(() => {
      void api.chats
        .contextUsage(chatId, model)
        .then((usage) => alive && setMeasured({ key, usage }))
        .catch(() => {})
    }, 250)
    return () => {
      alive = false
      clearTimeout(t)
    }
  }, [chatId, model, version, key])

  const usage = measured?.key === key ? measured.usage : null
  if (!usage) return null
  const r = 7
  const c = 2 * Math.PI * r
  const near = usage.compactAtTokens ? usage.used >= usage.compactAtTokens * 0.85 : usage.percent >= usage.compactAtPercent - 10
  const last = usage.requests?.[usage.requests.length - 1]
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={`Context ${usage.percent}% full`}
          onClick={chatId ? onCompact : undefined}
          className={cn('flex size-7 items-center justify-center rounded-full text-muted-foreground hover:bg-accent', className)}
        >
          <svg viewBox="0 0 18 18" className="size-4 -rotate-90">
            <circle cx="9" cy="9" r={r} fill="none" stroke="currentColor" strokeOpacity={0.2} strokeWidth="2.2" />
            <circle
              cx="9"
              cy="9"
              r={r}
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeDasharray={c}
              strokeDashoffset={c * (1 - Math.max(0.02, usage.percent / 100))}
              className={near ? 'text-primary' : 'text-muted-foreground'}
            />
          </svg>
        </button>
      </TooltipTrigger>
      <TooltipContent className="max-w-64 text-xs">
        <p className="font-medium">
          {usage.percent}% of context used · {formatTokens(usage.used)} / {formatTokens(usage.tokens)}
        </p>
        {usage.breakdown && (
          <p className="text-muted-foreground">
            Next message: {partsText(usage.breakdown)}
          </p>
        )}
        {last && (
          <p className="text-muted-foreground">
            Last request: {formatTokens(last.inputTokens)} in{last.cachedInputTokens ? ` (${formatTokens(last.cachedInputTokens)} cached)` : ''}
            {last.parts ? ` · ${partsText(last.parts)}` : ''}
          </p>
        )}
        {usage.spent && usage.spent.requests > 0 && (
          <p className="text-muted-foreground">
            Used so far: {formatTokens(usage.spent.inputTokens)} in{usage.spent.cachedInputTokens ? ` (${formatTokens(usage.spent.cachedInputTokens)} cached)` : ''} ·{' '}
            {formatTokens(usage.spent.outputTokens)} out over {usage.spent.requests} request{usage.spent.requests === 1 ? '' : 's'}
          </p>
        )}
        <p className="text-muted-foreground">
          Window: {SOURCE[usage.source]}. Auto-compacts at {usage.compactAtTokens ? `${formatTokens(usage.compactAtTokens)} tokens` : `${usage.compactAtPercent}%`}.
        </p>
        {chatId && <p className="text-muted-foreground">Click to compact now.</p>}
      </TooltipContent>
    </Tooltip>
  )
}
