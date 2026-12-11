import { useEffect, useState } from 'react'
import type { ToolImage } from '@shared/types'
import { ZoomableImage } from '@/components/HtmlPreview'
import { api } from '@/hooks/use-llamarun'
import { cn } from '@/lib/utils'

/** Each image is read from disk once per window. */
const loaded = new Map<string, Promise<string | null>>()

function useToolImage(id: string): string | null | undefined {
  const [src, setSrc] = useState<string | null | undefined>(undefined)
  useEffect(() => {
    let live = true
    let request = loaded.get(id)
    if (!request) {
      request = api.chats.toolImage(id).catch(() => null)
      loaded.set(id, request)
    }
    void request.then((value) => live && setSrc(value))
    return () => {
      live = false
    }
  }, [id])
  return src
}

function Thumb({ image, large }: { image: ToolImage; large?: boolean }) {
  const src = useToolImage(image.id)
  // Gone (a chat from another PC, or deleted): nothing to show.
  if (src === null) return null
  const box = cn('rounded-[10px] border border-border/70 object-cover', large ? 'max-h-64 max-w-full' : 'h-24 max-w-56')
  if (!src) return <div className={cn(box, 'animate-pulse bg-muted')} style={{ aspectRatio: `${image.width} / ${image.height}` }} />
  return <ZoomableImage src={src} alt="Tool image" className={box} />
}

/** Images a tool returned, as thumbnails that open full size. */
export function ToolImages({ images, large, className }: { images: ToolImage[]; large?: boolean; className?: string }) {
  return (
    <div className={cn('flex flex-wrap gap-1.5', className)}>
      {images.map((image) => (
        <Thumb key={image.id} image={image} large={large} />
      ))}
    </div>
  )
}
