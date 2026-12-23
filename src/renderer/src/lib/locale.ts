/** The user's language when it isn't English (src/main/locale.ts). */
export const userLocale = window.llamarun?.locale ?? window.llamarunView?.locale

const isDefault = (locales: unknown): boolean => locales === undefined || (Array.isArray(locales) && !locales.length)
/** Fills in the user's language where a call leaves the language out. */
const withUserLocale = ([locales, ...rest]: unknown[]): unknown[] => [isDefault(locales) ? userLocale : locales, ...rest]

/**
 * Makes dates and numbers default to the user's language, as they would if Chromium had its language file. It's done
 * once for the page, not per call, so that code in plugins' panels and libraries follows it too.
 */
export function followUserLocale(): void {
  if (!userLocale) return
  const handler: ProxyHandler<never> = {
    apply: (fn, self, args) => Reflect.apply(fn, self, withUserLocale(args)),
    construct: (fn, args, target) => Reflect.construct(fn, withUserLocale(args), target)
  }
  const wrap = <T extends object>(owner: T, ...names: (keyof T)[]): void => {
    for (const name of names) owner[name] = new Proxy(owner[name] as never, handler)
  }
  wrap(Date.prototype, 'toLocaleString', 'toLocaleDateString', 'toLocaleTimeString')
  wrap(Number.prototype, 'toLocaleString')
  wrap(Intl, 'DateTimeFormat', 'NumberFormat', 'RelativeTimeFormat')
}
