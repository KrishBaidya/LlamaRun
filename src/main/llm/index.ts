import type { ModelCatalog, ModelInfo } from '@shared/types'
import { auth } from '../auth'
import { generateCloud } from './cloud'
import { isCloudModel, loadCloudCatalog } from './models'
import { generateOllama, isOllamaRunning, listOllamaModels } from './ollama'
import { GenerationError, type GenerateInput, type GenerateOptions } from './types'

export { GenerationError, type HistoryImage, type HistoryMessage, type ToolBridge } from './types'
export { isCloudModel, loadCloudCatalog } from './models'

/** Ollama as it last answered, for callers that can't wait for it. */
let lastLocal: { running: boolean; models: ModelInfo[] } = { running: false, models: [] }

async function askOllama(): Promise<typeof lastLocal> {
  const [running, models] = await Promise.all([isOllamaRunning(), listOllamaModels()])
  return (lastLocal = { running, models })
}

/**
 * Cloud groups come from the server-driven catalog. It is served from a 10-minute cache
 * unless `force` is set (the Models page Refresh button), which always hits the server.
 * Without `waitForLocal`, Ollama's part is what it last answered, and it's asked again for next time.
 */
export async function modelCatalog({ force = false, waitForLocal = true }: { force?: boolean; waitForLocal?: boolean } = {}): Promise<ModelCatalog> {
  const asked = askOllama()
  const [cloud, local] = await Promise.all([loadCloudCatalog({ force }), waitForLocal ? asked : lastLocal])
  return {
    groups: [...cloud.groups, { provider: 'ollama', label: 'Ollama (Local)', models: local.models }],
    ollamaRunning: local.running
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
