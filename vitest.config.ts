import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: { alias: { '@shared': resolve('src/shared'), electron: resolve('tests/fakes/electron.ts') } },
  test: {
    include: ['tests/**/*.test.ts', 'bench/**/*.test.ts'],
    environment: 'node',
    setupFiles: ['tests/setup.ts'],
    // Vitest empties stylesheets: the ones imported as text (panels are compiled with Tailwind's) are kept.
    css: { include: [/\.css\?raw$/] },
    // A file's first chat reply loads the whole chat service: several seconds when every file runs at once.
    testTimeout: 20_000
  }
})
