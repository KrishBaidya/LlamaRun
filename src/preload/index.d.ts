import type { LlamaRunApi } from '../shared/ipc'
import type { AppearanceInfo, PluginViewAppState, PluginViewInit, UiNode } from '../shared/types'

/** Bridge available in plugin panel windows only (src/preload/pluginView.ts). */
export interface LlamaRunViewApi {
  platform: string
  locale?: string
  init(): Promise<PluginViewInit>
  send(event: string, payload?: unknown, handler?: string): Promise<unknown>
  close(): Promise<void>
  setTitle(title: string): Promise<void>
  appMenu(x: number, y: number): Promise<void>
  setAlwaysOnTop(on: boolean): Promise<void>
  notify(title: string, body: string): Promise<void>
  onApp(listener: (state: PluginViewAppState) => void): () => void
  onTree(listener: (tree: UiNode) => void): () => void
  onState(listener: (state: Record<string, unknown>) => void): () => void
  onTitle(listener: (title: string) => void): () => void
  onAppearance(listener: (info: AppearanceInfo & { dark: boolean }) => void): () => void
}

declare global {
  interface Window {
    /** App windows. Not present in plugin panels. */
    llamarun: LlamaRunApi
    /** Plugin panel windows only. */
    llamarunView?: LlamaRunViewApi
  }
}

export {}
