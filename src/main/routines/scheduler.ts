import { Notification } from 'electron'
import type { ChatMessage, Routine } from '@shared/types'
import { takeNotices } from '../assistant/builtins'
import { channelHub } from '../channels'
import { chatService } from '../chats/service'
import type { TurnLimits } from '../chats/subagent'
import { iconPath } from '../paths'
import { openChatWindow } from '../windows/chat'
import { routineStore } from './store'
import { parseWhen } from './parse'

/**
 * Runs routines when they're due, while Llama Run is open (it lives in the
 * tray). Each run is a turn in the routine's own chat, with nobody to answer:
 * approvals are denied at once, so only commands the user's rules allow run,
 * and computer use is off. A routine missed while the app was closed runs once
 * when it starts. The result shows as a notification and stays in the chat.
 * A run has no time limit: one still going when the routine is due again (a
 * command that hangs, say) is reported once, and the Routines page stops it.
 */

const TICK_MS = 60_000
const running = new Set<string>()
/** Runs the user has already been told are still going. */
const toldStillRunning = new Set<string>()
let timer: NodeJS.Timeout | null = null

/** A routine removed mid-run has nothing left to update. */
function patch(id: string, change: Partial<Routine>): void {
  try {
    routineStore.update(id, change)
  } catch {
    // Removed.
  }
}

function scheduleOf(routine: Routine): ReturnType<typeof parseWhen> | null {
  try {
    return parseWhen(routine.when)
  } catch {
    return null
  }
}

/** The first line or so of a reply, for a notification. */
const gist = (text: string): string => {
  const line = text.replace(/[#*`>_]/g, '').replace(/\s+/g, ' ').trim()
  return line.length > 180 ? `${line.slice(0, 177)}…` : line || 'Done.'
}

export async function runRoutine(routine: Routine): Promise<void> {
  if (running.has(routine.id)) return stillRunning(routine)
  running.add(routine.id)
  // Due again only from now on, whatever happens to this run.
  const schedule = scheduleOf(routine)
  const now = Date.now()
  routineStore.update(routine.id, { next: schedule && !schedule.once ? schedule.next(new Date()) : null, lastRun: now, runningSince: now })
  let chatId = routine.chatId
  try {
    // Its turns deny every question themselves (nobody is watching), and so does what they start.
    const started = chatService.ask(chatId ?? null, routine.prompt, { model: routine.model, turn: { routine: true } })
    chatId = started.chatId
    if (!routine.chatId) routineStore.update(routine.id, { chatId })
    const reply = await started.done
    const status = reply.status === 'done' ? 'done' : reply.status === 'cancelled' ? 'stopped' : 'error'
    routineStore.update(routine.id, { lastStatus: status })
    report(routine, chatId, reply)
  } catch {
    routineStore.update(routine.id, { lastStatus: 'error' })
    if (chatId) takeNotices(chatId)
  } finally {
    running.delete(routine.id)
    toldStillRunning.delete(routine.id)
    patch(routine.id, { runningSince: undefined })
  }
}

/** What a run (or an answer that came back after it) asked to say (notify_user); otherwise its reply, unless the routine is quiet. Failures always show. */
function report(routine: Routine, chatId: string, reply: ChatMessage): void {
  const asked = takeNotices(chatId)
  const body = reply.status === 'error' ? `Failed: ${reply.error ?? 'unknown error'}` : asked.length ? asked.join(' ') : routine.quiet ? '' : gist(reply.content)
  if (!body) return
  channelHub.deliver(`Routine "${gist(routine.prompt).slice(0, 60)}": ${body}`)
  const note = new Notification({ title: `Routine: ${gist(routine.prompt).slice(0, 60)}`, body: body.slice(0, 250), icon: iconPath() })
  note.on('click', () => openChatWindow(chatId))
  note.show()
}

/**
 * Work a run left in the background (a sub-agent or sub-session) finished
 * after the run ended: its answer is a new turn in the routine's chat, told
 * the same way.
 */
function followUp(chatId: string, done: Promise<ChatMessage>, limits?: TurnLimits): void {
  if (!limits?.routine) return
  const routine = routineStore.list().find((r) => r.chatId === chatId)
  if (!routine) return
  void done.then((reply) => report(routine, chatId, reply)).catch(() => takeNotices(chatId))
}

/**
 * Due again while its last run is still going: this run is skipped, and the
 * user hears once (here and in a connected messaging app) that it's still
 * going, with its chat a click away; the Routines page can stop it.
 */
function stillRunning(routine: Routine): void {
  const schedule = scheduleOf(routine)
  patch(routine.id, { next: schedule && !schedule.once ? schedule.next(new Date()) : null })
  if (toldStillRunning.has(routine.id)) return
  toldStillRunning.add(routine.id)
  const current = routineStore.get(routine.id)
  const since = current?.runningSince ? new Date(current.runningSince).toLocaleTimeString(undefined, { timeStyle: 'short' }) : 'earlier'
  const name = gist(routine.prompt).slice(0, 60)
  const body = `Still running since ${since}, so the run due now was skipped. Open it to see what it's doing; Stop on the Routines page ends it.`
  channelHub.deliver(`Routine "${name}": ${body}`)
  const note = new Notification({ title: `Routine still running: ${name}`, body, icon: iconPath() })
  const chatId = current?.chatId
  if (chatId) note.on('click', () => openChatWindow(chatId))
  note.show()
}

/** Stops a routine's run (Stop on the Routines page): its reply stops, and with it the command it was waiting on. */
export function stopRoutine(id: string): void {
  const chatId = routineStore.get(id)?.chatId
  if (running.has(id) && chatId) chatService.cancel(chatId)
}

/** Runs every routine that is due (one run at a time per routine). */
function tick(now = Date.now()): void {
  for (const r of routineStore.list()) {
    if (!r.paused && r.next !== null && r.next <= now) void runRoutine(r)
  }
}

export function startRoutines(): void {
  if (timer) return
  // A run the app closed during isn't running any more.
  for (const r of routineStore.list()) if (r.runningSince) patch(r.id, { runningSince: undefined })
  chatService.on('followUp', followUp)
  tick()
  timer = setInterval(() => tick(), TICK_MS)
  // "Run now" and new routines due at once don't wait for the next minute.
  routineStore.on('changed', (list) => {
    if (list.some((r) => !r.paused && r.next !== null && r.next <= Date.now() && !running.has(r.id))) tick()
  })
}
