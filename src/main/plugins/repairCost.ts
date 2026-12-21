import type { FailureSignature } from '@shared/types'

/**
 * What unasked plugin work costs, kept down without skipping a check (selfRepair.ts uses these):
 *
 * - failures of the network or a service (timeouts, dropped connections, 429/500/502/503/504) get no
 *   model call: no code change fixes them;
 * - long code is shown as the failing functions, the top of the file and an outline (windowOf), and a
 *   reply may change only lines it was shown in full (withinShown); a repair that can't fix it there is
 *   tried once more with every file;
 * - repair prompts put the code first under one cache key per plugin version, so repairs of the same
 *   version share a prefix the provider can cache;
 * - a failure isn't tried again until the version, the failure or the user's asks change (retryDue);
 * - a small model says whether the user's remarks ask for a change before the user's model reads the
 *   plugin's code to write one (REMARK_CHECK_SYSTEM, remarkCheckPrompt).
 */

/** Code this long (about 2,000 tokens) or longer is shown as the failing functions, the top of the file and an outline. */
export const WINDOW_FROM_CHARS = 8_000
/** A window that would show most of a file shows all of it. */
export const WINDOW_MAX_SHARE = 0.7

const PASSING_TYPES = /^(TimeoutError|timeout|ConnectionResetError|ConnectionAbortedError|RemoteDisconnected|IncompleteRead|ReadTimeout|ConnectTimeout|ReadTimeoutError|ConnectTimeoutError)$/
const PASSING_HTTP = /(^|_)(429|500|502|503|504)(_|$)/

/** A failure the network or a service caused (timeouts, dropped connections, 429/500/502/503/504), not the plugin's code. */
export function passingFailure(sig: FailureSignature): boolean {
  return PASSING_TYPES.test(sig.type.split('.').pop() ?? sig.type) || (/HTTP/i.test(sig.type + (sig.message ?? '')) && PASSING_HTTP.test(sig.message ?? ''))
}

/** Requests for one plugin version share a cache key, so their common prefix (the code) can be cached. */
export const repairCacheKey = (p: { id: string; version: string }): string => `plugin-repair:${p.id}@${p.version}`

/**
 * Whether a failure tried at `triedAt` may be tried again: never tried, or the user asked for something
 * about the plugin since (their newest ask is newer than the attempt). One stamp per failure and version,
 * so this works however many asks there are, and nothing is kept per ask.
 */
export function retryDue(triedAt: number | undefined, asks: readonly { at: number }[]): boolean {
  if (!triedAt) return true
  const newest = asks.reduce((n, a) => Math.max(n, a.at), 0)
  return newest > triedAt
}

const numbered = (line: string, i: number): string => `${String(i + 1).padStart(4)} | ${line}`

/** Every line numbered as the repair prompt shows it. */
export const numberLines = (lines: string[]): string => lines.map(numbered).join('\n')

/**
 * A long file cut down to what a repair needs: the top of the file (imports and constants), every
 * function a failure frame is in (with its decorators, and its class's header), and an outline of the
 * rest (each def and class line, with ⋮ for lines not shown). `ranges` are the lines a reply may
 * change (1-based, inclusive): outline lines are context only.
 */
export function windowOf(lines: string[], frameLines: number[]): { text: string; ranges: [number, number][] } {
  const n = lines.length
  const indent = (l: string): number => l.length - l.trimStart().length
  const heads = lines.flatMap((l, i) => {
    const m = /^(\s*)(async\s+def|def|class)\s+\w+/.exec(l)
    return m ? [{ i, ind: m[1].length, cls: m[2] === 'class' }] : []
  })
  const endOf = (h: { i: number; ind: number }): number => {
    let end = h.i
    for (let j = h.i + 1; j < n; j++) {
      if (!lines[j].trim()) continue
      if (indent(lines[j]) <= h.ind) break
      end = j
    }
    return end
  }
  const startOf = (h: { i: number }): number => {
    let at = h.i
    while (at > 0 && /^\s*@/.test(lines[at - 1])) at--
    return at
  }
  const spans: [number, number][] = []
  const firstTop = heads.find((h) => h.ind === 0)
  const top = (firstTop ? startOf(firstTop) : n) - 1
  if (top >= 0) spans.push([0, top])
  for (const line of frameLines) {
    const at = line - 1
    if (at < 0 || at >= n) continue
    const fn = heads.filter((h) => !h.cls && h.i <= at && endOf(h) >= at).sort((a, b) => b.i - a.i)[0]
    if (!fn) {
      spans.push([Math.max(0, at - 15), Math.min(n - 1, at + 15)])
      continue
    }
    spans.push([startOf(fn), endOf(fn)])
    for (const c of heads.filter((h) => h.cls && h.i < fn.i && endOf(h) >= fn.i)) {
      const member = heads.find((h) => h.i > c.i && h.ind > c.ind)
      spans.push([startOf(c), (member ? startOf(member) : c.i + 1) - 1])
    }
  }
  const merged: [number, number][] = []
  for (const [a, b] of spans.filter(([a, b]) => b >= a).sort((x, y) => x[0] - y[0])) {
    const last = merged.at(-1)
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b)
    else merged.push([a, b])
  }
  const isHead = new Set(heads.map((h) => h.i))
  const out: string[] = []
  const gap = (from: number, to: number): void => {
    let hidden = false
    for (let k = from; k <= to; k++) {
      if (isHead.has(k)) {
        if (hidden) out.push('     ⋮')
        out.push(numbered(lines[k], k))
        hidden = false
      } else if (lines[k].trim()) hidden = true
    }
    if (hidden) out.push('     ⋮')
  }
  let next = 0
  for (const [a, b] of merged) {
    gap(next, a - 1)
    for (let k = a; k <= b; k++) out.push(numbered(lines[k], k))
    next = b + 1
  }
  gap(next, n - 1)
  return { text: out.join('\n'), ranges: merged.map(([a, b]) => [a + 1, b + 1]) }
}

/** Every edit is on lines the context showed in full (always, when it showed whole files). */
export function withinShown(
  editable: Record<string, [number, number][]> | undefined,
  pathOf: (file: string) => string,
  edits: { file: string; from: number; to: number }[]
): boolean {
  if (!editable) return true
  return edits.every((e) => {
    const ranges = editable[pathOf(e.file)]
    if (!ranges) return false
    const insert = e.to === e.from - 1
    return ranges.some(([a, b]) => (insert ? e.from >= a && e.from <= b + 1 : e.from >= a && e.to <= b))
  })
}

export const REMARK_CHECK_SYSTEM = 'You sort what a user typed about a plugin in a desktop assistant. Answer with one word: yes or no.'

/** The question the small model answers about the user's remarks. */
export function remarkCheckPrompt(pluginName: string, words: string): string {
  return `Plugin: ${pluginName}\nWhat the user typed (one message a line):\n${words.slice(0, 2000)}\n\nDo these messages ask for a specific change to what this plugin does or how it does it? Answer yes or no.`
}

/** The small model's answer: only its yes or no is used. */
export function remarkAnswer(reply: string): 'yes' | 'no' | 'unknown' {
  const a = reply.trim().toLowerCase()
  return a.startsWith('yes') ? 'yes' : a.startsWith('no') ? 'no' : 'unknown'
}

/** Remarks as the check remembers them: the same words, however they were spaced or capitalised. */
export const remarkMark = (words: string): string => words.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 300)
