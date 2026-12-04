/**
 * Models write maths three ways: $$…$$ (and $…$), \[…\] and \(…\). The renderer
 * (remark-math, with single dollars off so prices like "$5 and $10" stay text)
 * reads $$…$$ only, so the other forms are rewritten to it before parsing:
 *   \[ x \]  -> a display block
 *   \( x \)  -> inline $$x$$
 *   $x$      -> inline $$x$$, but only when it looks like TeX (\ ^ _ { } =, or a lone letter)
 * Code (fenced blocks and `inline code`) is left alone.
 */

/** Could this text hold maths at all? A cheap check before rewriting anything. */
export function mayHaveMath(text: string): boolean {
  return text.includes('$') || text.includes('\\(') || text.includes('\\[')
}

const TEX_HINT = /[\\^_{}=]|^[A-Za-z]$/

function rewrite(prose: string): string {
  return (
    prose
      // \[ … \] on its own: a display block.
      .replace(/\\\[([\s\S]+?)\\\]/g, (_m, tex: string) => `\n$$\n${tex.trim()}\n$$\n`)
      // \( … \): inline.
      .replace(/\\\(([\s\S]+?)\\\)/g, (_m, tex: string) => `$$${tex.trim()}$$`)
      // $ … $ that looks like TeX (not money): inline. No space just inside the dollars.
      .replace(/(^|[^\\$\w])\$([^\s$](?:[^$\n]*?[^\s$])?)\$(?![\w$])/g, (m, before: string, tex: string) => (TEX_HINT.test(tex) ? `${before}$$${tex}$$` : m))
  )
}

/** The text with every way of writing maths turned into $$…$$, code untouched. */
export function normalizeMath(text: string): string {
  if (!mayHaveMath(text)) return text
  // Odd pieces are code: fenced blocks (closed or still streaming) and inline code spans.
  return text
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g)
    .map((piece, i) => (i % 2 ? piece : rewrite(piece)))
    .join('')
}
