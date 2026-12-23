import type { ModelGroup, ModelInfo } from '@shared/types'
import { modelCatalog } from '../llm'
import { isCloudModel } from '../llm/models'

const TIER_RANK: Record<string, number> = { free: 0, pro: 1 }
const rank = (m: ModelInfo | undefined): number => TIER_RANK[m?.tier ?? 'free'] ?? 0

/**
 * A small, fast cloud model for side work (compaction summaries, the review
 * after a task) when the chat runs in the cloud: one the catalog marks `fast`,
 * on a plan the chat's own model already needs (a free chat never gets a Pro
 * model it would be refused), from the chat's own provider (or the chat's model itself), and
 * with room for `minContext` tokens. Local chats keep their own model: it costs nothing.
 */
export async function sideModel(chatModel: string, minContext = 0, cloud?: { groups: ModelGroup[] } | null): Promise<string> {
  if (!isCloudModel(chatModel)) return chatModel
  // A caller asking more than once (compaction, part by part) passes the cloud catalog it read once.
  const catalog = cloud !== undefined ? cloud : await modelCatalog({ waitForLocal: false }).catch(() => null)
  const models = catalog?.groups.flatMap((g) => g.models) ?? []
  const chat = models.find((m) => m.id === chatModel)
  const fits = models.filter(
    (m) => m.cloud && m.capabilities?.includes('fast') && rank(m) <= rank(chat) && (!minContext || !m.contextWindow || m.contextWindow >= minContext)
  )
  // The chat's own provider only: its contents never go to a company the user didn't pick.
  const pick = chat?.provider ? fits.find((m) => m.provider === chat.provider) : undefined
  return pick?.id ?? chatModel
}
