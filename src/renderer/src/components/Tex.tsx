import { useEffect, useState } from 'react'

type Render = (tex: string, display: boolean) => string

let renderer: Render | null = null
let loading: Promise<Render> | null = null

/** KaTeX loads the first time a reply shows maths, then stays. */
function loadRenderer(): Promise<Render> {
  loading ??= import('./katexRender').then((m) => (renderer = m.render))
  return loading
}

/** Maths in a reply ($$…$$, \[…\], \(…\)), drawn with KaTeX like Claude's app does; the TeX shows until KaTeX has loaded. */
export function Tex({ tex, display }: { tex: string; display: boolean }) {
  const [, setReady] = useState(!!renderer)
  useEffect(() => {
    if (!renderer) void loadRenderer().then(() => setReady(true))
  }, [])
  if (!renderer) return display ? <pre className="font-mono text-[13px] text-muted-foreground">{tex}</pre> : <code>{tex}</code>
  const html = renderer(tex, display)
  // KaTeX escapes the TeX and, with trust off, allows no links or HTML of its own.
  return display ? (
    <div className="math-display overflow-x-auto py-1" dangerouslySetInnerHTML={{ __html: html }} />
  ) : (
    <span className="math-inline" dangerouslySetInnerHTML={{ __html: html }} />
  )
}
