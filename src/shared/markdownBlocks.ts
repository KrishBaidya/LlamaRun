/** Paragraph-sized pieces of Markdown: split at blank lines outside code fences. */
export function markdownBlocks(text: string): string[] {
  const out: string[] = []
  let current: string[] = []
  /** The open fence's marks: only a line of at least as many of the same ends it. */
  let fence = ''
  for (const line of text.split('\n')) {
    const marks = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (marks && !fence) {
      // ```like this``` on one line is inline code, not a fence.
      if (marks[0] === '~' || !line.trim().slice(marks.length).includes('`')) fence = marks
    }
    else if (marks?.startsWith(fence) && !line.trim().slice(marks.length)) fence = ''
    if (!fence && !line.trim()) {
      if (current.length) out.push(current.join('\n'))
      current = []
      continue
    }
    current.push(line)
  }
  if (current.length) out.push(current.join('\n'))
  return out
}
