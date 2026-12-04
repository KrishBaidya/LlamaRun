import { app, Menu, nativeImage, Tray } from 'electron'
import { iconPath } from './paths'
import { settings } from './settings'
import { openChatWindow } from './windows/chat'
import { openSettings } from './windows/settings'
import { showOverlay } from './windows/overlay'
import { toggleTrayFlyout } from './windows/trayFlyout'
import { updates } from './updates'

let tray: Tray | null = null

function prettyHotkey(accelerator: string): string {
  return accelerator.replace('CommandOrControl', process.platform === 'darwin' ? 'Cmd' : 'Ctrl')
}

export function createTray(): Tray {
  const image = nativeImage.createFromPath(iconPath(process.platform === 'win32' ? 'icon.ico' : 'tray.png'))
  tray = new Tray(image.isEmpty() ? nativeImage.createFromPath(iconPath('tray.png')) : image)
  tray.setToolTip('Llama Run')
  const menu = (): Menu =>
    Menu.buildFromTemplate([
      { label: `Ask Llama Run  (${prettyHotkey(settings.get('hotkey'))})`, click: () => showOverlay('tray') },
      { label: 'Chats', click: () => openChatWindow() },
      { label: 'New Chat', click: () => openChatWindow(null) },
      { type: 'separator' },
      { label: 'Settings', click: () => openSettings('/') },
      { label: 'Plugins', click: () => openSettings('/plugins') },
      { label: 'MCP Servers', click: () => openSettings('/mcp') },
      { type: 'separator' },
      ...(updates.status.state === 'ready'
        ? ([{ label: `Restart to update to ${updates.status.available}`, click: () => updates.install() }] as Electron.MenuItemConstructorOptions[])
        : []),
      { label: 'Quit Llama Run', click: () => app.quit() }
    ])
  // Left click opens the flyout (status, quick ask, recent chats); right click shows the menu.
  tray.on('click', (_e, bounds) => toggleTrayFlyout(bounds))
  tray.on('right-click', () => tray?.popUpContextMenu(menu()))
  if (process.platform !== 'win32') tray.setContextMenu(menu())
  return tray
}
