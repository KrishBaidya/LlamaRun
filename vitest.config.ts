import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: { alias: { '@shared': resolve('src/shared'), electron: resolve('tests/fakes/electron.ts') } },
  test: { include: ['tests/**/*.test.ts', 'bench/**/*.test.ts'], environment: 'node', setupFiles: ['tests/setup.ts'] }
})
