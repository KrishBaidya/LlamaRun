import { useId, type CSSProperties } from 'react'
import { cn } from '@/lib/utils'

/**
 * The Llama Run mark ("Profile"): a flat llama head and neck in a disc. It is
 * never drawn inside the app's own interface or chats; only on the launch
 * splash, the first-run card and long waits, plus the taskbar and tray icons.
 *
 * Light: plum head on a blush disc. Dark: blush head on a deep plum disc.
 * `mode` animates it: launch (plays once), idle (blink, ear twitch), work (a nod).
 * Every animation stops under reduced motion (styles.css).
 */
export function ProfileMark({ size = 64, mode, className }: { size?: number; mode?: 'launch' | 'idle' | 'work'; className?: string }) {
  const clip = useId()
  const style = { width: size, height: size } as CSSProperties
  return (
    <svg
      viewBox="0 0 64 64"
      width={size}
      height={size}
      aria-hidden
      style={style}
      className={cn('ap shrink-0 [--m1:#6f3271] [--m2:#f1b6c5] dark:[--m1:#f1b6c5] dark:[--m2:#8a4a8c]', mode && `ap-${mode}`, className)}
    >
      <defs>
        <clipPath id={clip}>
          <circle cx="32" cy="32" r="28" />
        </clipPath>
      </defs>
      <circle className="ap-disc" cx="32" cy="32" r="28" fill="var(--m2)" />
      <g clipPath={`url(#${clip})`}>
        <g className="ap-body">
          <path className="ap-ear-l" d="M28.4 21 27 8.5l4.9 8.2Z" fill="var(--m1)" />
          <path className="ap-ear-r" d="M30.9 17 33.5 8l2.6 10.2Z" fill="var(--m1)" />
          <path
            d="M25 58V31c0-5 1.5-9 3.5-11.5l2.7-4 4.4 1.5c3.4 1 7.4 2.5 10.9 4.5 3 1.7 3.1 5.1.5 6.5-2.5 1.4-6 .8-8.5.6-1.5 1.9-1.9 4.9-1.9 8.4V58Z"
            fill="var(--m1)"
          />
          <circle className="ap-eye" cx="37.6" cy="21.6" r="1.7" fill="var(--m2)" />
        </g>
      </g>
    </svg>
  )
}
