import { thinkingChoices } from '@shared/thinking'
import type { ThinkingChoice } from '@shared/types'
import { ModelPicker, findModel, useModelCatalog } from './ModelPicker'
import { ThinkingPicker } from './ThinkingPicker'

/** One pill in the chat box: the model, then how hard it thinks ("Qwen3 8B | Think: medium"). */
export function ModelPill({
  model,
  onModel,
  thinking,
  onThinking
}: {
  model: string
  onModel: (model: string) => void
  thinking: ThinkingChoice | undefined
  onThinking: (thinking: ThinkingChoice | undefined) => void
}) {
  const catalog = useModelCatalog()
  const thinks = thinkingChoices(findModel(catalog, model)).length > 0
  return (
    <div className="inline-flex h-[30px] min-w-0 items-center">
      <ModelPicker
        value={model}
        onChange={onModel}
        chevron={!thinks}
        className="h-[30px] max-w-48 gap-1.5 rounded-[10px] px-2.5 text-[13px] font-medium text-foreground hover:text-foreground"
      />
      {thinks && (
        <>
          <i aria-hidden className="h-3.5 w-px bg-border" />
          <ThinkingPicker pill model={model} value={thinking} onChange={onThinking} />
        </>
      )}
    </div>
  )
}
