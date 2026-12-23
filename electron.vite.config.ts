import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import type { Plugin } from 'vite'

const shared = { '@shared': resolve('src/shared') }

/** KaTeX's stylesheet lists every font three times; Chromium only ever loads the first (WOFF2). */
const katexWoff2Only: Plugin = {
  name: 'katex-woff2-only',
  enforce: 'pre',
  transform: (code, id) => (/katex[^?]*\.css/.test(id) ? code.replace(/,url\([^)]+\) format\("(?:woff|truetype)"\)/g, '') : undefined)
}

/** The pages allow connections to the development server for its live reload; the app that ships has no use for that. */
const noDevServerInBuild: Plugin = {
  name: 'no-dev-server-in-build',
  apply: 'build',
  transformIndexHtml: (html) => html.replaceAll(' ws://localhost:*', '')
}

export default defineConfig({
  main: {
    // The JavaScript libraries the main process uses are bundled (they're devDependencies): only the parts used ship,
    // in one file each instead of thousands. What stays outside, as `dependencies`, loads files of its own by path:
    // node-pty and Cua Driver (native modules) and esbuild (its executable).
    plugins: [externalizeDepsPlugin()],
    resolve: { alias: shared },
    build: {
      rollupOptions: {
        // Chunks sit beside index.js, so __dirname (used to find renderer pages, preloads and the
        // computer-use worker) is the same folder whichever chunk the code ends up in.
        output: {
          chunkFileNames: '[name]-[hash].js',
          // The bundler's own helpers, which every chunk uses: in a chunk of app code, index.js would load that
          // code before Llama Run is ready to run it.
          manualChunks: (id) => (id.includes('rolldown/runtime') ? 'runtime' : undefined)
        },
        input: {
          index: resolve('src/main/index.ts'),
          // Utility process that runs Cua Driver for computer use (see src/main/computer/driver.ts).
          computerWorker: resolve('src/main/computer/worker.ts')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias: shared },
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/preload/index.ts'),
          // Narrow bridge for plugin panel windows (see src/main/plugins/ui/panels.ts).
          pluginView: resolve('src/preload/pluginView.ts')
        }
      }
    }
  },
  renderer: {
    root: 'src/renderer',
    resolve: {
      alias: { ...shared, '@': resolve('src/renderer/src') },
      // Mermaid asks for an older KaTeX: it gets the app's, instead of a second copy.
      dedupe: ['katex']
    },
    plugins: [react(), tailwindcss(), katexWoff2Only, noDevServerInBuild],
    build: {
      // electron-vite leaves output unminified unless asked.
      minify: true,
      rollupOptions: {
        output: {
          // React is in every window: one chunk, instead of folded into whichever page loads first.
          manualChunks(id) {
            if (/node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return 'react'
            return undefined
          }
        },
        input: {
          overlay: resolve('src/renderer/overlay.html'),
          'model-menu': resolve('src/renderer/model-menu.html'),
          settings: resolve('src/renderer/settings.html'),
          onboarding: resolve('src/renderer/onboarding.html'),
          chat: resolve('src/renderer/chat.html'),
          // The tray icon's flyout (see src/main/windows/trayFlyout.ts).
          tray: resolve('src/renderer/tray.html'),
          hud: resolve('src/renderer/hud.html'),
          dialog: resolve('src/renderer/dialog.html'),
          'plugin-view': resolve('src/renderer/plugin-view.html'),
          // Sandboxed page that shows HTML from chat replies (see components/HtmlPreview.tsx).
          'html-preview': resolve('src/renderer/html-preview.html'),
          'html-preview-offline': resolve('src/renderer/html-preview-offline.html'),
          // Sandboxed page that shows MCP Apps (see components/chat/McpApp.tsx).
          'mcp-app': resolve('src/renderer/mcp-app.html')
        }
      }
    }
  }
})
