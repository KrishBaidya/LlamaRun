// Stand-in for the `electron` module in tests (aliased in vitest.config.ts). The app's data folder is a
// fresh temp folder per test file (tests/setup.ts). A file that needs different behaviour, such as working
// encryption or a window that records what it loads, still mocks `electron` itself.
import { vi } from 'vitest'

const noop = (): void => undefined

export const app = {
  getPath: (): string => process.env.LLAMARUN_TEST_USERDATA ?? '.',
  getAppPath: (): string => process.cwd(),
  getVersion: (): string => process.env.LLAMARUN_TEST_VERSION ?? '0',
  isPackaged: false,
  getPreferredSystemLanguages: (): string[] => ['en-US'],
  on: noop,
  whenReady: async (): Promise<void> => undefined
}

export const safeStorage = {
  isEncryptionAvailable: (): boolean => false,
  encryptString: (s: string): Buffer => Buffer.from(s),
  decryptString: (b: Buffer): string => b.toString()
}

/** safeStorage that works, for tests that check secrets are stored encrypted. */
export const encryptingSafeStorage = {
  isEncryptionAvailable: (): boolean => true,
  encryptString: (s: string): Buffer => Buffer.from(`enc:${s}`),
  decryptString: (b: Buffer): string => b.toString().slice(4)
}

export class BrowserWindow {
  static getFocusedWindow = (): null => null
  static getAllWindows = (): unknown[] => []
}

export class Notification {
  static isSupported = (): boolean => false
  on = noop
  show = noop
}

export const shell = { openExternal: vi.fn(async () => undefined), openPath: vi.fn(async () => '') }
export const dialog = {}
export const globalShortcut = { register: (): boolean => true, unregister: noop, unregisterAll: noop }
export const ipcMain = { handle: noop, on: noop, removeHandler: noop }
type FakeImage = { isEmpty(): boolean; resize(o: { width: number }): FakeImage; toPNG(): Buffer; toDataURL(): string }
const fakeImage = (width: number): FakeImage => ({ isEmpty: () => false, resize: (o) => fakeImage(o.width), toPNG: () => Buffer.from(`png${width}`), toDataURL: () => `data:image/png;base64,${Buffer.from(`png${width}`).toString('base64')}` })
export const nativeImage = {
  createFromBitmap: (_b: Buffer, o: { width: number }): FakeImage => fakeImage(o.width),
  createFromPath: (_path: string): FakeImage => fakeImage(256)
}
export const nativeTheme = { on: noop, shouldUseDarkColors: false }
export const screen = {}
export const session = {}
export const utilityProcess = {}
/** What tests put on the clipboard besides text. */
export const clipboardItems: { types: string[] }[] = []
export const clipboard = { readText: (): string => '', writeText: noop, read: async (): Promise<{ types: string[] }[]> => clipboardItems }
export const Menu = { buildFromTemplate: (): unknown => ({}), setApplicationMenu: noop }
export class Tray {}

export default { app, safeStorage, BrowserWindow, Notification, shell, dialog, globalShortcut, ipcMain, nativeImage, nativeTheme, screen, session, utilityProcess, clipboard, Menu, Tray }
