import { resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { app, BrowserWindow, dialog, nativeImage, Notification } from 'electron'
import type { ChatEvent, ChatMessage } from '@shared/types'
import { readDocument } from './attachments/read'
import { PROTOCOL } from '@shared/constants'
import { analytics } from './analytics'
import { auth, PROFILE_FRESH_MS } from './auth'
import { closeDriver, warmDriver } from './computer/driver'
import { logCrash, reportCrashesTo } from './crashLog'
import { registerHotkey } from './hotkey'
import { followSpellCheckLanguage } from './locale'
import { applyStartup, registerIpc } from './ipc'
import { updates } from './updates'
import { startSync } from './sync'
import { startPluginUpdates } from './plugins/updater'
import { cloudUsage } from './llm/cloud'
import { mcp } from './mcp/manager'
import { installBundledPlugins } from './plugins/bundled'
import { pluginHost } from './plugins/host'
import { startRoutines } from './routines/scheduler'
import { hudHost } from './plugins/ui/hud'
import { LLAMARUN_AUMID, pluginActionArg, pluginAppArg } from './plugins/apps'
import { settings } from './settings'
import { createTray } from './tray'
import { openOnboarding } from './windows/onboarding'
import { attachContextMenu } from './windows/contextMenu'
import { createOverlay, markQuitting, showOverlay } from './windows/overlay'
import { stopAll as stopProcesses } from './assistant/processes'
import { closeTerminals } from './terminal'
import { stopParser } from './assistant/shellParse'
import { describeDays, describeUsage, usageStore } from './usage'
import { flushSamples } from './plugins/minedTests'
import { flushReach } from './plugins/reach'
import { modelCatalog } from './llm'
import { openSettings } from './windows/settings'
import { startApprovalNotices } from './notify'
import { channelHub } from './channels'
import { chatService, chatTools } from './chats/service'

/** What the launcher (index.ts) hands on to the running app. */
export interface RunningApp {
  /** Llama Run was started again: show it, open the app or link it was started with. */
  secondInstance(argv: string[]): void
  /** A llama-run:// link was opened. */
  openUrl(url: string): void
}

const protocolUrlIn = (argv: string[]): string | undefined => argv.find((a) => a.startsWith(`${PROTOCOL}://`))
const appOptions = (action: string | null): { action?: string } => (action === null ? {} : { action })

// ------------------------------------------------------------- deep links

/** The longest quitting waits for plugins, servers and analytics to finish. */
const QUIT_WAIT_MS = 10_000

/** How long to wait before re-reading a just-paid plan the payment webhook may not have activated yet. */
const BILLING_RECHECK_MS = 5000

/** `llama-run://billing?status=success|cancelled`: the website's checkout finished. */
async function handleBillingReturn(status: string | null): Promise<void> {
  analytics.track('checkout_returned', { status: status ?? 'unknown' })
  if (status !== 'success') {
    hudHost.toast('Llama Run', { message: 'Checkout cancelled', description: 'Your plan hasn’t changed.', kind: 'info' })
    return
  }
  let profile = await auth.refreshProfile()
  if (profile.signedIn && profile.plan?.tier !== 'pro') {
    hudHost.toast('Llama Run', { message: 'Payment received', description: 'Activating LlamaRun Pro…', kind: 'info' })
    await new Promise((r) => setTimeout(r, BILLING_RECHECK_MS))
    profile = await auth.refreshProfile()
  }
  if (!profile.signedIn) {
    hudHost.toast('Llama Run', { message: 'Payment received', description: 'Sign in to see your LlamaRun Pro plan.', kind: 'info' })
  } else if (profile.plan?.tier === 'pro') {
    hudHost.toast('Llama Run', { message: 'Welcome to LlamaRun Pro', description: 'Your new limits are active.', kind: 'success' })
  } else {
    hudHost.toast('Llama Run', {
      message: 'Still activating LlamaRun Pro',
      description: 'Your payment is being confirmed. Your plan updates in Settings within a few minutes.',
      kind: 'info',
      duration: 8
    })
    auth.scheduleRefresh(30_000)
  }
}

function handleProtocolUrl(rawUrl: string): void {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return
  }
  if (url.protocol === `${PROTOCOL}:` && url.hostname === 'billing') {
    void handleBillingReturn(url.searchParams.get('status'))
    return
  }
  auth.handleProtocolUrl(rawUrl).catch((err) => {
    hudHost.toast('Llama Run', { message: 'Sign-in didn’t finish', description: err instanceof Error ? err.message : String(err), kind: 'error' })
  })
}

// ------------------------------------------------------------------ startup

/** Everything Llama Run does once Electron is ready. Called by index.ts, which holds the single-instance lock. */
export function startApp(): RunningApp {
  // Only the kind and error class: messages and stacks can contain file paths.
  reportCrashesTo((kind, err) => analytics.track('app_error', { kind, error_name: err instanceof Error ? err.name : typeof err }))

  /** `--plugin-app=<id>`: started from a plugin app's shortcut, to open just that app's window. */
  const launchApp = pluginAppArg(process.argv)
  /** With it, `--plugin-action=<action>`: a task from the app's jump list, run instead of opening its window. */
  const launchAction = launchApp ? pluginActionArg(process.argv) : null

  if (process.defaultApp && process.argv.length >= 2) {
    app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [resolve(process.argv[1])])
  } else {
    app.setAsDefaultProtocolClient(PROTOCOL)
  }

  followSpellCheckLanguage()

  // Stay resident in the tray when every window is closed.
  app.on('window-all-closed', () => {})

  app.on('web-contents-created', (_e, contents) => {
    contents.on('render-process-gone', (_ev, details) => logCrash('render-process-gone', details.reason))
    attachContextMenu(contents)
  })

  let shuttingDown = false
  let finishing = false
  app.on('before-quit', (e) => {
    if (shuttingDown) return markQuitting()
    // A reply still being written can finish first, with the windows hidden (it stays in the tray).
    if (!finishing && chatService.working() > 0) {
      e.preventDefault()
      const choice = dialog.showMessageBoxSync({
        type: 'question',
        title: 'Llama Run',
        message: 'A reply is still being written.',
        detail: 'Finish it in the background, then quit?',
        buttons: ['Finish, then quit', 'Quit now', 'Cancel'],
        defaultId: 0,
        cancelId: 2,
        noLink: true
      })
      if (choice === 2) return
      finishing = true
      if (choice === 1) return app.quit()
      for (const w of BrowserWindow.getAllWindows()) w.hide()
      const wait = setInterval(() => {
        if (chatService.working() > 0) return
        clearInterval(wait)
        app.quit()
      }, 1000)
      return
    }
    markQuitting()
    shuttingDown = true
    e.preventDefault()
    stopProcesses()
    closeTerminals()
    stopParser()
    channelHub.stop()
    usageStore.flush()
    flushReach()
    flushSamples()
    // Give plugins their on_unload, close MCP servers, stop the computer-use driver and flush analytics
    // before exiting, out of sight. One that never answers doesn't keep Llama Run running unseen.
    for (const w of BrowserWindow.getAllWindows()) w.hide()
    const closed = Promise.allSettled([pluginHost.stop(), mcp.stop(), closeDriver(), analytics.shutdown()])
    void Promise.race([closed, new Promise((done) => setTimeout(done, QUIT_WAIT_MS))]).finally(() => app.quit())
  })

  if (process.platform === 'win32') app.setAppUserModelId(LLAMARUN_AUMID)
  analytics.start(settings.get('isFirstRun'))
  registerIpc()
  applyStartup(settings.get('startupEnabled'))
  startApprovalNotices((id) => chatService.get(id)?.title ?? '')

  // Everything below can wait until the first window is up. A chat that needs MCP tools sooner
  // starts the servers itself (mcp.ensureStarted), and the hotkey creates the overlay if needed.
  const later = (ms: number, task: () => unknown): void => {
    setTimeout(() => {
      try {
        const result = task()
        if (result instanceof Promise) result.catch((err) => logCrash('deferred startup', err))
      } catch (err) {
        logCrash('deferred startup', err)
      }
    }, ms)
  }
  later(1500, createOverlay)
  later(2500, () => mcp.ensureStarted())
  // A plugin app's shortcut: its plugin starts right away and opens its window; nothing else is shown.
  later(launchApp ? 0 : 3000, async () => {
    // Its first window, even one opened while its plugin installs or loads, is the app's.
    if (launchApp && !launchAction) pluginHost.expectApp(launchApp)
    // Alongside, not before: setting up a new bundled plugin downloads its packages.
    const bundled = installBundledPlugins().catch((err) => logCrash('bundled plugins', err))
    pluginHost.open()
    // Installed apps' keyboard shortcuts and tray icons (the ones the user allowed).
    pluginHost.startApps()
    if (launchApp) void pluginHost.openApp(launchApp, appOptions(launchAction))
    await bundled
    // Then keep them up to date with the marketplace.
    startPluginUpdates()
    // And repair the AI-built ones when they fail (and what failed before this version of Llama Run).
    ;(await import('./plugins/selfRepair')).startSelfRepair()
  })
  // Replies cut off when the app last closed: collect the turns the server finished for them.
  later(3500, () => chatService.collectInterrupted())
  later(4000, startRoutines)
  later(4500, startChannels)
  // Looks for a new version in the background (packaged builds only).
  later(10_000, () => updates.start())
  // Opt-in sync with the account's other devices (does nothing until it's turned on).
  later(5000, startSync)
  if (settings.get('computerUse')) later(6000, warmDriver)
  settings.on('changed', (_all, patch) => {
    if (patch.computerUse) warmDriver()
  })
  // Re-read plan usage shortly after cloud replies (and plan/quota refusals).
  cloudUsage.on('changed', () => auth.scheduleRefresh())
  // Kept server replies whose chat was deleted offline or signed out: let go once the account can be read
  // again (sign-in, or the server reachable after being offline).
  auth.on('changed', (profile) => {
    if (profile.signedIn) {
      void chatService.releaseKeptTurns()
      void chatService.confirmKeptTurns()
    }
  })
  void auth.refreshProfile({ maxAgeMs: PROFILE_FRESH_MS })
  const launchUrl = protocolUrlIn(process.argv)
  if (launchUrl) handleProtocolUrl(launchUrl)

  const hidden = process.argv.includes('--hidden')
  if (launchApp) {
    // Only the app's window; Llama Run stays in the tray.
  } else if (settings.get('isFirstRun')) openOnboarding()
  else if (!hidden && !app.isPackaged) showOverlay('launch')
  createTray()
  // After the first window: when another app holds the shortcut, Windows can take a second or more to say
  // so, and that window loads meanwhile instead of waiting.
  registerHotkey()

  return {
    secondInstance(argv) {
      const url = protocolUrlIn(argv)
      const pluginApp = pluginAppArg(argv)
      if (pluginApp) void pluginHost.openApp(pluginApp, appOptions(pluginActionArg(argv))).catch((err) => logCrash('plugin app', err))
      else if (url) handleProtocolUrl(url)
      else if (settings.get('isFirstRun')) openOnboarding()
      else showOverlay('second-instance')
    },
    openUrl: handleProtocolUrl
  }
}

/** Telegram and Discord bots the user connected. */
function startChannels(): void {
  channelHub.start({
    ask: async (chatId, text, via, options) => {
      const skill = await chatService.slashSkill(text)
      const existing = chatId && chatService.get(chatId) ? chatId : null
      return chatService.ask(existing, text, {
        via: { plugin: via, remote: true },
        remote: true,
        ...(skill ? { skill } : {}),
        // A model picked with /model before the chat existed; an existing chat keeps its own.
        ...(!existing && options?.model ? { model: options.model } : {}),
        ...(options?.attachments?.length ? { attachments: options.attachments } : {})
      })
    },
    followUps: (listener) => {
      const forward = (chatId: string, done: Promise<ChatMessage>, limits: { remote?: boolean } | undefined): void => listener(chatId, done, limits?.remote === true)
      chatService.on('followUp', forward)
      return () => chatService.off('followUp', forward)
    },
    watch: (chatId, listener) => {
      const forward = (event: ChatEvent): void => {
        if ('chatId' in event && event.chatId === chatId) listener(event)
      }
      chatService.on('event', forward)
      return () => chatService.off('event', forward)
    },
    attach: async (file) => {
      if (file.kind === 'document') return readDocument(file.name, file.mimeType, file.bytes)
      const image = nativeImage.createFromBuffer(Buffer.from(file.bytes))
      if (image.isEmpty()) return null
      const { width, height } = image.getSize()
      // Phone photos are big: the model gets at most 1600 pixels on the long side, as from the chat box.
      const scaled = Math.max(width, height) > 1600 ? image.resize(width >= height ? { width: 1600 } : { height: 1600 }) : image
      const jpeg = scaled.toJPEG(85)
      return { id: randomUUID(), kind: 'image', name: file.name, mimeType: 'image/jpeg', size: jpeg.length, dataUrl: `data:image/jpeg;base64,${jpeg.toString('base64')}` }
    },
    busy: (chatId) => chatService.isRunning(chatId),
    stop: (chatId) => chatService.cancel(chatId),
    compact: (chatId) => chatService.compact(chatId),
    usage: (chatId) => {
      const chat = chatId ? chatService.get(chatId) : null
      return [describeUsage(chat ? usageStore.forChat(chat.id) : undefined), describeDays(usageStore.days(30))].filter(Boolean).join('\n\n')
    },
    model: (chatId) => (chatId ? chatService.get(chatId)?.model : undefined) || settings.get('selectedModel'),
    setModel: (chatId, model) => chatService.setModel(chatId, model),
    models: async () => (await modelCatalog()).groups.flatMap((g) => g.models.map((m) => ({ id: m.id, name: m.name || m.id }))),
    commands: () => chatService.commands(),
    pluginCommand: (chatId, text) => chatService.pluginCommand(chatId && chatService.get(chatId) ? chatId : null, text),
    tools: () => (chatTools({ shell: true })?.tools ?? []).map((t) => ({ name: t.name, server: t.server })),
    requestNotice: (channel, name) => {
      if (!Notification.isSupported()) return
      const notice = new Notification({ title: `${name} wants to use your ${channel} bot`, body: 'Click to allow or block them in Settings > Channels.' })
      notice.on('click', () => void openSettings('/channels'))
      notice.show()
    }
  })
}
