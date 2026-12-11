import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { BrowserWindow, dialog } from 'electron'
import type { ApprovalAnswer, ApprovalRequest } from '@shared/types'
import { iconPath } from '../paths'

export type Approval = ApprovalAnswer

/**
 * Asks before the model runs something on the user's PC, like Claude Code's
 * permission prompt: allow this once, always allow it, or deny. The question
 * appears as a card in the chat that asked (see MessageList); a chat has at
 * most one open question, and stopping the reply denies it.
 */
/**
 * Chats held by whatever runs in them unwatched: a routine's run, a turn or
 * sub-agent working for it. A chat stays held until the last of them lets go.
 */
class Holds {
  private counts = new Map<string, number>()
  add(chatId: string): void {
    this.counts.set(chatId, (this.counts.get(chatId) ?? 0) + 1)
  }
  delete(chatId: string): void {
    const left = (this.counts.get(chatId) ?? 0) - 1
    if (left > 0) this.counts.set(chatId, left)
    else this.counts.delete(chatId)
  }
  has(chatId: string): boolean {
    return this.counts.has(chatId)
  }
}

class Approvals extends EventEmitter<{ changed: [chatId: string, request: ApprovalRequest | null] }> {
  private pending = new Map<string, { chatId: string; request: ApprovalRequest; resolve: (a: Approval) => void }>()
  private queues = new Map<string, Promise<unknown>>()
  /** What the user picked or typed for an open question, until question() reads it. */
  private replies = new Map<string, string>()
  /**
   * Chats running with nobody to answer (a routine): every question is denied at
   * once, so only what the user's rules already allow happens (Hermes fails closed too).
   */
  readonly unattended = new Holds()

  /** `signal` takes the question down (answered "deny") when whoever asked stops waiting. */
  ask(chatId: string, request: Omit<ApprovalRequest, 'id'>, signal?: AbortSignal, onId?: (id: string) => void): Promise<Approval> {
    if (this.unattended.has(chatId)) return Promise.resolve('deny')
    const run = (): Promise<Approval> =>
      new Promise((resolve) => {
        if (signal?.aborted) return resolve('deny')
        const full: ApprovalRequest = { id: randomUUID(), ...request }
        onId?.(full.id)
        this.pending.set(full.id, { chatId, request: full, resolve })
        this.emit('changed', chatId, full)
        signal?.addEventListener('abort', () => this.answer(full.id, 'deny'), { once: true })
      })
    const previous = this.queues.get(chatId) ?? Promise.resolve()
    const result = previous.then(run, run)
    this.queues.set(chatId, result.catch(() => {}))
    return result
  }

  answer(id: string, answer: Approval): void {
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)
    this.emit('changed', entry.chatId, null)
    entry.resolve(answer)
  }

  /**
   * A question from the model with choices (Hermes' clarify, OpenCode's question),
   * shown as a card in the chat's queue. Resolves with what the user picked or
   * typed, or null when they dismissed it or the reply stopped.
   */
  async question(chatId: string, question: string, options: string[], other: boolean, signal?: AbortSignal): Promise<string | null> {
    let id = ''
    const answer = await this.ask(chatId, { kind: 'question', title: question, command: '', detail: '', alwaysLabel: '', options, other }, signal, (assigned) => (id = assigned))
    const text = this.replies.get(id) ?? null
    this.replies.delete(id)
    return answer === 'deny' ? null : text
  }

  /** The plan card (exit_plan): approved, or the changes the user typed (null when they just dismissed it). */
  async plan(chatId: string, plan: string, signal?: AbortSignal): Promise<{ approved: boolean; feedback: string | null }> {
    let id = ''
    const answer = await this.ask(chatId, { kind: 'plan', title: 'Start on this plan?', command: '', detail: plan, alwaysLabel: '' }, signal, (assigned) => (id = assigned))
    const feedback = this.replies.get(id) ?? null
    this.replies.delete(id)
    return { approved: answer === 'once' && feedback === null, feedback }
  }

  /** The user's answer to a question card. */
  reply(id: string, text: string): void {
    if (!this.pending.has(id)) return
    this.replies.set(id, text)
    this.answer(id, 'once')
  }

  /** The open question for a chat, so a window that opens later can show it. */
  current(chatId: string): ApprovalRequest | null {
    for (const entry of this.pending.values()) if (entry.chatId === chatId) return entry.request
    return null
  }

  /** The reply was stopped: deny whatever it was waiting for. */
  cancelChat(chatId: string): void {
    for (const [id, entry] of this.pending) if (entry.chatId === chatId) this.answer(id, 'deny')
  }
}

export const approvals = new Approvals()

/** Outside a chat (no card to show), a native dialog asks instead. */
async function askNative(request: Omit<ApprovalRequest, 'id'>): Promise<Approval> {
  const parent = BrowserWindow.getFocusedWindow() ?? undefined
  // The same choices as the card, without the ones this request doesn't offer.
  const choices: [string, Approval][] = [
    ['Allow once', 'once'],
    ...(request.chatLabel ? [[request.chatLabel, 'chat'] as [string, Approval]] : []),
    ...(request.alwaysLabel ? [[request.alwaysLabel, 'always'] as [string, Approval]] : []),
    ['Deny', 'deny']
  ]
  const options: Electron.MessageBoxOptions = {
    type: 'question',
    title: request.title,
    message: request.title,
    detail: request.detail,
    buttons: choices.map(([label]) => label),
    defaultId: 0,
    cancelId: choices.length - 1,
    noLink: true,
    icon: iconPath()
  }
  const { response } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)
  return choices[response]?.[1] ?? 'deny'
}

export function askApproval(chatId: string | undefined, request: Omit<ApprovalRequest, 'id'>, signal?: AbortSignal): Promise<Approval> {
  return chatId ? approvals.ask(chatId, request, signal) : askNative(request)
}
