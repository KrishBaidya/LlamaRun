import { lazy, memo, Suspense, useEffect, useReducer, useRef } from 'react'
import { markdownBlocks } from '@shared/markdownBlocks'
import { cn } from '@/lib/utils'

const load = () => import('./markdown')
const Real = lazy(() => load().then((m) => ({ default: m.Markdown })))

// Fetch the renderer once the window is idle, so the first reply rarely waits for it.
if (typeof window !== 'undefined') (window.requestIdleCallback ?? setTimeout)(() => void load())

/** A block this long (characters), a big code block mostly, takes milliseconds to parse and colour: while it grows it is drawn this often (ms). */
const LONG_BLOCK = 6_000
const LONG_BLOCK_MS = 150

/** A long block still being written: drawn a few times a second instead of on every token. */
function GrowingBlock({ text, ...props }: { text: string; className?: string; offline?: boolean }) {
  const drawn = useRef({ text, at: performance.now() })
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  if (performance.now() - drawn.current.at >= LONG_BLOCK_MS) drawn.current = { text, at: performance.now() }
  const behind = drawn.current.text !== text
  useEffect(() => {
    if (!behind) return
    const timer = setTimeout(redraw, LONG_BLOCK_MS)
    return () => clearTimeout(timer)
  }, [behind, text])
  return <Real text={drawn.current.text} {...props} />
}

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
          {markdownBlocks(text).map((block, i, all) =>
            i === all.length - 1 && block.length > LONG_BLOCK ? (
              <GrowingBlock key={i} text={block} className={className} offline={offline} />
            ) : (
              <Real key={i} text={block} className={className} offline={offline} />
            )
          )}
        </div>
      ) : (
        <Real text={text} className={className} offline={offline} />
      )}
    </Suspense>
  )
})
