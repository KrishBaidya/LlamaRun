/** Paragraph-sized pieces of Markdown: split at blank lines outside code fences. */
export function markdownBlocks(text: string): string[] {
  const out: string[] = []
  let current: string[] = []
  let fenced = false
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
    if (!fenced && !line.trim()) {
      if (current.length) out.push(current.join('\n'))
      current = []
      continue
    }
    current.push(line)
  }
  if (current.length) out.push(current.join('\n'))
  return out
}
