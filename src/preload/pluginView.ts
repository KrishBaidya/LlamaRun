// Preload for plugin panel windows. Plugin code (TSX) runs in these pages, so
// they get this narrow bridge instead of window.llamarun: they can only talk
// to their own plugin, and only through the main process.
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'

type Listener = (payload: unknown) => void

function subscribe(channel: string, listener: Listener): () => void {
  const wrapped = (_e: IpcRendererEvent, payload: unknown): void => listener(payload)
  ipcRenderer.on(channel, wrapped)
  return () => ipcRenderer.removeListener(channel, wrapped)
}

contextBridge.exposeInMainWorld('llamarunView', {
  platform: process.platform,
  // Passed by src/main/locale.ts. (Not a shared module: a sandboxed preload must be a single file.)
  locale: process.argv.find((arg) => arg.startsWith('--llamarun-locale='))?.split('=')[1],
  init: () => ipcRenderer.invoke('pluginView:init'),
  /** Send an event to the plugin; resolves with the handler's return value. */
  send: (event: string, payload?: unknown, handler?: string) => ipcRenderer.invoke('pluginView:event', event, payload, handler),
  close: () => ipcRenderer.invoke('pluginView:close'),
  setTitle: (title: string) => ipcRenderer.invoke('pluginView:setTitle', title),
  /** The window's app menu (Install as app, Keep on top): a native menu, so only the user can pick from it. */
  appMenu: (x: number, y: number) => ipcRenderer.invoke('pluginView:appMenu', x, y),
  /** With the always_on_top app permission, in the installed app's window. */
  setAlwaysOnTop: (on: boolean) => ipcRenderer.invoke('pluginView:setAlwaysOnTop', on),
  /** With the notifications app permission, in the installed app's window. */
  notify: (title: string, body: string) => ipcRenderer.invoke('pluginView:notify', title, body),
  onApp: (listener: Listener) => subscribe('pluginView:app', listener),
  onTree: (listener: Listener) => subscribe('pluginView:tree', listener),
  onState: (listener: Listener) => subscribe('pluginView:state', listener),
  onTitle: (listener: Listener) => subscribe('pluginView:title', listener),
  onAppearance: (listener: Listener) => subscribe('pluginView:appearance', listener)
})
