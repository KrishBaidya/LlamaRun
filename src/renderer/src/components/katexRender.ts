import katex from 'katex'
import 'katex/dist/katex.min.css'

/** TeX as HTML. Loaded only when a reply has maths in it (KaTeX is large). Mistakes show in red instead of throwing. */
export function render(tex: string, display: boolean): string {
  return katex.renderToString(tex, { displayMode: display, throwOnError: false, strict: 'ignore', output: 'htmlAndMathml' })
}
