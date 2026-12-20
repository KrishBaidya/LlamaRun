/** What the chat's side panel follows of a chat's plan. */
export interface PlanPanelState {
  /** Plan mode is on. */
  plan: boolean
  /** The plan the model presented and is waiting for approval (its request's id), if any. */
  pendingPlan: string | null
  /** A reply is running. */
  busy: boolean
}

export type PlanPanelMove = 'open' | 'close' | null

/**
 * What the side panel does as a chat's plan changes. Turning Plan mode on leaves it as it is;
 * it opens on the Plan tab when the model presents a plan (a first one or a revision). Approving
 * the plan leaves Plan mode while the reply goes on to carry it out, and the panel stays to show
 * the progress. Leaving Plan mode with nothing running closes the panel again, when a plan opened
 * it and the user hasn't since taken it over (`openedByPlan`).
 */
export function planPanelMove(before: PlanPanelState, now: PlanPanelState, openedByPlan: boolean): PlanPanelMove {
  if (now.pendingPlan && now.pendingPlan !== before.pendingPlan) return 'open'
  if (openedByPlan && before.plan && !now.plan && !now.busy) return 'close'
  return null
}
