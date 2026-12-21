import { protocol } from 'electron'

/** The scheme plugin panels load from (served by panels.ts). */
export const PANEL_SCHEME = 'llamarun-plugin'

/** Must run before the app is ready, so it's kept apart from the rest of the panel code. */
export function registerPanelScheme(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: PANEL_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } }
  ])
}
