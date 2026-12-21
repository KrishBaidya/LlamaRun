/**
 * How a message is shown when it must not reach the internet: one a plugin without the "network"
 * permission posted (ChatMessage.from.offline). Its ```html previews run in html-preview-offline.html
 * (no connections, nothing loaded from anywhere, no popups or forms, and the window stops it navigating
 * away), its pictures show only when they're inline data, and any other picture is a link to click.
 * Messages from a plugin with "network", from a model or from the user show as always.
 */

/** Whether this message is shown without the network. */
export function shownOffline(message: { from?: { offline?: boolean } }): boolean {
  return message.from?.offline === true
}

/** The page an ```html block runs in. */
export function previewPage(offline: boolean): string {
  return offline ? 'html-preview-offline.html' : 'html-preview.html'
}

/** The iframe's sandbox: offline, no popups or forms (each would open or send to an address). */
export function previewSandbox(offline: boolean): string {
  return offline ? 'allow-scripts allow-modals' : 'allow-scripts allow-popups allow-forms allow-modals'
}

/** Whether a picture may load where it is: offline, only inline data (data: or blob:), never an address. */
export function imageLoads(src: string, offline: boolean): boolean {
  return !offline || /^(data:image\/|blob:)/i.test(src.trim())
}
