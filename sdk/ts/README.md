# TypeScript types for Llama Run plugin panels

Type definitions for `@llamarun/ui` and `@llamarun/plugin`, and a `tsconfig` preset for panels. They are for editor support only: Llama Run compiles panels itself when it loads them, so there is nothing to build.

The installed app carries this folder in its resources, at `resources/sdk/ts`.

## Set up a plugin
1. Copy this folder into your plugin, for example as `types/llamarun`.
2. Add a `tsconfig.json` at the plugin's root:

   ```json
   {
     "extends": "./types/llamarun/tsconfig.panels.json",
     "include": ["ui", "types"]
   }
   ```

3. Install React's types and any libraries your panels use, in the plugin's folder:

   ```
   npm install -D @types/react@19
   npm install three @react-three/fiber
   ```

Your editor now knows React, the Llama Run modules and every library you installed.

## Using npm libraries
- Panels can import any browser library installed in the plugin's own `node_modules`. Llama Run bundles it when the panel loads and never runs npm itself.
- Ship `node_modules` with the plugin. Links, native addons (`.node`), programs and `.bin` shims are left out when it installs, and the most it can carry is 200 MB. Use `npm install --omit=dev` before packaging, so only what the panels import is shipped.
- Imports never resolve outside the plugin folder: not from a parent folder's `node_modules`, and not through a link or junction.
- Every library shares Llama Run's React: `react`, `react-dom`, `react-dom/client`, `react/jsx-runtime` and `react/jsx-dev-runtime`. The library must support that React version (React 19). Other `react/*` and `react-dom/*` subpaths, such as `react-dom/server`, are refused.
- CSS a library imports is bundled.
- Images, fonts, media, 3D files (`.glb`, `.gltf`, `.hdr`, `.splinecode`) and `.wasm` files you import are inlined as data URLs. Libraries can `fetch()` those URLs.
- Node.js modules (`fs`, `path`, `node:*`) aren't available. Do that work in the plugin's Python side and reach it with `call()`.

## What a panel can do
- WebAssembly, workers created from bundled code (`blob:` URLs), WebGL and WebGPU, canvas, audio and video, and IndexedDB.
- Panels still have no network access: nothing a panel loads can leave the computer.
