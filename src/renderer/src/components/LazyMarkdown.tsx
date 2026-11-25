import { lazy, memo, Suspense } from 'react'
import { cn } from '@/lib/utils'

const load = () => import('./markdown')
const Real = lazy(() => load().then((m) => ({ default: m.Markdown })))

// Fetch the renderer once the window is idle, so the first reply rarely waits for it.
if (typeof window !== 'undefined') (window.requestIdleCallback ?? setTimeout)(() => void load())

/**
 * Markdown, with the parser and highlighter loaded on first use instead of when
 * the window opens. Until then the text shows as it is.
 */
export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
  return (
    <Suspense fallback={<div className={cn('markdown whitespace-pre-wrap', className)}>{text}</div>}>
      <Real text={text} className={className} />
    </Suspense>
  )
})
