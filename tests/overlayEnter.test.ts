// Enter in the overlay picks from results that answer what is typed, never from an older search's.
import { describe, expect, it, vi } from 'vitest'
import type { PluginSearchResult } from '@shared/types'

const { pickForEnter, onResultsKey } = await import('../src/shared/overlaySearch')

const result = (title: string, primary = false, id = `1.${title}`): PluginSearchResult =>
  ({ plugin: 'quick_launch', pluginName: 'Quick Launch', provider: 'quick-launch', providerLabel: 'Quick Launch', id, title, subtitle: '', primary, score: 50 }) as PluginSearchResult

describe('Enter in the overlay', () => {
  it('picks the highlighted result when the results answer what is typed', async () => {
    const search = vi.fn()
    const shown = { query: 'notepad', results: [result('Notepad', true), result('Notes')] }
    expect((await pickForEnter('notepad', shown, 0, search)).pick?.title).toBe('Notepad')
    expect((await pickForEnter('notepad', shown, 1, search)).pick?.title).toBe('Notes')
    expect((await pickForEnter('notepad', shown, -1, search)).pick).toBeNull()
    expect(search).not.toHaveBeenCalled()
  })

  it("searches for what is typed when the shown results are an older text's, and picks from that list", async () => {
    // "calc" was typed, its results came back; then "calendar" was typed and Enter pressed within the 60 ms pause.
    const shown = { query: 'calc', results: [result('Calculator', true)] }
    const search = vi.fn(async () => [result('Calendar', true, '2.0'), result('Calculator', false, '2.1')])
    const { pick, fresh } = await pickForEnter('calendar', shown, 0, search)
    expect(search).toHaveBeenCalledWith('calendar', shown.results)
    expect(pick?.title).toBe('Calendar')
    expect(fresh).toEqual({ query: 'calendar', results: [result('Calendar', true, '2.0'), result('Calculator', false, '2.1')] })
  })

  it('asks the model when the fresh list has nothing confident, rather than running the old top result', async () => {
    const shown = { query: 'notepad', results: [result('Notepad', true)] }
    const { pick } = await pickForEnter('notepad is slow, why?', shown, 0, async () => [result('Search Google', false)])
    expect(pick).toBeNull()
  })

  it('searches when nothing came back yet for the first letters typed', async () => {
    const { pick } = await pickForEnter('spotify', { query: '', results: [] }, -1, async () => [result('Spotify', true)])
    expect(pick?.title).toBe('Spotify')
  })
})

describe("the overlay input's keys (OverlayApp's wiring)", () => {
  function overlay(found: PluginSearchResult[] | Error = []) {
    let seq = 0
    const log: string[] = []
    const fx = {
      search: vi.fn(async () => {
        if (found instanceof Error) throw found
        return found
      }),
      nextSearch: () => ++seq,
      currentSearch: () => seq,
      show: vi.fn((fresh: { query: string }, hit: number) => void log.push(`show ${fresh.query} ${hit}`)),
      move: vi.fn((step: number) => void log.push(`move ${step}`)),
      pick: vi.fn((r: PluginSearchResult) => void log.push(`pick ${r.title}`)),
      submit: vi.fn(() => void log.push('submit'))
    }
    return { fx, log, typeMore: () => ++seq }
  }
  const enter = { key: 'Enter' }

  it('on Enter with older results, searches what is typed and runs its top match, not the old one', async () => {
    const o = overlay([result('Calendar', true, '2.0')])
    const state = { searching: true, query: 'calendar', shown: { query: 'calc', results: [result('Calculator', true)] }, hit: 0 }
    const { handled, done } = onResultsKey(enter, state, o.fx)
    expect(handled).toBe(true) // the input doesn't send it to the model meanwhile
    await done
    expect(o.fx.search).toHaveBeenCalledWith('calendar', state.shown.results)
    expect(o.log).toEqual(['show calendar 0', 'pick Calendar'])
  })

  it('asks the model when the fresh list has nothing confident, or the search fails', async () => {
    const stale = { searching: true, query: 'what is up', shown: { query: 'wh', results: [result('WhatsApp', true)] }, hit: 0 }
    const o = overlay([result('WhatsApp')])
    await onResultsKey(enter, stale, o.fx).done
    expect(o.log).toEqual(['show what is up -1', 'submit'])
    const broken = overlay(new Error('plugin gone'))
    await onResultsKey(enter, stale, broken.fx).done
    expect(broken.log).toEqual(['submit'])
  })

  it('does nothing with an Enter whose text was typed over before its search came back', async () => {
    const o = overlay([result('Calendar', true)])
    const { done } = onResultsKey(enter, { searching: true, query: 'cal', shown: { query: 'c', results: [] }, hit: -1 }, o.fx)
    o.typeMore()
    await done
    expect(o.log).toEqual([])
  })

  it('picks the highlighted result for current results, and leaves Enter to the input when none is', async () => {
    const shown = { query: 'note', results: [result('Notepad', true), result('Notes')] }
    const o = overlay()
    expect(onResultsKey(enter, { searching: true, query: 'note', shown, hit: 1 }, o.fx)).toEqual({ handled: true })
    expect(o.log).toEqual(['pick Notes'])
    expect(onResultsKey(enter, { searching: true, query: 'note', shown, hit: -1 }, o.fx).handled).toBe(false)
    expect(onResultsKey({ key: 'Enter', shiftKey: true }, { searching: true, query: 'note', shown, hit: 0 }, o.fx).handled).toBe(false)
    expect(onResultsKey({ key: 'Enter', isComposing: true }, { searching: true, query: 'note', shown, hit: 0 }, o.fx).handled).toBe(false)
    expect(o.fx.search).not.toHaveBeenCalled()
  })

  it('walks the results with the arrow keys, and leaves every key alone while not searching', () => {
    const shown = { query: 'note', results: [result('Notepad', true)] }
    const o = overlay()
    expect(onResultsKey({ key: 'ArrowDown' }, { searching: true, query: 'note', shown, hit: 0 }, o.fx).handled).toBe(true)
    expect(onResultsKey({ key: 'ArrowUp' }, { searching: true, query: 'note', shown, hit: 0 }, o.fx).handled).toBe(true)
    expect(o.log).toEqual(['move 1', 'move -1'])
    for (const key of ['Enter', 'ArrowDown']) expect(onResultsKey({ key }, { searching: false, query: '/help', shown, hit: 0 }, o.fx).handled).toBe(false)
    expect(onResultsKey({ key: 'ArrowDown' }, { searching: true, query: 'x', shown: { query: 'x', results: [] }, hit: -1 }, o.fx).handled).toBe(false)
  })
})
