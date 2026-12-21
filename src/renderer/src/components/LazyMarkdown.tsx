import { lazy, memo, Suspense } from 'react'
import { markdownBlocks } from '@shared/markdownBlocks'
import { cn } from '@/lib/utils'

const load = () => import('./markdown')
const Real = lazy(() => load().then((m) => ({ default: m.Markdown })))

// Fetch the renderer once the window is idle, so the first reply rarely waits for it.
if (typeof window !== 'undefined') (window.requestIdleCallback ?? setTimeout)(() => void load())

/**
 * Markdown, with the parser and highlighter loaded on first use instead of when
 * the window opens. Until then the text shows as it is.
 *
 * While a reply streams, each finished paragraph is parsed once and kept; only
 * the paragraph still being written is parsed again as text arrives.
 */
export const Markdown = memo(function Markdown({ text, className, streaming, offline }: { text: string; className?: string; streaming?: boolean; offline?: boolean }) {
  return (
    <Suspense fallback={<div className={cn('markdown whitespace-pre-wrap', className)}>{text}</div>}>
      {streaming ? (
        <div className="flex flex-col">
          {markdownBlocks(text).map((block, i) => (
            <Real key={i} text={block} className={className} offline={offline} />
          ))}
        </div>
      ) : (
        <Real text={text} className={className} offline={offline} />
      )}
    </Suspense>
  )
})
