import { describe, expect, it } from 'vitest'
import type { ApprovalRequest, ChatMessage, MessagePart, SubAgent, ToolPart } from '../src/shared/types'
import { commandLine, filesOf, planOf, planSteps, planTitle, tasksOf } from '../src/shared/planState'
import { planPanelMove, type PlanPanelState } from '../src/shared/planPanel'
import { agentTurnPictures, inlinePictures } from '../src/shared/toolPictures'

const tool = (id: string, name: string, args: Record<string, unknown>, server = 'Llama Run', status: ToolPart['status'] = 'done'): ToolPart => ({ type: 'tool', id, name, server, args, status })
const reply = (...parts: MessagePart[]): ChatMessage => ({ id: `m${Math.random()}`, role: 'assistant', content: '', status: 'done', parts, createdAt: 0 })
const user = (content: string): ChatMessage => ({ id: `u${Math.random()}`, role: 'user', content, status: 'done', createdAt: 0 })
const PLAN = '# Move chat storage to SQLite\n\n1. Add a schema\n2. Migrate the JSON chats\n3. Point ChatStore at SQLite\n'
const todo = (id: string, ...statuses: string[]): ToolPart => tool(id, 'todo_update', { items: statuses.map((status, i) => ({ text: `Step ${i + 1}`, status })) })

describe('the side panel’s Plan tab', () => {
  it('shows the plan waiting for approval, its numbered steps all still to do', () => {
    const approval: ApprovalRequest = { id: 'a', kind: 'plan', title: 'Plan', command: '', detail: PLAN, alwaysLabel: '' }
    const plan = planOf([], approval)
    expect(plan).toMatchObject({ title: 'Move chat storage to SQLite', pending: true })
    expect(plan?.steps).toEqual([
      { text: 'Add a schema', status: 'pending' },
      { text: 'Migrate the JSON chats', status: 'pending' },
      { text: 'Point ChatStore at SQLite', status: 'pending' }
    ])
  })

  it('after approval, follows the plan’s progress through the to-do list the model keeps after it', () => {
    const messages = [reply(tool('p', 'exit_plan', { plan: PLAN }), todo('t1', 'pending', 'pending'), todo('t2', 'done', 'in_progress', 'pending'))]
    const plan = planOf(messages, null)
    expect(plan?.pending).toBe(false)
    expect(plan?.steps.map((s) => s.status)).toEqual(['done', 'running', 'pending'])
  })

  it('ignores a to-do list from before the plan was presented', () => {
    const messages = [reply(todo('old', 'done', 'done'), tool('p', 'exit_plan', { plan: PLAN }))]
    expect(planOf(messages, null)?.steps.every((s) => s.status === 'pending')).toBe(true)
  })

  it('has nothing to show in a chat with no plan and no to-do list', () => {
    expect(planOf([reply(tool('r', 'read_file', { path: 'a.ts' }))], null)).toBeNull()
  })

  it('titles a plan by its first heading, else its first line, without Markdown', () => {
    expect(planTitle('Intro line\n## **Fix the login bug**\n1. a')).toBe('Fix the login bug')
    expect(planTitle('Fix the `login` bug:\n- a')).toBe('Fix the login bug')
  })

  it('takes bullets as the steps when the plan has no numbered list', () => {
    expect(planSteps('Plan\n- Read **the** code\n- Fix `it`')).toEqual(['Read the code', 'Fix it'])
  })
})

describe('when the side panel opens for a plan', () => {
  const state = (s: Partial<PlanPanelState> = {}): PlanPanelState => ({ plan: false, pendingPlan: null, busy: false, ...s })

  it('stays as it is when Plan mode starts, by /plan or the mode switch', () => {
    expect(planPanelMove(state(), state({ plan: true }), false)).toBeNull()
    expect(planPanelMove(state(), state({ plan: true, busy: true }), false)).toBeNull()
  })

  it('opens on the Plan tab when the model presents a plan, and again for a revised one', () => {
    expect(planPanelMove(state({ plan: true, busy: true }), state({ plan: true, busy: true, pendingPlan: 'a' }), false)).toBe('open')
    expect(planPanelMove(state({ plan: true, pendingPlan: 'a' }), state({ plan: true, pendingPlan: 'a', busy: true }), true)).toBeNull()
    expect(planPanelMove(state({ plan: true, busy: true }), state({ plan: true, busy: true, pendingPlan: 'b' }), true)).toBe('open')
  })

  it('stays open after approval, while the reply carries the plan out and after it ends', () => {
    expect(planPanelMove(state({ plan: true, busy: true, pendingPlan: 'a' }), state({ busy: true }), true)).toBeNull()
    expect(planPanelMove(state({ busy: true }), state(), true)).toBeNull()
  })

  it('closes when Plan mode ends with nothing running, only when a plan opened it', () => {
    expect(planPanelMove(state({ plan: true }), state(), true)).toBe('close')
    expect(planPanelMove(state({ plan: true }), state(), false)).toBeNull()
  })
})

describe('the side panel’s Files, Tasks, Terminal and Previews tabs', () => {
  it('lists the files the tools touched, latest last, marking the changed ones', () => {
    const files = filesOf([reply(tool('1', 'read_file', { path: 'src/a.ts' }), tool('2', 'linear_search', { query: 'bug' }, 'linear'), tool('3', 'write_file', { file_path: 'src/b.ts' }), tool('4', 'read_file', { path: 'src/a.ts' }))])
    expect(files).toEqual([
      { path: 'src/b.ts', changed: true },
      { path: 'src/a.ts', changed: false }
    ])
  })

  it('shows the latest to-do list', () => {
    const messages = [reply(todo('t1', 'pending'), tool('2', 'run_command', { command: 'npm test' }, 'Llama Run', 'running'), todo('t2', 'done'))]
    expect(tasksOf(messages).map((t) => t.status)).toEqual(['done'])
  })

  it('shows each command the model ran in its own step in the chat, as the shell line it ran', () => {
    expect(commandLine(tool('1', 'run_command', { command: 'npm test' }))).toEqual({ command: 'npm test', background: false })
    expect(commandLine(tool('2', 'run_command', { command: 'npm run dev', cwd: ' E:\\app ', background: true }))).toEqual({ command: 'npm run dev', cwd: 'E:\\app', background: true })
    // Another tool, or a plugin's own tool of the same name: its arguments as they are.
    expect(commandLine(tool('3', 'read_file', { path: 'a.ts' }))).toBeNull()
    expect(commandLine(tool('4', 'run_command', { command: 'x' }, 'Some plugin'))).toBeNull()
  })
})

describe('pictures in the chat, where the tools returned them', () => {
  const img = (id: string) => ({ id, width: 1600, height: 900 })
  const pic = (id: string, name: string, ...ids: string[]): ToolPart => ({ ...tool(id, name, {}), images: ids.map(img) })
  const text = (t: string): MessagePart => ({ type: 'text', text: t })

  it('shows every call’s pictures under it; of a run of computer use steps, the latest screenshot, with the earlier ones in a strip', () => {
    const parts = [pic('1', 'screenshot', 'a', 'a2'), pic('2', 'computer_click', 'b'), { type: 'thinking', text: 'Next, the field' } as MessagePart, pic('3', 'computer_type', 'c'), tool('4', 'computer_wait', {}), pic('5', 'computer_click', 'd'), text('Opened it. '), pic('6', 'computer_click', 'e')]
    const shown = inlinePictures(parts)
    expect([...shown.keys()]).toEqual(['1', '5', '6'])
    expect(shown.get('1')).toEqual({ images: [img('a'), img('a2')] })
    expect(shown.get('5')).toEqual({ images: [img('d')], earlier: [img('b'), img('c')] })
    expect(shown.get('6')).toEqual({ images: [img('e')] })
  })

  it('shows a call’s pictures once it has finished', () => {
    expect(inlinePictures([{ ...pic('1', 'screenshot', 'a'), status: 'running' }]).size).toBe(0)
    expect(inlinePictures([{ ...pic('1', 'computer_click', 'a'), status: 'running' }, pic('2', 'computer_click', 'b')]).get('2')).toEqual({ images: [img('b')] })
  })

  it('shows a sub-agent’s pictures under the call that started the turn they came from', () => {
    const agent: SubAgent = {
      id: 'ag',
      name: 'Browse',
      model: 'm',
      status: 'done',
      parentMessageId: 'p',
      createdAt: 0,
      updatedAt: 0,
      messages: [user('Find the docs'), reply(pic('1', 'browser_screenshot', 'a'), pic('2', 'computer_click', 'b')), user('Now the pricing page'), reply(pic('3', 'browser_screenshot', 'c'))]
    }
    expect(agentTurnPictures(tool('r', 'agent_run', { task: 'Find the docs' }), agent)).toEqual([img('a'), img('b')])
    expect(agentTurnPictures(tool('m', 'agent_message', { id: 'ag', message: 'Now the pricing page' }), agent)).toEqual([img('c')])
    // A message it read mid-turn has no turn of its own: its pictures are the running turn's.
    expect(agentTurnPictures(tool('m2', 'agent_message', { id: 'ag', message: 'Also check the FAQ' }), agent)).toEqual([])
  })
})
