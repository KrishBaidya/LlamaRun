import { app, session, type Session } from 'electron'

/**
 * The user's language when it isn't English, e.g. "de-DE".
 *
 * Only Chromium's English language files ship (electronLanguages in electron-builder.yml), so in the installed app
 * Chromium takes every user for an English one. This keeps dates, numbers and spell-check in the user's own language.
 */
export function userLocale(): string | undefined {
  const [first] = app.getPreferredSystemLanguages()
  return first && !/^en\b/i.test(first) ? first : undefined
}

/** For a window's webPreferences: its preload hands the language to the page. */
export function localeArguments(): string[] {
  const locale = userLocale()
  return locale ? [`--llamarun-locale=${locale}`] : []
}

/** Spell-check in the user's language, in every session (plugin panels have their own). */
export function followSpellCheckLanguage(): void {
  const locale = userLocale()
  if (!locale || process.platform === 'darwin') return // macOS picks the language itself.
  const base = locale.split('-')[0]
  const apply = (s: Session): void => {
    const available = s.availableSpellCheckerLanguages
    const match = available.find((l) => l === locale) ?? available.find((l) => l === base) ?? available.find((l) => l.startsWith(`${base}-`))
    if (match) s.setSpellCheckerLanguages([match])
  }
  apply(session.defaultSession)
  app.on('session-created', apply)
}
