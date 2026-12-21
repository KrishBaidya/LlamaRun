# React libraries and more of Electron in plugin panels

This design was revised after a Codex review of the first proposal. It is built in phases. Phase 1 is in this branch.

## What changed after the review
- **LlamaRun never runs npm.** The first proposal ran `npm ci` at install time. That still reads a plugin's `.npmrc`, follows lockfile registries and can pick up the user's registry credentials, and installed Windows builds have no `node` or `npm` anyway. Plugin authors (or Plugin Creator on their machine) install packages themselves. A plugin ships the packages its panels use in its own `node_modules`, and LlamaRun only bundles what is already there.
- **No program launching and no general file system in the panel SDK.** Every dependency in a panel runs with the panel's authority. A `run_programs` or path-based `fs` broker would give that authority to every npm package. Python keeps those powers, behind its existing permissions.
- **Permissions get typed scopes**, compared by value on install, update, repair and sync. A permission name alone is not enough: adding a host to `network` has to ask again (phase 2).
- **The fixes below for problems that already exist** come first.

## Phase 1 (this branch)
1. **Plugin identity.**
   - Two plugins never share browser storage or a data folder. A plugin's data folder is named after its id (`PluginData/<id>`, lowercase, anything but letters and digits as `-`), as Claude Code names plugin data folders. An id that would share a folder with an installed plugin's (`notes.pro` and `notes_pro`, `Notes` and `notes`) isn't installed. Panels keep the partition name every release has used, so their storage stays; the ids that would share one are the ones refused.
   - Python module names are de-duplicated without regard to case. A module stays with the plugin that had it first, even while that plugin's plugin.json doesn't load.
2. **npm libraries in panels.**
   - Bare imports resolve from the plugin's own `node_modules` and nowhere else. No parent folders, no `NODE_PATH`, no tsconfig `paths`, no package `browser` remaps outside the plugin.
   - Every resolved file must be a real file inside the plugin folder after symlinks and junctions are resolved.
   - CSS imported from packages is bundled. Fonts, images and WASM files referenced from that CSS are inlined.
3. **One React.**
   - `react`, `react-dom`, `react-dom/client`, `react/jsx-runtime` and `react/jsx-dev-runtime` always resolve to LlamaRun's own React, so hooks and context work across libraries.
   - Any other `react/*` or `react-dom/*` subpath is refused with a clear message.
   - The host React version is exposed as `HOST_REACT_ABI`. It is part of the compile cache key, so a LlamaRun update that changes React rebuilds every panel.
   - Some libraries ship React's development reconciler (react-three-fiber 9 does), which reads fields only React's development build has. The panel page adds those fields to the production React with their initial values. Without them react-three-fiber crashes on its first render.
   - Checked in the built app: a three.js scene through react-three-fiber and react-colorful, installed from npm, render in a panel (see `panels-react-libraries-r3f.png`). WebAssembly and blob workers run, and `fetch` to the internet is refused.
4. **The cache follows resolution.**
   - The key covers the entry, every resolved file, the plugin's `package.json` and lockfile, and the host ABI.
   - Concurrent compiles of the same panel are shared.
   - A compile that finishes after a newer one has started is discarded.
5. **The web platform, from one CSP.**
   - The panel CSP is built in one place. It is served as a header in packaged builds and injected into the shell in development.
   - It allows `'wasm-unsafe-eval'` (WebAssembly) and `worker-src 'self' blob:` (workers created from bundled code).
   - Network access is still off.
6. **Installs keep `node_modules`.**
   - A plugin's `node_modules` now travels with installs, backups and saved versions, so offline rollback keeps its libraries.
   - It is refused if it holds links, native addons (`.node`) or executables, or if it is larger than 200 MB.
7. **Gaps in the existing Python openers.**
   - `app.open_url` opens only http and https links, and only when the plugin has the `network` permission.
   - `app.open_path` checks containment on the real path, after links are resolved.
8. **Types.** `sdk/ts/tsconfig.panels.json` is a preset that maps `@llamarun/ui` and `@llamarun/plugin` to the SDK declarations. A plugin that installs `@types/react` and extends the preset gets full IDE types outside the LlamaRun repo.

## Phase 2 (next)
- Typed permission scopes:
  - `network` per origin, through a credential-free fetch broker with private-network and loopback denial and WebRTC disabled.
  - `camera` and `microphone`, checked per media type.
  - `screen`, through `setDisplayMediaRequestHandler` and LlamaRun's own picker, one source per session with a visible stop control.
  - `clipboard_read`.
  - `location`, `fullscreen` and `pointer_lock`.
  - Devices, through the USB, HID, serial and Bluetooth select events, and MIDI without SysEx.
- Grants bound to plugin identity and release. Revocation closes streams and devices.
- Brokered APIs:
  - Save dialogs that return opaque, revocable handles, not paths.
  - HTTPS `openExternal` from a user gesture, with the destination shown in LlamaRun's own UI.
  - App-scoped tray, shortcut and window controls reusing the installed-app permissions.
- A multi-file artifact manifest (chunks, workers as files, assets with MIME types), and prebuilt signed panel artifacts for marketplace releases.
- Compilation off the main thread, minified with source maps opt-in.
