import type { MessagePart, SubAgent, ToolImage, ToolPart } from './types'

/** Computer use takes a screenshot at each step. */
export const isComputerStep = (part: ToolPart): boolean => part.name.startsWith('computer_')

/** The pictures a tool call shows in the chat without being opened. */
export interface InlinePictures {
  /** Its own, at a useful size. */
  images: ToolImage[]
  /** Computer use: the earlier screenshots of its run of steps, oldest first, in a strip under them. */
  earlier?: ToolImage[]
}

const pictured = (p: MessagePart): p is ToolPart & { images: ToolImage[] } => p.type === 'tool' && p.status === 'done' && !!p.images?.length

/**
 * Which of a reply's tool calls show their pictures in the chat without being opened, by tool call
 * id. Every call that returned pictures does, except computer use, which takes a screenshot at each
 * step: of a run of its steps (up to the reply's next text), the latest shows its screenshot, with
 * the run's earlier ones in a strip under it. Opened, each call shows its own.
 */
export function inlinePictures(parts: MessagePart[]): Map<string, InlinePictures> {
  const shown = new Map<string, InlinePictures>()
  let run: (ToolPart & { images: ToolImage[] })[] = []
  const endRun = (): void => {
    const last = run.at(-1)
    if (last) {
      const earlier = run.slice(0, -1).flatMap((p) => p.images)
      shown.set(last.id, earlier.length ? { images: last.images, earlier } : { images: last.images })
    }
    run = []
  }
  for (const p of parts) {
    if (p.type === 'text' && p.text.trim()) endRun()
    else if (pictured(p)) {
      if (isComputerStep(p)) run.push(p)
      else shown.set(p.id, { images: p.images })
    }
  }
  endRun()
  return shown
}

/**
 * The pictures a sub-agent's tools returned in the turn an agent_run or agent_message call
 * started: in its replies after the task or message it was given, up to the next one it got.
 * Oldest first. A message that reached it mid-turn has no turn of its own.
 */
export function agentTurnPictures(part: ToolPart, agent: SubAgent): ToolImage[] {
  const messages = agent.messages
  const message = typeof part.args?.message === 'string' ? part.args.message.trim() : ''
  const start =
    part.name === 'agent_run'
      ? messages.findIndex((m) => m.role === 'user')
      : message
        ? messages.findLastIndex((m) => m.role === 'user' && m.content.trim() === message)
        : -1
  if (start < 0) return []
  const next = messages.findIndex((m, i) => i > start && m.role === 'user')
  return messages
    .slice(start + 1, next < 0 ? undefined : next)
    .flatMap((m) => (m.parts ?? []).filter(pictured).flatMap((p) => p.images))
}
