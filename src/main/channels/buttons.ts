import { randomBytes } from 'node:crypto'
import type { ApprovalAnswer, ApprovalRequest } from '@shared/types'
import { approvalButtons, type ChannelEvents } from './types'

/** Buttons kept at once; the oldest go first. */
const KEEP = 500

type Button = {
  /** Who it was shown to. */
  peer: string
  /** Buttons shown together: one press answers for all of them. */
  group: string
} & ({ approvalId: string; answer: ApprovalAnswer | { text: string } } | { value: string })

/**
 * The buttons a bot has shown, by the short key each one carries (chat apps
 * limit what a button can hold). Keys are random, so a button left over from
 * before a restart never answers for a new one.
 */
export class Buttons {
  private readonly shown = new Map<string, Button>()

  private add(button: Button): string {
    const key = randomBytes(9).toString('base64url')
    this.shown.set(key, button)
    if (this.shown.size > KEEP) this.shown.delete(this.shown.keys().next().value!)
    return key
  }

  forApproval(peer: string, request: ApprovalRequest): { label: string; key: string; deny: boolean }[] {
    return approvalButtons(request).map(({ label, answer }) => ({ label, deny: answer === 'deny', key: this.add({ peer, group: request.id, approvalId: request.id, answer }) }))
  }

  forChoice(peer: string, options: { label: string; value: string }[]): { label: string; key: string }[] {
    const group = randomBytes(9).toString('base64url')
    return options.map(({ label, value }) => ({ label, key: this.add({ peer, group, value }) }))
  }

  /** Takes a pressed button and the others shown with it; undefined when it was already answered. */
  take(key: string | undefined): Button | undefined {
    const pressed = key ? this.shown.get(key) : undefined
    if (pressed) for (const [k, b] of this.shown) if (b.group === pressed.group) this.shown.delete(k)
    return pressed
  }
}

/** Tells the bridge what a pressed button answers. */
export function deliver(button: Button, events: ChannelEvents): void {
  if ('approvalId' in button) events.answer(button.peer, button.approvalId, button.answer)
  else events.choice?.(button.peer, button.value)
}
