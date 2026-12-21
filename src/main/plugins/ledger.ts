import { mkdirSync, readdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { readJson, writeJson } from '../jsonFile'
import { userDataPath } from '../paths'

/**
 * Each AI-built plugin's requirements ledger, kept by the host (never by the plugin): what it is
 * for and what it must keep doing, the record that survives patches, updates and regeneration.
 *
 * - the original prompt Plugin Creator built it from, when Plugin Creator says;
 * - the user's own asks, word for word (only typed words: not voice, pastes from plugins, or hooks);
 * - failures restated as requirements, written from the clean failure signature only;
 * - remarks and signals (a reply regenerated or edited) that may become requirements;
 * - how much it has been patched, for deciding when to regenerate instead.
 *
 * The mined tests live next to it (minedTests.ts).
 */

const MAX = 200

export interface LedgerEntry {
  at: number
  text: string
  chatId?: string
}

export interface Requirement {
  at: number
  text: string
  source: 'prompt' | 'ask' | 'failure' | 'words'
  /** The chats the user's words came from (asks and remarks), so a rebuild knows where they may go and deleting a chat deletes them. */
  chatIds?: string[]
}

export interface Ledger {
  prompt?: string
  asks: LedgerEntry[]
  requirements: Requirement[]
  remarks: LedgerEntry[]
  signals: { at: number; kind: 'retry' | 'edit'; chatId?: string }[]
  /** Code patches since the plugin was built or last regenerated. */
  patches: number
  /** Lines changed by those patches, and the line count they started from. */
  churn: { changed: number; base: number }
  /** Patches (by failure or ask key) that failed the gates. */
  gateFailures: Record<string, number>
  regeneratedAt?: number
}

const safe = (id: string): string => id.replace(/[^A-Za-z0-9_.-]/g, '_')
const pathOf = (id: string): string => userDataPath('PluginLedger', `${safe(id)}.json`)

export function ledgerOf(id: string): Ledger {
  return { asks: [], requirements: [], remarks: [], signals: [], patches: 0, churn: { changed: 0, base: 0 }, gateFailures: {}, ...readJson<Partial<Ledger>>(pathOf(id), {}) }
}

function save(id: string, l: Ledger): void {
  l.asks = l.asks.slice(-MAX)
  l.requirements = l.requirements.slice(-MAX)
  l.remarks = l.remarks.slice(-MAX)
  l.signals = l.signals.slice(-MAX)
  mkdirSync(dirname(pathOf(id)), { recursive: true })
  writeJson(pathOf(id), l)
}

function update(id: string, fn: (l: Ledger) => void): Ledger {
  const l = ledgerOf(id)
  fn(l)
  save(id, l)
  return l
}

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

/**
 * Plugin Creator said what the plugin was built from. The first request stays the prompt; a later,
 * different one (the same plugin made again to change it) is one of the user's asks.
 */
export function recordPrompt(id: string, prompt: string): void {
  // Word for word: later constraints in a long request matter as much as the first lines.
  const text = prompt.trim()
  if (!text) return
  const current = ledgerOf(id).prompt
  if (current) return same(current, text) ? undefined : recordAsk(id, text)
  update(id, (l) => {
    l.prompt = text
    if (!l.requirements.some((r) => r.source === 'prompt')) l.requirements.push({ at: Date.now(), text, source: 'prompt' })
  })
}

/** The user asked for a change to the plugin, in their own typed words. */
export function recordAsk(id: string, text: string, chatId?: string, now = Date.now()): void {
  const words = text.trim().slice(0, 2000)
  if (!words) return
  update(id, (l) => {
    l.asks.push({ at: now, text: words, chatId })
    const kept = l.requirements.find((r) => r.source === 'ask' && same(r.text, words))
    if (!kept) l.requirements.push({ at: now, text: words, source: 'ask', ...(chatId ? { chatIds: [chatId] } : {}) })
    else if (chatId && !kept.chatIds?.includes(chatId)) kept.chatIds = [...(kept.chatIds ?? []), chatId]
  })
}

/** A requirement in plain words (a failure restated, or remarks that passed the threshold). */
export function recordRequirement(id: string, text: string, source: Requirement['source'], now = Date.now(), chatIds?: (string | undefined)[]): void {
  const chats = [...new Set((chatIds ?? []).filter((c): c is string => !!c))]
  update(id, (l) => {
    if (!l.requirements.some((r) => same(r.text, text))) l.requirements.push({ at: now, text: text.slice(0, 500), source, ...(chats.length ? { chatIds: chats } : {}) })
  })
}

export function recordRemark(id: string, text: string, chatId?: string, now = Date.now()): Ledger {
  return update(id, (l) => l.remarks.push({ at: now, text: text.trim().slice(0, 1000), chatId }))
}

export function recordSignal(id: string, kind: 'retry' | 'edit', chatId?: string, now = Date.now()): Ledger {
  return update(id, (l) => l.signals.push({ at: now, kind, chatId }))
}

/** A code patch applied: counted toward regenerating instead of patching. */
export function recordPatch(id: string, linesChanged: number, linesBefore: number): Ledger {
  return update(id, (l) => {
    l.patches++
    l.churn = { changed: l.churn.changed + linesChanged, base: l.churn.base || linesBefore }
  })
}

export function recordGateFailure(id: string, key: string): number {
  return update(id, (l) => (l.gateFailures[key] = (l.gateFailures[key] ?? 0) + 1)).gateFailures[key]
}

export function recordRegenerated(id: string, lines: number): void {
  update(id, (l) => {
    l.patches = 0
    l.churn = { changed: 0, base: lines }
    l.gateFailures = {}
    l.regeneratedAt = Date.now()
  })
}

/**
 * A chat was deleted: the user's words from it (asks, remarks, and requirements kept only from it) and its
 * signals go from every plugin's ledger. A requirement other chats also asked for stays, without this chat.
 */
export function forgetChatWords(chatId: string): void {
  let files: string[]
  try {
    files = readdirSync(userDataPath('PluginLedger')).filter((f) => f.endsWith('.json'))
  } catch {
    return
  }
  for (const file of files) {
    const id = file.slice(0, -'.json'.length)
    const l = ledgerOf(id)
    const mentions = (r: Requirement): boolean => !!r.chatIds?.includes(chatId)
    if (!l.asks.some((a) => a.chatId === chatId) && !l.remarks.some((r) => r.chatId === chatId) && !l.signals.some((s) => s.chatId === chatId) && !l.requirements.some(mentions)) continue
    update(id, (x) => {
      x.asks = x.asks.filter((a) => a.chatId !== chatId)
      x.remarks = x.remarks.filter((r) => r.chatId !== chatId)
      x.signals = x.signals.filter((s) => s.chatId !== chatId)
      x.requirements = x.requirements.flatMap((r) => {
        if (!mentions(r)) return [r]
        const rest = r.chatIds!.filter((c) => c !== chatId)
        return rest.length ? [{ ...r, chatIds: rest }] : []
      })
    })
  }
}

/** Patch no more: more than 5 patches, more than 30% of the lines changed, or a patch that failed the gates twice. */
export function shouldRegenerate(l: Ledger): string | null {
  if (l.patches > 5) return `${l.patches} patches`
  if (l.churn.base > 0 && l.churn.changed / l.churn.base > 0.3) return `${Math.round((100 * l.churn.changed) / l.churn.base)}% of its lines changed`
  const twice = Object.entries(l.gateFailures).find(([, n]) => n >= 2)
  if (twice) return 'a fix failed the checks twice'
  return null
}

/** The user's words that mention something (a setting's name or label, a change): newest first. */
export function asksAbout(id: string, words: string[]): LedgerEntry[] {
  const needles = words.map((w) => w.toLowerCase().replace(/_/g, ' ')).filter((w) => w.length > 2)
  return ledgerOf(id)
    .asks.filter((a) => needles.some((n) => a.text.toLowerCase().replace(/_/g, ' ').includes(n)))
    .reverse()
}
