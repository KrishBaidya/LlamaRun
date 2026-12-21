import { describe, expect, it } from 'vitest'
import type { ApprovalRequest, ChatMessage, ToolPart } from '../src/shared/types'
import { commandsOf, filesOf, planOf, planSteps, planTitle, previewsOf, tasksOf } from '../src/shared/planState'

const tool = (id: string, name: string, args: Record<string, unknown>, server = 'Llama Run', status: ToolPart['status'] = 'done'): ToolPart => ({ type: 'tool', id, name, server, args, status })
const reply = (...parts: ToolPart[]): ChatMessage => ({ id: `m${Math.random()}`, role: 'assistant', content: '', status: 'done', parts, createdAt: 0 })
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

describe('the side panel’s Files, Tasks, Terminal and Previews tabs', () => {
  it('lists the files the tools touched, latest last, marking the changed ones', () => {
    const files = filesOf([reply(tool('1', 'read_file', { path: 'src/a.ts' }), tool('2', 'linear_search', { query: 'bug' }, 'linear'), tool('3', 'write_file', { file_path: 'src/b.ts' }), tool('4', 'read_file', { path: 'src/a.ts' }))])
    expect(files).toEqual([
      { path: 'src/b.ts', changed: true },
      { path: 'src/a.ts', changed: false }
    ])
  })

  it('shows the latest to-do list, the commands run and the calls that returned pictures', () => {
    const shot = { ...tool('5', 'screenshot', {}), images: [{ id: 'img', width: 10, height: 10 }] }
    const messages = [reply(todo('t1', 'pending'), tool('2', 'run_command', { command: 'npm test' }, 'Llama Run', 'running'), todo('t2', 'done'), shot)]
    expect(tasksOf(messages).map((t) => t.status)).toEqual(['done'])
    expect(commandsOf(messages)).toEqual([{ id: '2', command: 'npm test', output: '', status: 'running' }])
    expect(previewsOf(messages).map((p) => p.id)).toEqual(['5'])
  })
})
