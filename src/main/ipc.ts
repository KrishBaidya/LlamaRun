import { existsSync, mkdirSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, shell, systemPreferences, type WebContents } from 'electron'
import type { EventChannel, EventChannels, InvokeChannel, InvokeChannels } from '@shared/ipc'
import type { ChatSetup, McpServerConfig, PluginAppPermission, Settings, ThinkingChoice } from '@shared/types'
import { APP_PERMISSION_IDS } from './plugins/manifest'
import { THINKING_CHOICES } from '@shared/thinking'
import { DEFAULT_CLOUD_MODEL } from '@shared/constants'
import { analytics } from './analytics'
import { approvals } from './assistant/approval'
import { installBrief } from './assistant/builtins'
import { readDocument } from './attachments/read'
import { auth, PROFILE_FRESH_MS } from './auth'
import { chatService, contextsFor } from './chats/service'
import { searchChats } from './chats/search'
import { toolImageData } from './chats/toolImages'
import { agents } from './chats/subagent'
import { chatStore } from './chats/store'
import { activeHotkey, registerHotkey } from './hotkey'
import { modelCatalog } from './llm'
import { isCloudModel } from './llm/models'
import { listOllamaModels } from './llm/ollama'
import { configFromDirectoryEntry, isServerConfig } from './mcp/config'
import { clearDirectoryCache, directoryReadme, getDirectoryServer, listDirectory } from './mcp/directory'
import { mcp } from './mcp/manager'
import { appContext } from './mcp/appContext'
import { appTools } from './mcp/appTools'
import { memoryStore } from './memory/store'
import { stopRoutine } from './routines/scheduler'
import { routineStore } from './routines/store'
import { exportChat } from './chats/exportFile'
import { cancelBundle, inspectBundle, installBundle, listBundles, removeBundle, setBundleEnabled } from './plugins/claudeBundle'
import { channelHub } from './channels'
import { claudeCodeHooks, loadHooks, saveHooks } from './assistant/hooks'
import { pluginDataPath, pluginsDir } from './paths'
import { pluginHost } from './plugins/host'
import { discardReview, inspectPlugin, installPlugin } from './plugins/install'
import { isPermission, PERMISSIONS } from './plugins/permissions'
import { getDialog, resolveDialog, sizeDialog } from './plugins/ui/dialogs'
import { hudHost } from './plugins/ui/hud'
import { pluginWindows, registerPanelIpc } from './plugins/ui/panels'
import { pluginSettings } from './plugins/ui/settingsForms'
import { settings } from './settings'
import { installSkills } from './skills/install'
import { skillsDir, skillStore, skillWorkspace } from './skills/store'
import { closeOnboarding } from './windows/onboarding'
import { isChatWindow, openChatWindow } from './windows/chat'
import { terminal } from './terminal'
import { appearance } from './windows/load'
import { closeModelMenu, openModelMenu, resizeModelMenu } from './windows/modelMenu'
import { getOverlay, hideOverlay, holdOverlayOpen, resizeOverlay, setOverlayChat, showOverlay } from './windows/overlay'
import { hideTrayFlyout, resizeTrayFlyout } from './windows/trayFlyout'
import { updates } from './updates'
import { downloadPlugin, listMarketplace } from './plugins/marketplace'
import { sync, syncLocalChats } from './sync'
import { checkPluginUpdates } from './plugins/updater'
import { findPlugin, rollbackPlugin } from './plugins/evolve'
import { listVersions } from './plugins/versions'
import { healthOf } from './plugins/health'
import { openSettings } from './windows/settings'

export function broadcast<E extends EventChannel>(channel: E, payload: EventChannels[E]): void {
  for (const win of BrowserWindow.getAllWindows()) {
    // Plugin panels only ever get their own view's messages.
    if (!win.isDestroyed() && !pluginWindows.has(win)) win.webContents.send(channel, payload)
  }
}

function handle<C extends InvokeChannel>(
  channel: C,
  fn: (
    event: Electron.IpcMainInvokeEvent,
    ...args: Parameters<InvokeChannels[C]>
  ) => ReturnType<InvokeChannels[C]> | Promise<Awaited<ReturnType<InvokeChannels[C]>>>
): void {
  ipcMain.handle(channel, (event, ...args) => fn(event, ...(args as Parameters<InvokeChannels[C]>)))
}

/**
 * Theme CSS from plugins (the "appearance" permission), in every app window
 * except plugin panels. It goes in as the page's last <style>, so it wins over
 * the app's own rules for the same selectors (insertCSS sheets come first).
 */
async function injectCss(win: BrowserWindow): Promise<void> {
  if (win.isDestroyed() || pluginWindows.has(win)) return
  const css = JSON.stringify(pluginHost.css())
  await win.webContents.executeJavaScript(
    `(() => { let s = document.getElementById('llamarun-plugin-theme'); const css = ${css};
      if (!css) { s?.remove(); return }
      if (!s) { s = document.createElement('style'); s.id = 'llamarun-plugin-theme' }
      s.textContent = css; document.head.appendChild(s) })()`
  )
}

function applyPluginCss(): void {
  for (const win of BrowserWindow.getAllWindows()) void injectCss(win).catch(() => {})
}

/** The chat each window shows. */
const openChats = new WeakMap<WebContents, string | null>()

/** Sends a chat's event to the windows showing that chat; the others have no use for it. */
function sendChatEvent(event: EventChannels['chat:event']): void {
  const chatId = event.type === 'chat' ? event.chat.id : event.chatId
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && openChats.get(win.webContents) === chatId) win.webContents.send('chat:event', event)
  }
}

export function applyStartup(enabled: boolean): void {
  if (!app.isPackaged) return // don't register the dev electron binary as a login item
  app.setLoginItemSettings({ openAtLogin: enabled, args: ['--hidden'] })
}

/** Plugins we ship or publish are named in analytics; anything else a user made or installed is "custom". */
const KNOWN_PLUGINS = new Set(['edith', 'plugin_creator', 'prompt_logger', 'ui_showcase', 'chat_studio', 'usage_insights', 'lsp_diagnostics', 'quick_launch', 'image_tools', 'space_finder'])
const pluginLabel = (id: string): string => (KNOWN_PLUGINS.has(id) ? id : 'custom')

/** Where a skill came from, without the path or link itself. */
const sourceKind = (source: string): string =>
  /^(https?:|git@|[\w.-]+\/[\w.-]+$)/i.test(source.trim()) ? 'link' : /\.(zip|skill)$/i.test(source) ? 'zip' : 'folder'

/** Cloud model ids are ours; local model tags are what the user pulled in Ollama. */
const modelProps = (model: string): { provider: string; model: string } => ({ provider: isCloudModel(model) ? 'cloud' : 'ollama', model })

export function registerIpc(): void {
  handle('app:openExternal', (_e, url) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
  })
  handle('app:openSettings', (_e, route) => void openSettings(route ?? '/'))
  handle('app:quit', () => app.quit())
  handle('app:appearance', () => {
    const { dark: _dark, ...info } = appearance()
    return info
  })
  handle('app:openChat', (_e, chatId) => {
    hideOverlay()
    openChatWindow(chatId)
  })

  handle('settings:get', () => settings.all)
  handle('settings:set', (_e, patch) => {
    const allowed: (keyof Settings)[] = [
      'selectedModel',
      'appOpacity',
      'startupEnabled',
      'hotkey',
      'windowWidthPct',
      'windowHeightPct',
      'overlayNewChatAfterMinutes',
      'memoryEnabled',
      'skillsEnabled',
      'allowedCommands',
      'commandRules',
      'reviewAfterTasks',
      'notifyWhenDone',
      'commandSandbox',
      'reviewMinToolCalls',
      'autoCompact',
      'autoCompactPercent',
      'modelContext',
      'computerUse',
      'computerScreenshots',
      'computerAllowedApps',
      'computerBlockedApps',
      'telemetryEnabled',
      'tintedGlass',
      // Settings > Plugins "Update verified plugins automatically", and an MCP app's "Always allow".
      'pluginAutoUpdate',
      'mcpAppsTrusted'
    ]
    const clean = Object.fromEntries(Object.entries(patch).filter(([k]) => allowed.includes(k as keyof Settings)))
    return settings.set(clean)
  })
  handle('settings:reset', () => settings.reset())
  handle('settings:hotkeyStatus', () => ({ active: activeHotkey(), requested: settings.get('hotkey') }))

  handle('models:list', (_e, options) => modelCatalog({ force: options?.force === true }))

  handle('chats:list', () => chatService.list())
  handle('chats:search', (_e, query) => searchChats(String(query ?? ''), { limit: 30 }))
  handle('chats:get', (_e, id) => chatService.get(id))
  handle('chats:rename', (_e, id, title) => chatService.rename(id, title))
  handle('chats:delete', (_e, id) => chatService.delete(id))

  // The chat window's terminal answers only the chat window's own page, never a frame inside it.
  const chatPage = (e: Electron.IpcMainInvokeEvent): Electron.WebContents => {
    const frame = e.senderFrame
    if (!isChatWindow(BrowserWindow.fromWebContents(e.sender)) || !frame || frame.frameToken !== e.sender.mainFrame.frameToken) {
      throw new Error('Only the chat window has a terminal')
    }
    return e.sender
  }
  handle('terminal:start', (e, request) => terminal.start(chatPage(e), request))
  handle('terminal:write', (e, id, data) => terminal.write(chatPage(e), id, data))
  handle('terminal:resize', (e, id, cols, rows) => terminal.resize(chatPage(e), id, cols, rows))
  handle('terminal:ack', (e, id, chars) => terminal.ack(chatPage(e), id, chars))
  handle('terminal:focus', (e, id, focused) => terminal.focus(chatPage(e), id, focused))
  handle('terminal:setChat', (e, id, chatId) => terminal.setChat(chatPage(e), id, chatId))
  handle('terminal:kill', (e, id) => terminal.kill(chatPage(e), id))
  handle('chats:setModel', (_e, id, model) => {
    analytics.track('model_selected', { scope: 'chat', ...modelProps(String(model)) })
    return chatService.setModel(id, model)
  })
  handle('chats:setThinking', (_e, id, thinking) =>
    chatService.setThinking(String(id), THINKING_CHOICES.includes(thinking as ThinkingChoice) ? (thinking as ThinkingChoice) : undefined)
  )
  handle('chats:send', (e, chatId, text, model, attachments, thinking, setup) => {
    const used = model || (chatId ? chatService.get(chatId)?.model : undefined) || settings.get('selectedModel')
    const files = (attachments ?? []) as { kind: string }[]
    analytics.track('message_sent', {
      surface: getOverlay()?.webContents === e.sender ? 'overlay' : 'chat',
      new_chat: !chatId,
      images: files.filter((a) => a.kind === 'image').length,
      documents: files.filter((a) => a.kind === 'document').length,
      slash: /^\s*\//.test(String(text ?? '')),
      ...modelProps(String(used ?? ''))
    })
    const choice = (setup ?? {}) as ChatSetup
    return chatService.send(chatId, text, model, attachments, THINKING_CHOICES.includes(thinking as ThinkingChoice) ? (thinking as ThinkingChoice) : undefined, {
      ...(choice.plan === true ? { plan: true } : {}),
      ...(choice.permissionMode === 'accept-edits' ? { permissionMode: 'accept-edits' as const } : {}),
      ...(typeof choice.project === 'string' ? { project: choice.project } : {})
    })
  })
  handle('chats:setPlan', (_e, id, plan) => chatService.setPlan(String(id), plan === true))
  handle('chats:setPermissionMode', (_e, id, mode) => chatService.setPermissionMode(String(id), mode === 'accept-edits' ? 'accept-edits' : 'manual'))
  handle('chats:setProject', (_e, id, folder) => chatService.setProject(String(id), typeof folder === 'string' ? folder : null))
  handle('chats:pickFolder', async (e) => {
    const parent = BrowserWindow.fromWebContents(e.sender)
    const options = { title: 'Choose the folder this chat works in', properties: ['openDirectory' as const] }
    const { canceled, filePaths } = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
    return canceled || !filePaths[0] ? null : filePaths[0]
  })
  const channelId = (id: unknown): 'telegram' | 'discord' => (id === 'discord' ? 'discord' : 'telegram')
  handle('channels:status', () => channelHub.status())
  handle('channels:connect', (_e, id, token) => channelHub.connect(channelId(id), String(token ?? '')))
  handle('channels:disconnect', (_e, id) => channelHub.disconnect(channelId(id)))
  handle('channels:approve', (_e, id, peer) => channelHub.approve(channelId(id), String(peer ?? '')))
  handle('channels:block', (_e, id, peer) => channelHub.block(channelId(id), String(peer ?? '')))
  handle('channels:unpair', (_e, id, peer) => channelHub.unpair(channelId(id), String(peer)))
  handle('channels:setDeliver', (_e, on) => channelHub.setDeliver(on === true))
  const bundleDeps = { addMcpServer: (s: McpServerConfig) => mcp.saveServer(s), removeMcpServer: (n: string) => mcp.remove(n), setMcpServerEnabled: (n: string, on: boolean) => mcp.setEnabled(n, on) }
  handle('bundles:inspect', (_e, input) => inspectBundle(String(input ?? '').trim()))
  handle('bundles:install', async (_e, token) => (await installBundle(String(token), bundleDeps), listBundles()))
  handle('bundles:cancel', (_e, token) => cancelBundle(String(token)))
  handle('bundles:list', () => listBundles())
  handle('bundles:remove', async (_e, name) => (await removeBundle(String(name), bundleDeps), listBundles()))
  handle('bundles:setEnabled', async (_e, name, enabled) => (await setBundleEnabled(String(name), enabled === true, bundleDeps), listBundles()))
  handle('hooks:get', () => loadHooks())
  handle('hooks:save', (_e, config) => saveHooks(config))
  handle('hooks:claudeCode', () => claudeCodeHooks())
  handle('chats:compact', (_e, id, instructions) => chatService.compact(id, instructions))
  handle('chats:answerApproval', (_e, id, answer) => approvals.answer(id, answer))
  handle('chats:undoFiles', (_e, chatId, messageId, confirmed) => chatService.undoFiles(String(chatId), String(messageId), confirmed === true))
  handle('chats:stopAgent', (_e, chatId, agentId) => agents.stop(String(chatId), String(agentId)))
  handle('chats:revealFile', (_e, chatId, path) => {
    // Only shows the file in Explorer (never opens it), resolved where the chat's tools resolve it: its folder, else the skill workspace.
    const chat = chatStore.get(String(chatId))
    const full = resolve(chat?.project ?? skillWorkspace(), String(path))
    if (isAbsolute(full) && existsSync(full)) shell.showItemInFolder(full)
  })
  handle('chats:answerQuestion', (_e, id, text) => approvals.reply(String(id), String(text ?? '')))
  handle('chats:keepSuggestion', (_e, chatId, messageId, what) => chatService.keepSuggestion(String(chatId), String(messageId), what))
  handle('chats:pendingApproval', (e, chatId) => {
    openChats.set(e.sender, chatId)
    return chatId ? approvals.current(chatId) : null
  })
  handle('chats:contextUsage', (_e, id, model) => chatService.contextUsage(id, model))
  handle('models:context', (_e, models) => contextsFor(models))
  handle('chats:cancel', (_e, id) => chatService.cancel(id))
  handle('chats:retry', (_e, id) => chatService.retry(id))
  handle('chats:export', (_e, chatId) => exportChat(String(chatId)))
  handle('chats:queue', (_e, chatId, text) => chatService.queue(String(chatId), String(text ?? '')))
  handle('chats:steer', (_e, chatId, id) => chatService.steer(String(chatId), String(id)))
  handle('chats:unqueue', (_e, chatId, id) => chatService.unqueue(String(chatId), String(id)))
  handle('chats:queued', (_e, chatId) => chatService.queuedFor(String(chatId)))
  handle('chats:toolImage', (_e, id) => toolImageData(String(id)))
  handle('chats:edit', (_e, chatId, messageId, text, undo, confirmed) => chatService.edit(String(chatId), String(messageId), String(text ?? ''), undo === true, confirmed === true))
  handle('chats:switchVersion', (_e, chatId, messageId, index) => chatService.switchVersion(String(chatId), String(messageId), Number(index)))

  handle('attachments:read', (_e, name, mimeType, bytes) => readDocument(String(name), String(mimeType ?? ''), bytes))

  handle('memory:list', () => memoryStore.list())
  handle('routines:list', () => routineStore.list())
  handle('routines:add', (_e, prompt, when, quiet) => (routineStore.add(String(prompt), String(when), undefined, quiet === true), routineStore.list()))
  handle('routines:setQuiet', (_e, id, quiet) => (routineStore.update(String(id), { quiet: quiet === true }), routineStore.list()))
  handle('routines:act', (_e, id, action) => (action === 'stop' ? stopRoutine(String(id)) : routineStore.act(String(id), action), routineStore.list()))
  handle('memory:add', (_e, text) => (analytics.track('memory_changed', { action: 'add', source: 'user' }), memoryStore.add(String(text), 'user'), memoryStore.list()))
  handle('memory:update', (_e, id, text) => (analytics.track('memory_changed', { action: 'update', source: 'user' }), memoryStore.update(id, String(text), 'user'), memoryStore.list()))
  handle('memory:remove', (_e, id) => (analytics.track('memory_changed', { action: 'remove', source: 'user' }), memoryStore.remove(id), memoryStore.list()))
  handle('memory:clear', () => (analytics.track('memory_changed', { action: 'clear', source: 'user' }), memoryStore.clear(), memoryStore.list()))

  handle('skills:list', () => skillStore.list())
  handle('skills:install', async (_e, source) => {
    const installed = await installSkills(String(source))
    analytics.track('skill_installed', { source: sourceKind(String(source)), count: installed.length })
    return installed
  })
  handle('skills:installWithAi', (_e, source) => {
    analytics.track('skill_install_with_ai_started')
    openChatWindow(chatService.startInstaller(installBrief(String(source).trim())))
  })
  handle('skills:pick', async (e, kind) => {
    const parent = BrowserWindow.fromWebContents(e.sender) ?? undefined
    const options: Electron.OpenDialogOptions =
      kind === 'zip'
        ? { title: 'Choose a skill ZIP', properties: ['openFile'], filters: [{ name: 'Skill', extensions: ['zip', 'skill'] }] }
        : { title: 'Choose a skill folder', properties: ['openDirectory'] }
    const picked = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
    return picked.canceled ? null : (picked.filePaths[0] ?? null)
  })
  handle('skills:remove', (_e, id) => (analytics.track('skill_removed'), skillStore.remove(id), skillStore.list()))
  handle('skills:setEnabled', (_e, ids, enabled) => (analytics.track('skill_toggled', { enabled: !!enabled }), skillStore.setEnabled(ids, enabled)))
  handle('skills:setTrusted', (_e, id, trusted) => (skillStore.setTrusted(id, trusted), skillStore.list()))
  handle('skills:openFolder', (_e, id) => {
    const folder = id ? skillStore.list().find((s) => s.id === id)?.folder : skillsDir()
    if (!folder) return
    if (id) skillStore.markOpened(id)
    mkdirSync(folder, { recursive: true })
    void shell.openPath(folder)
  })

  handle('commands:list', () => chatService.commands())

  handle('overlay:hide', () => hideOverlay())
  handle('tray:hide', () => hideTrayFlyout())
  handle('plugins:checkUpdates', () => checkPluginUpdates())
  handle('plugins:versions', (_e, id) => listVersions(String(id)))
  handle('plugins:rollback', async (_e, id, version) => {
    await rollbackPlugin(String(id), String(version))
    return pluginHost.list
  })
  handle('plugins:health', (_e, id) => healthOf(String(id)))
  handle('plugins:repairs', async (_e, id) => (await import('./plugins/selfRepair')).repairState(findPlugin(String(id))))
  handle('plugins:setRepairEnabled', async (_e, id, enabled) => {
    const repair = await import('./plugins/selfRepair')
    repair.setRepairEnabled(String(id), Boolean(enabled))
    return repair.repairState(findPlugin(String(id)))
  })
  handle('plugins:setRepairLocal', async (_e, id, local) => {
    const repair = await import('./plugins/selfRepair')
    repair.setRepairLocal(String(id), Boolean(local))
    return repair.repairState(findPlugin(String(id)))
  })
  handle('plugins:applyFix', async (_e, id, fixId) => {
    const repair = await import('./plugins/selfRepair')
    // Kept in the list until it's in: a fix that fails to apply can still be tried again or dismissed.
    const fix = repair.peekFix(String(id), String(fixId))
    if (!fix) throw new Error('That fix is gone')
    const { evolvePlugin } = await import('./plugins/evolve')
    const result = await evolvePlugin({ plugin: String(id), goal: fix.what, files: fix.files, remove: fix.remove, mode: 'you', allow: fix.allow, baseVersion: fix.version })
    if (!result.startsWith('Applied')) throw new Error(result.split('. Read')[0])
    repair.takeFix(String(id), String(fixId))
    return repair.repairState(findPlugin(String(id)))
  })
  handle('plugins:dismissFix', async (_e, id, fixId) => {
    const repair = await import('./plugins/selfRepair')
    repair.takeFix(String(id), String(fixId))
    return repair.repairState(findPlugin(String(id)))
  })
  handle('plugins:upgradeNow', async (_e, id, pkg) => {
    const repair = await import('./plugins/selfRepair')
    const outcome = await repair.upgradeNow(String(id), String(pkg))
    if (outcome.status !== 'applied') throw new Error(outcome.detail)
    return repair.repairState(findPlugin(String(id)))
  })
  handle('plugins:undoChange', async (_e, id, version) => {
    await (await import('./plugins/selfRepair')).undoChange(String(id), String(version))
    return pluginHost.list
  })
  handle('marketplace:list', (_e, query) => listMarketplace(typeof query === 'string' ? query : ''))
  handle('marketplace:download', (_e, id, version) => downloadPlugin(String(id), typeof version === 'string' ? version : 'latest'))
  handle('updates:status', () => updates.status)
  handle('updates:check', () => updates.check())
  handle('updates:install', () => updates.install())
  handle('sync:status', () => sync.status())
  handle('sync:now', () => sync.syncNow())
  handle('sync:localChats', () => syncLocalChats())
  handle('sync:chat', (_e, chatId) => syncLocalChats(String(chatId)))
  handle('tray:resize', (_e, height) => resizeTrayFlyout(Number(height)))
  handle('overlay:holdOpen', (e) => holdOverlayOpen(e.sender))
  handle('overlay:resize', (_e, height) => resizeOverlay(Number(height)))
  handle('modelMenu:open', (e, anchor, value) => {
    const parent = BrowserWindow.fromWebContents(e.sender)
    if (!parent) return
    return openModelMenu(parent, anchor, String(value ?? ''), (chosen, refocus) => {
      if (parent.isDestroyed()) return
      parent.webContents.send('overlay:modelMenu', { chosen: chosen ?? null })
      if (refocus && parent.isVisible()) parent.focus()
    })
  })
  handle('modelMenu:choose', (_e, model) => closeModelMenu(String(model)))
  handle('modelMenu:close', () => closeModelMenu())
  handle('modelMenu:resize', (_e, height) => resizeModelMenu(Number(height)))
  handle('overlay:setChat', (_e, chatId) => setOverlayChat(chatId))

  handle('onboarding:finish', async (_e, mode) => {
    if (!settings.get('selectedModel')) {
      const local = mode === 'skip' ? await listOllamaModels() : []
      settings.set({ selectedModel: local[0]?.id ?? DEFAULT_CLOUD_MODEL })
    }
    settings.set({ isFirstRun: false })
    analytics.track('onboarding_completed', { mode: String(mode) })
    closeOnboarding()
    showOverlay('onboarding')
  })

  handle('auth:signIn', () => auth.openLogin())
  handle('auth:signOut', () => auth.signOut())
  handle('auth:profile', () => auth.profile())
  handle('account:openUpgrade', () => (analytics.track('upgrade_clicked'), auth.openUpgrade()))
  handle('account:openAccount', () => auth.openAccount())
  handle('account:refresh', () => auth.refreshProfile({ maxAgeMs: PROFILE_FRESH_MS }))

  handle('mcp:list', () => mcp.servers())
  handle('mcp:status', () => mcp.statuses())
  handle('mcp:saveServer', async (_e, server) => {
    if (!isServerConfig(server)) throw new Error('Invalid MCP server configuration')
    const existed = mcp.servers().some((s) => s.name === server.name)
    await mcp.saveServer(server)
    analytics.track(existed ? 'mcp_server_updated' : 'mcp_server_added', { transport: String(server.mcpType) })
  })
  handle('mcp:remove', (_e, name) => (analytics.track('mcp_server_removed'), mcp.remove(name)))
  handle('mcp:setEnabled', (_e, name, enabled) => mcp.setEnabled(String(name), enabled === true))
  handle('mcp:signIn', (_e, name) => mcp.signIn(String(name)))
  handle('mcp:signOut', (_e, name) => mcp.signOut(String(name)))
  handle('mcp:directory', (_e, query) => listDirectory(query))
  handle('mcp:clearDirectoryCache', () => clearDirectoryCache())
  handle('mcp:directoryServer', (_e, id) => getDirectoryServer(id))
  // MCP Apps: a tool's interface asks for its page, calls its own server's tools, writes in the chat, tells the model what it shows.
  handle('mcpApps:resource', (_e, server, uri) => mcp.appResource(String(server), String(uri)))
  handle('mcpApps:callTool', (_e, server, name, args) => mcp.appCallTool(String(server), String(name), args && typeof args === 'object' ? (args as Record<string, unknown>) : {}))
  handle('mcpApps:readResource', (_e, server, uri) => mcp.appReadResource(String(server), String(uri)))
  handle('mcpApps:listTools', (_e, server) => mcp.appListTools(String(server)))
  handle('mcpApps:listResources', (_e, server) => mcp.appListResources(String(server)))
  handle('mcpApps:message', (_e, chatId, _server, text) => {
    const id = String(chatId)
    const message = String(text ?? '').trim()
    if (!message) return
    if (chatService.isRunning(id)) chatService.queue(id, message)
    else void chatService.send(id, message).catch(() => {})
  })
  handle('mcpApps:setContext', (_e, chatId, server, text) => appContext.set(String(chatId), String(server), String(text ?? '')))
  handle('mcpApps:registerTools', (e, chatId, viewId, server, tools) => appTools.register(e.sender, String(chatId), String(viewId), String(server), tools))
  handle('mcpApps:unregisterTools', (_e, viewId) => appTools.unregister(String(viewId)))
  handle('mcpApps:appToolResult', (_e, requestId, result) => appTools.answer(String(requestId), result))
  handle('mcp:readme', (_e, id) => directoryReadme(String(id)))
  handle('mcp:configFromDirectory', (_e, server) => configFromDirectoryEntry(server.name, server.serverConfig))

  // As they are now: ones still loading show as starting, and plugins:changed follows.
  handle('plugins:list', () => {
    pluginHost.open()
    return pluginHost.list
  })
  handle('plugins:runtime', () => pluginHost.status)
  handle('plugins:setEnabled', (_e, id, enabled) => {
    analytics.track('plugin_toggled', { plugin: pluginLabel(String(id)), enabled: !!enabled })
    return pluginHost.setEnabled(id, enabled)
  })
  handle('plugins:reload', (_e, id) => pluginHost.reload(id))
  handle('plugins:remove', (_e, id) => (analytics.track('plugin_removed', { plugin: pluginLabel(String(id)) }), pluginHost.remove(id)))
  handle('plugins:inspect', async (event, kind) => {
    const parent = BrowserWindow.fromWebContents(event.sender) ?? undefined
    const options: Electron.OpenDialogOptions =
      kind === 'zip'
        ? { title: 'Install plugin (.zip)', properties: ['openFile'], filters: [{ name: 'Plugin archive', extensions: ['zip'] }] }
        : { title: kind === 'link' ? 'Link a plugin folder for development' : 'Select plugin folder', properties: ['openDirectory'] }
    const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
    if (result.canceled || !result.filePaths[0]) return null
    return inspectPlugin(result.filePaths[0], kind)
  })
  handle('plugins:install', async (_e, source, kind, grants) => {
    const approved = (grants ?? []).filter(isPermission)
    const id = await installPlugin(source, kind, approved)
    pluginHost.log('info', `installed plugin ${id} (${kind}) with permissions: ${approved.join(', ') || 'none'}`)
    analytics.track('plugin_installed', { plugin: pluginLabel(id), kind: String(kind), permissions: approved.length })
    return pluginHost.reload()
  })
  handle('plugins:discard', (_e, source, kind) => discardReview(String(source), kind))
  handle('plugins:setGrants', (_e, id, grants) => pluginHost.setGrants(id, (grants ?? []).filter(isPermission)))
  handle('plugins:permissionCatalog', () => Object.values(PERMISSIONS))
  handle('plugins:settings', (_e, id) => pluginHost.settingsView(id))
  handle('plugins:saveSettings', (_e, id, values) => pluginHost.saveSettings(id, values ?? {}))
  handle('plugins:openFolder', () => void shell.openPath(pluginsDir()))
  handle('plugins:openDataFolder', (_e, id) => {
    if (!pluginHost.manifestOf(id)) throw new Error(`Unknown plugin: ${id}`)
    const dir = pluginDataPath(String(id))
    mkdirSync(dir, { recursive: true })
    void shell.openPath(dir)
  })
  handle('plugins:runAction', (_e, id, action) => pluginHost.runAction(id, action))
  handle('plugins:installApp', (_e, id, action) =>
    // From its plugin page: an action, or null for "Its own window" (undefined: no choice offered).
    pluginHost.installApp(String(id), action === undefined ? {} : { opener: typeof action === 'string' && action ? action : null })
  )
  handle('plugins:setAppAction', (_e, id, action) => pluginHost.setAppAction(String(id), typeof action === 'string' && action ? action : null))
  handle('plugins:removeApp', (_e, id) => pluginHost.removeApp(String(id)))
  handle('plugins:openApp', (_e, id) => pluginHost.openApp(String(id)))
  handle('plugins:setAppPermissions', (_e, id, granted) =>
    pluginHost.setAppPermissions(String(id), Array.isArray(granted) ? granted.filter((p): p is PluginAppPermission => APP_PERMISSION_IDS.includes(p)) : [])
  )
  handle('plugins:surfaces', () => pluginHost.surfaces())
  handle('plugins:renderBlock', (_e, language, code) => pluginHost.renderBlock(String(language ?? ''), String(code ?? '')))
  handle('plugins:clickButton', (_e, plugin, id, context) => pluginHost.clickButton(String(plugin), String(id), context ?? { chatId: null }))
  handle('plugins:clickStatus', (_e, plugin, id) => pluginHost.clickStatus(String(plugin), String(id)))
  handle('plugins:renderToolCard', (_e, server, tool, call) => pluginHost.renderToolCard(String(server), String(tool), call))
  handle('plugins:attach', (_e, plugin, id, chatId) => pluginHost.attach(String(plugin), String(id), chatId ? String(chatId) : null))
  handle('plugins:search', (_e, query, shown) =>
    pluginHost.search(
      String(query ?? ''),
      Array.isArray(shown) ? shown.map((r: { plugin?: unknown; provider?: unknown; id?: unknown }) => ({ plugin: String(r?.plugin ?? ''), provider: String(r?.provider ?? ''), id: String(r?.id ?? '') })) : []
    )
  )
  handle('plugins:searchSelect', (_e, plugin, provider, id) => pluginHost.searchSelect(String(plugin), String(provider), String(id)))
  handle('plugins:page', (_e, plugin, id) => pluginHost.pageTree(String(plugin), String(id)))
  handle('plugins:pageEvent', (_e, plugin, id, event, payload, handler) =>
    pluginHost.pageEvent(String(plugin), String(id), String(event), payload ?? null, typeof handler === 'string' ? handler : undefined)
  )

  handle('hud:get', () => hudHost.snapshot())
  handle('hud:click', (_e, key) => hudHost.click(key))
  handle('hud:dismiss', (_e, key) => hudHost.dismiss(key))
  handle('hud:setInteractive', (_e, interactive) => hudHost.setInteractive(!!interactive))
  handle('pluginDialog:get', (_e, id) => getDialog(id))
  handle('pluginDialog:resolve', (_e, id, value) => resolveDialog(id, value))
  handle('pluginDialog:resize', (_e, id, height) => sizeDialog(id, height))
  registerPanelIpc((pluginId, viewId, event, payload, handler) => pluginHost.sendUiEvent(pluginId, viewId, event, payload, handler), {
    install: async (pluginId, hint) => void (await pluginHost.installApp(pluginId, { hint })),
    remove: async (pluginId) => void (await pluginHost.removeApp(pluginId)),
    openPluginPage: (pluginId) => void openSettings(`/plugins/${pluginId}`),
    notify: (pluginId, title, body) => void pluginHost.notifyAsApp(pluginId, title, body)
  })

  // Side effects of settings changes.
  settings.on('changed', (all, patch) => {
    if ('hotkey' in patch) registerHotkey(false)
    if ('startupEnabled' in patch) applyStartup(all.startupEnabled)
    if ('selectedModel' in patch && all.selectedModel) analytics.track('model_selected', { scope: 'default', ...modelProps(all.selectedModel) })
    if (patch.telemetryEnabled === true) analytics.track('telemetry_enabled')
    broadcast('settings:changed', all)
  })
  auth.on('changed', (profile) => broadcast('auth:changed', profile))
  mcp.on('changed', (statuses) => {
    broadcast('mcp:changed', statuses)
    // A server's prompts are / commands.
    broadcast('commands:changed', chatService.commands())
    void channelHub.refreshCommands()
  })
  pluginHost.on('changed', (list) => broadcast('plugins:changed', list))
  pluginHost.on('commands', () => {
    broadcast('commands:changed', chatService.commands())
    void channelHub.refreshCommands()
  })
  pluginHost.on('css', applyPluginCss)
  pluginHost.on('surfaces', (surfaces) => broadcast('plugins:surfaces', surfaces))
  pluginHost.on('pageTree', (page) => broadcast('plugins:pageTree', page))
  app.on('browser-window-created', (_e, win) => {
    win.webContents.on('did-finish-load', () => void injectCss(win).catch(() => {}))
  })
  memoryStore.on('changed', (list) => broadcast('memory:changed', list))
  routineStore.on('changed', (list) => broadcast('routines:changed', list))
  channelHub.on('changed', (list) => broadcast('channels:changed', list))
  approvals.on('changed', (chatId, request) => {
    sendChatEvent({ type: 'approval', chatId, request })
    // Nobody can answer a question in a chat no window shows: open it.
    if (request && !BrowserWindow.getAllWindows().some((w) => w.isVisible() && openChats.get(w.webContents) === chatId)) {
      openChatWindow(chatId)
    }
  })
  skillStore.on('changed', (list) => {
    broadcast('skills:changed', list)
    broadcast('commands:changed', chatService.commands())
    void channelHub.refreshCommands()
  })
  pluginSettings.on('changed', (id) => broadcast('plugins:settingsChanged', id))
  chatService.on('event', sendChatEvent)
  chatService.on('changed', (list) => broadcast('chats:changed', list))
  updates.on('changed', (status) => broadcast('updates:changed', status))
  sync.on('changed', (status) => broadcast('sync:changed', status))
  // Only the accent color is a Windows thing.
  if (process.platform === 'win32') systemPreferences.on('accent-color-changed', () => broadcast('settings:changed', settings.all))
}
