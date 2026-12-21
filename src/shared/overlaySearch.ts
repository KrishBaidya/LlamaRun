import type { PluginSearchResult } from './types'

/** Results shown under the overlay's input, with the text they answer. */
export interface ShownResults {
  query: string
  results: PluginSearchResult[]
}

export const RESULT_COUNT = 8

/** What to preselect in a new list: its top result when the provider is confident (primary), else nothing. */
export const firstHit = (results: PluginSearchResult[]): number => (results[0]?.primary ? 0 : -1)

/** The results the overlay keeps of a provider's answer. */
export const topResults = (found: PluginSearchResult[]): PluginSearchResult[] => found.slice(0, RESULT_COUNT)

/**
 * What Enter picks. Results that answer what is typed now: the highlighted one (none: Enter asks the
 * model). Results for older text (the next search hasn't come back yet): search for what is typed straight
 * away and pick from that list, so Enter never runs the previous text's top result.
 */
export async function pickForEnter(
  typed: string,
  shown: ShownResults,
  hit: number,
  search: (query: string, shown: PluginSearchResult[]) => Promise<PluginSearchResult[]>
): Promise<{ pick: PluginSearchResult | null; fresh?: ShownResults }> {
  if (shown.query === typed) return { pick: hit >= 0 ? (shown.results[hit] ?? null) : null }
  const results = topResults(await search(typed, shown.results))
  const fresh = { query: typed, results }
  const first = firstHit(results)
  return { pick: first >= 0 ? results[first] : null, fresh }
}

/** A key press in the overlay's input, as far as its results care. */
export interface ResultsKey {
  key: string
  shiftKey?: boolean
  isComposing?: boolean
}

export interface ResultsState {
  /** The overlay is showing plugins' results for what is typed (no conversation open, not a /command). */
  searching: boolean
  /** What is typed now. */
  query: string
  shown: ShownResults
  /** The highlighted result (-1: none). */
  hit: number
}

/** What the overlay does for a key the results take. */
export interface ResultsEffects {
  search(query: string, shown: PluginSearchResult[]): Promise<PluginSearchResult[]>
  /** Starts a newer search: answers to older ones are dropped. Returns its number. */
  nextSearch(): number
  /** The newest search's number. */
  currentSearch(): number
  show(fresh: ShownResults, hit: number): void
  move(step: 1 | -1): void
  pick(result: PluginSearchResult): void
  /** Sends what is typed to the model. */
  submit(): void
}

/**
 * The overlay's results part of a key press. `handled`: the key was the results' (the input does nothing
 * more with it); `done` settles once an Enter that had to search first has picked or asked the model.
 */
export function onResultsKey(e: ResultsKey, state: ResultsState, fx: ResultsEffects): { handled: boolean; done?: Promise<void> } {
  const enter = e.key === 'Enter' && !e.shiftKey && !e.isComposing
  if (!state.searching) return { handled: false }
  // Enter before the results for what is typed came back: search now and pick from that list (or ask the model).
  if (enter && state.shown.query !== state.query) {
    const seq = fx.nextSearch()
    const done = pickForEnter(state.query, state.shown, state.hit, (q, keep) => fx.search(q, keep))
      .then(({ pick, fresh }) => {
        if (seq !== fx.currentSearch()) return // typed on since: this Enter no longer means that text
        if (fresh) fx.show(fresh, firstHit(fresh.results))
        if (pick) fx.pick(pick)
        else fx.submit()
      })
      .catch(() => fx.submit())
    return { handled: true, done }
  }
  const results = state.shown.results
  if (!results.length) return { handled: false }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    fx.move(e.key === 'ArrowDown' ? 1 : -1)
    return { handled: true }
  }
  if (enter && state.hit >= 0 && results[state.hit]) {
    fx.pick(results[state.hit])
    return { handled: true }
  }
  return { handled: false }
}
