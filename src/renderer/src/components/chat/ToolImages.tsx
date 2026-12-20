import { useEffect, useState } from 'react'
import type { ToolImage } from '@shared/types'
import { ZoomableImage } from '@/components/HtmlPreview'
import { api } from '@/hooks/use-llamarun'
import { cn } from '@/lib/utils'

/**
 * Images on screen, read from disk once while anything shows them (a picture in
 * the chat and in a sub-agent's view in the side panel share one read). Each is
 * let go when nothing shows it, so switching or deleting chats frees their screenshots.
 */
const loaded = new Map<string, { request: Promise<string | null>; users: number }>()

function useToolImage(id: string): string | null | undefined {
  const [src, setSrc] = useState<string | null | undefined>(undefined)
  useEffect(() => {
    let live = true
    let entry = loaded.get(id)
    if (!entry) {
      entry = { request: api.chats.toolImage(id).catch(() => null), users: 0 }
      loaded.set(id, entry)
    }
    entry.users++
    void entry.request.then((value) => live && setSrc(value))
    return () => {
      live = false
      const current = loaded.get(id)
      if (current && --current.users <= 0) loaded.delete(id)
    }
  }, [id])
  return src
}

/** One picture at a useful size; several smaller, side by side; a strip of small ones. */
type Size = 'one' | 'several' | 'strip'
const BOX: Record<Size, string> = {
  one: 'max-h-80 max-w-full',
  several: 'h-40 max-w-full',
  strip: 'h-20 max-w-56 shrink-0'
}
/** The tallest one picture shows (px), as max-h-80. */
const ONE_HEIGHT = 320

function Thumb({ image, size }: { image: ToolImage; size: Size }) {
  const src = useToolImage(image.id)
  // Gone (a chat from another PC, or deleted): nothing to show.
  if (src === null) return null
  const box = cn('rounded-[10px] border border-border/70 object-cover', BOX[size])
  if (!src) {
    // Until it loads, a box the picture's size, so the chat doesn't jump when it comes.
    const width = size === 'one' ? `min(100%, ${Math.round(Math.min(image.width, (ONE_HEIGHT * image.width) / image.height))}px)` : undefined
    return <div className={cn(box, 'animate-pulse bg-muted')} style={{ aspectRatio: `${image.width} / ${image.height}`, width }} />
  }
  return <ZoomableImage src={src} alt="Tool image" className={box} />
}

/**
 * Pictures a tool returned, each opening full size on a click: one at a useful size, several
 * smaller side by side. `strip`: a row of small ones that scrolls sideways (computer use's
 * earlier screenshots, a sub-agent's pictures).
 */
export function ToolImages({ images, strip, className }: { images: ToolImage[]; strip?: boolean; className?: string }) {
  const size: Size = strip ? 'strip' : images.length === 1 ? 'one' : 'several'
  return (
    <div className={cn('flex max-w-full gap-1.5', strip ? 'overflow-x-auto pb-1' : 'flex-wrap', className)}>
      {images.map((image) => (
        <Thumb key={image.id} image={image} size={size} />
      ))}
    </div>
  )
}
