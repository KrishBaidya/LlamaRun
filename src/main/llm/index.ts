import type { ModelCatalog } from '@shared/types'
import { auth } from '../auth'
import { generateCloud } from './cloud'
import { isCloudModel, loadCloudCatalog } from './models'
import { generateOllama, isOllamaRunning, listOllamaModels } from './ollama'
import { GenerationError, type GenerateInput, type GenerateOptions } from './types'

export { GenerationError, MAX_TOOL_ROUNDS, type HistoryImage, type HistoryMessage, type ToolBridge, type ToolPause } from './types'
export { isCloudModel, loadCloudCatalog } from './models'

/**
 * Cloud groups come from the server-driven catalog. It is served from a 10-minute cache
 * unless `force` is set (the Models page Refresh button), which always hits the server.
 */
export async function modelCatalog({ force = false }: { force?: boolean } = {}): Promise<ModelCatalog> {
  const [cloud, running, ollama] = await Promise.all([
    loadCloudCatalog({ force }),
    isOllamaRunning(),
    listOllamaModels()
  ])
  return {
    groups: [...cloud.groups, { provider: 'ollama', label: 'Ollama (Local)', models: ollama }],
    ollamaRunning: running
  }
}

export async function availableModelIds(): Promise<string[]> {
  const catalog = await modelCatalog()
  return catalog.groups.flatMap((g) => g.models.map((m) => m.id))
}

/**
 * Headless generation: returns the full text and streams tokens to `onToken`.
 * Never touches any window, so both the overlay and the plugin SDK use it.
 */
export async function generate(input: GenerateInput, opts: GenerateOptions): Promise<string> {
  if (!opts.model) throw new GenerationError('No model selected. Choose one in Settings.', 'NO_MODEL')
  if (isCloudModel(opts.model)) {
    // The reply belongs to the account signed in now: every round, and any retry after a 401, stays with it.
    const session = auth.signInId
    return generateCloud(input, { ...opts, token: await auth.validToken(), session })
  }
  return generateOllama(input, opts)
}
