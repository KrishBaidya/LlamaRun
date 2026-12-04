// Store plugins installed as apps follow the user to their other computers as a flag, never as shortcuts.
import { describe, expect, it, vi } from 'vitest'

/** The plugins installed here: what pluginHost.list would say. */
const host = vi.hoisted(() => ({ list: [] as { id: string; linked: boolean; app?: { installed: boolean } }[] }))
vi.mock('../src/main/plugins/host', async (importOriginal) => {
  const original = await importOriginal<{ pluginHost: object }>()
  const pluginHost = new Proxy(original.pluginHost, {
    get(target, key) {
      if (key === 'list') return host.list
      const value = Reflect.get(target, key, target) as unknown
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
  return { ...original, pluginHost }
})

import { markFromStore } from '../src/main/plugins/storeOrigin'
import { answerOffer, appOnAccount, forgetAppOffers, noteAccountApp, offerPending, offerSyncedApp, setOffersAccount, type OfferDeps } from '../src/main/sync/appOffers'
import { pluginsAdapter, syncedPlugins } from '../src/main/sync/kinds'
import { idOf } from '../src/main/sync/records'

const deps = (over: Partial<OfferDeps> = {}) => {
  const asked: string[] = []
  const installed: string[] = []
  const d: OfferDeps = {
    candidate: () => 'Weather',
    ask: async (name) => (asked.push(name), true),
    install: async (id) => void installed.push(id),
    log: () => undefined,
    ...over
  }
  return { d, asked, installed }
}

describe('installed apps on the other computer', () => {
  it('offers an app once, and not again after a no while the account keeps it', () => {
    noteAccountApp('weather', true, false)
    expect(offerPending('weather')).toBe(true)
    answerOffer('weather', false)
    noteAccountApp('weather', true, false)
    expect(offerPending('weather')).toBe(false)
    expect(appOnAccount('weather')).toBe(true)
    // No computer has it as an app any more: a later one may be offered again.
    noteAccountApp('weather', false, false)
    expect(appOnAccount('weather')).toBe(false)
    noteAccountApp('weather', true, false)
    expect(offerPending('weather')).toBe(true)
    forgetAppOffers('weather')
    expect(offerPending('weather') || appOnAccount('weather')).toBe(false)
  })

  it('offers nothing for an app already installed here', () => {
    noteAccountApp('clock', true, true)
    expect(offerPending('clock')).toBe(false)
    expect(appOnAccount('clock')).toBe(true)
    forgetAppOffers('clock')
  })

  it('asks only once the plugin can be installed here, and installs only on yes', async () => {
    noteAccountApp('weather', true, false)
    const waiting = deps({ candidate: () => null })
    await offerSyncedApp('weather', waiting.d)
    expect(waiting.asked).toEqual([])
    expect(offerPending('weather')).toBe(true)

    const no = deps({ ask: async () => false })
    await offerSyncedApp('weather', no.d)
    expect(no.installed).toEqual([])
    expect(offerPending('weather')).toBe(false)

    noteAccountApp('weather', false, false)
    noteAccountApp('weather', true, false)
    const yes = deps()
    await Promise.all([offerSyncedApp('weather', yes.d), offerSyncedApp('weather', yes.d)])
    expect(yes.asked).toEqual(['Weather'])
    expect(yes.installed).toEqual(['weather'])
    await offerSyncedApp('weather', yes.d)
    expect(yes.asked).toHaveLength(1)
    forgetAppOffers('weather')
  })

  it('sends the flag for a store plugin that is an app here or on the account, and never for others', async () => {
    host.list = [
      { id: 'weather', linked: false, app: { installed: true } },
      { id: 'radio', linked: false },
      { id: 'news_digest', linked: false, app: { installed: true } } // built here: never synced
    ]
    markFromStore('weather', '1.2.0')
    markFromStore('radio', '2.0.0')
    expect(await syncedPlugins()).toEqual([
      { id: 'weather', version: '1.2.0', app: true },
      { id: 'radio', version: '2.0.0' }
    ])
    // An app on the other computer: this one keeps listing it, so it doesn't push the flag away.
    await pluginsAdapter.apply(idOf('plugin', 'radio'), { id: 'radio', version: '2.0.0', app: true })
    expect(offerPending('radio')).toBe(true)
    expect((await syncedPlugins()).find((p) => p.id === 'radio')).toEqual({ id: 'radio', version: '2.0.0', app: true })
    // Gone from the account: the offer goes, and nothing here changes.
    await pluginsAdapter.apply(idOf('plugin', 'radio'), { id: 'radio', version: '2.0.0' })
    expect(offerPending('radio')).toBe(false)
    expect((await syncedPlugins()).find((p) => p.id === 'radio')).toEqual({ id: 'radio', version: '2.0.0' })
  })

  it("keeps each account's flags and offers to itself, and forgets a removed plugin for all of them", () => {
    let who: string | null = 'alice'
    setOffersAccount(() => who)
    try {
      noteAccountApp('notes', true, false)
      expect(offerPending('notes')).toBe(true)
      who = 'bob'
      expect(offerPending('notes') || appOnAccount('notes')).toBe(false)
      noteAccountApp('notes', true, false)
      answerOffer('notes', false)
      who = 'alice'
      expect(offerPending('notes')).toBe(true)
      forgetAppOffers('notes')
      expect(offerPending('notes') || appOnAccount('notes')).toBe(false)
      who = 'bob'
      expect(appOnAccount('notes')).toBe(false)
    } finally {
      setOffersAccount(() => null)
    }
  })
})
