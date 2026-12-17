import { resolve } from 'node:path'
import { app, dialog } from 'electron'
import { logCrash } from './crashLog'
import { profileArg, UNINSTALL_SHORTCUTS_ARG } from './launchArgs'
import { registerPanelScheme } from './plugins/ui/panelScheme'

/**
 * Llama Run starts here. This file does only what has to happen before Electron is ready (the profile
 * folder, the plugin panel scheme, the single-instance lock) and imports nothing heavier than that needs.
 * The app itself (app.ts) loads once Electron is ready.
 */

process.on('uncaughtException', (err) => logCrash('uncaughtException', err))
process.on('unhandledRejection', (err) => logCrash('unhandledRejection', err))

// Separate profile for development/testing, e.g. LLAMARUN_USER_DATA=./.devdata. App shortcuts made from
// such a profile carry it as --llamarun-user-data, so they open that profile and not the user's own.
const profile = process.env.LLAMARUN_USER_DATA || profileArg(process.argv)
if (profile) {
  process.env.LLAMARUN_USER_DATA = resolve(profile)
  app.setPath('userData', resolve(profile))
}

// Plugin panels load from their own scheme; it must be registered before 'ready'.
registerPanelScheme()

if (process.argv.includes(UNINSTALL_SHORTCUTS_ARG)) {
  // Run by the uninstaller (resources/installer.nsh) before it deletes this folder: remove the plugin app
  // shortcuts, then quit. Nothing else starts, and the exit code says whether it worked.
  void app
    .whenReady()
    .then(async () => {
      ;(await import('./plugins/apps')).removeAllAppShortcuts()
      app.exit(0)
    })
    .catch((err) => {
      logCrash('uninstall shortcuts', err)
      app.exit(1)
    })
} else if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  const running = app.whenReady().then(async () => (await import('./app')).startApp())
  running.catch((err) => {
    logCrash('startup', err)
    dialog.showErrorBox('Llama Run failed to start', String(err))
    app.exit(1)
  })
  // Either can arrive while the app is still loading; each is handled once it's up.
  app.on('second-instance', (_e, argv) => void running.then((started) => started.secondInstance(argv)))
  app.on('open-url', (e, url) => {
    e.preventDefault()
    void running.then((started) => started.openUrl(url))
  })
}
