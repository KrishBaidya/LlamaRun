import { readJson, writeJson } from '../jsonFile'
import { userDataPath } from '../paths'

/**
 * Store plugins installed as apps follow the user to their other computers as a flag on the plugin's
 * sync record, never as shortcuts: the other computer installs the plugin (with consent, see
 * sync/kinds.ts), and once it runs there asks once "Install it as an app here too?". Only the user
 * answering yes writes shortcuts; removing an app on one computer never removes it on another.
 *
 * What this computer lists for a plugin is "an app here, or an app on the account as last pulled", so a
 * computer that hasn't installed the app (or said no) doesn't push the flag away from the account.
 * All of it is kept per account, so a flag pulled for one account is never offered or sent for another.
 */
interface Offers {
  /** Plugins the account says are apps somewhere, as last pulled. */
  account: string[]
  /** Asked about once their plugin runs here. */
  pending: string[]
  /** The user said no here: not asked again while the account keeps the flag. */
  declined: string[]
}

const file = (): string => userDataPath('sync-app-offers.json')
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

let signedIn: () => string | null = () => null
/** Who is signed in: what the account has, and what was offered or declined, are each account's own. */
export function setOffersAccount(fn: () => string | null): void {
  signedIn = fn
}

type Stored = { accounts?: Record<string, Partial<Record<keyof Offers, unknown>>> }
const all = (): Record<string, Partial<Record<keyof Offers, unknown>>> => {
  const raw = readJson<Stored>(file(), {})
  return raw && typeof raw === 'object' && raw.accounts && typeof raw.accounts === 'object' ? raw.accounts : {}
}

function read(): Offers {
  const raw = all()[signedIn() ?? '']
  return { account: strings(raw?.account), pending: strings(raw?.pending), declined: strings(raw?.declined) }
}

function save(o: Offers): void {
  writeJson(file(), { accounts: { ...all(), [signedIn() ?? '']: o } })
}

const without = (list: string[], id: string): string[] => list.filter((x) => x !== id)
const withId = (list: string[], id: string): string[] => (list.includes(id) ? list : [...list, id])

/** Whether the account, as last pulled, has this plugin as an app on some computer. */
export function appOnAccount(pluginId: string): boolean {
  return read().account.includes(pluginId)
}

/** A pulled record's flag. `installedHere`: it is already an app on this computer (nothing to ask). */
export function noteAccountApp(pluginId: string, app: boolean, installedHere: boolean): void {
  const o = read()
  if (app) {
    o.account = withId(o.account, pluginId)
    if (!installedHere && !o.declined.includes(pluginId)) o.pending = withId(o.pending, pluginId)
  } else {
    // No computer has it as an app any more: nothing to offer, and a later one may ask again.
    o.account = without(o.account, pluginId)
    o.pending = without(o.pending, pluginId)
    o.declined = without(o.declined, pluginId)
  }
  save(o)
}

export function offerPending(pluginId: string): boolean {
  return read().pending.includes(pluginId)
}

/** The user answered (or installed it as an app some other way): not asked again. */
export function answerOffer(pluginId: string, installed: boolean): void {
  const o = read()
  o.pending = without(o.pending, pluginId)
  o.declined = installed ? without(o.declined, pluginId) : withId(o.declined, pluginId)
  save(o)
}

/** The plugin left this computer: forgotten for every account. */
export function forgetAppOffers(pluginId: string): void {
  const accounts = all()
  let changed = false
  for (const [key, raw] of Object.entries(accounts)) {
    const o: Offers = { account: strings(raw?.account), pending: strings(raw?.pending), declined: strings(raw?.declined) }
    if (![o.account, o.pending, o.declined].some((l) => l.includes(pluginId))) continue
    accounts[key] = { account: without(o.account, pluginId), pending: without(o.pending, pluginId), declined: without(o.declined, pluginId) }
    changed = true
  }
  if (changed) writeJson(file(), { accounts })
}

export interface OfferDeps {
  /** Its name when it runs here and can be installed as an app but isn't one; null otherwise. */
  candidate(pluginId: string): string | null
  /** "Install as app" (true) or "No thanks" (false). */
  ask(name: string): Promise<boolean>
  install(pluginId: string): Promise<void>
  log(message: string): void
}

const asking = new Set<string>()

/** Asks once about a plugin the account has as an app, now that it runs here. */
export async function offerSyncedApp(pluginId: string, deps: OfferDeps): Promise<void> {
  if (asking.has(pluginId) || !offerPending(pluginId)) return
  const name = deps.candidate(pluginId)
  if (!name) return
  asking.add(pluginId)
  try {
    const yes = await deps.ask(name)
    answerOffer(pluginId, yes)
    if (yes) await deps.install(pluginId)
  } catch (err) {
    deps.log(`couldn't install ${name} as an app: ${(err as Error).message}`)
  } finally {
    asking.delete(pluginId)
  }
}
