import { describe, expect, it } from 'vitest'

const { builtinTools, htmlToText } = await import('../src/main/assistant/builtins')
const { wantsShell } = await import('../src/main/chats/service')

describe('shell and web tools', () => {
  it('are offered in every typed turn (each command approved), never in plugin-sent ones', () => {
    const names = (shell: boolean): string[] => builtinTools({ shell }).map((t) => t.name)
    expect(names(true)).toEqual(expect.arrayContaining(['run_command', 'web_fetch']))
    expect(names(false)).not.toContain('run_command')
    expect(names(false)).not.toContain('web_fetch')
  })

  it('say where skills go only for install requests or "Install with AI" chats', () => {
    expect(wantsShell({}, 'Install the skill at https://github.com/anthropics/skills')).toBe(true)
    expect(wantsShell({}, 'please install skills from anthropics/skills')).toBe(true)
    expect(wantsShell({}, 'C:/Program Files/Git/compact focus on the PDF key points')).toBe(false)
    expect(wantsShell({}, 'How do I install Python?')).toBe(false)
    expect(wantsShell({ installer: true }, 'continue')).toBe(true)
  })

  it('web_fetch turns a page into readable text', () => {
    expect(htmlToText('<style>x{}</style><h1>Install</h1><p>Run <code>pip</code> &amp; go</p><script>bad()</script>')).toBe('Install\nRun pip & go')
  })
})
