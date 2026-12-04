import { describe, expect, it } from 'vitest'
import type { ApprovalRequest, ChatMessage, ToolPart } from '../src/shared/types'
import { activityOf, contextOf, planOf, planSteps, planTitle } from '../src/shared/planState'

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

describe('the side panel’s Activity and Context tabs', () => {
  it('lists tool calls latest first, leaving out the to-do list updates', () => {
    const items = activityOf([reply(tool('1', 'read_file', { path: 'a.ts' }), todo('t', 'done'), tool('2', 'run_command', { command: 'npm test' }, 'Llama Run', 'running'))])
    expect(items.map((i) => [i.name, i.hint, i.status])).toEqual([
      ['run_command', 'npm test', 'running'],
      ['read_file', 'a.ts', 'done']
    ])
  })

  it('shows the chat’s folder, the files its tools touched and the MCP servers it used, not Llama Run’s own tools', () => {
    const ctx = contextOf([reply(tool('1', 'read_file', { path: 'src/a.ts' }), tool('2', 'linear_search', { query: 'bug' }, 'linear'), tool('3', 'write_file', { file_path: 'src/b.ts' }))], 'E:\\code\\app')
    expect(ctx).toEqual({ folder: 'E:\\code\\app', files: ['src/a.ts', 'src/b.ts'], servers: ['linear'] })
  })
})
