/**
 * Allow rules worth a second look before saving: commands that run whatever code or command they are given, so a
 * rule for them lets the model run anything. "ForEach-Object *" covers `ls | % Delete`, "python *" covers
 * `python -c "..."`. Shown in Settings and on the command card; the rule is still saved if the user wants it.
 */

/** Commands that run code, scripts or other commands passed to them. */
const RUNS_ANYTHING = new Set([
  // PowerShell
  'foreach-object',
  '%',
  'foreach',
  'invoke-expression',
  'iex',
  'invoke-command',
  'icm',
  'start-process',
  'start',
  'saps',
  'invoke-item',
  'ii',
  'start-job',
  'sajb',
  'start-threadjob',
  'import-module',
  'ipmo',
  'add-type',
  'new-object',
  'register-scheduledtask',
  'register-scheduledjob',
  // Interpreters and launchers
  'python',
  'python3',
  'pythonw',
  'py',
  'node',
  'deno',
  'bun',
  'bunx',
  'npx',
  'pnpx',
  'uv',
  'uvx',
  'pipx',
  'dotnet',
  'pwsh',
  'powershell',
  'powershell_ise',
  'cmd',
  'bash',
  'sh',
  'wsl',
  'ruby',
  'perl',
  'php',
  'java',
  'cscript',
  'wscript',
  'mshta',
  'rundll32',
  'regsvr32',
  'schtasks'
])

/** Why saving this allow rule lets the model run anything, or null when it doesn't. */
export function ruleWarning(pattern: string): string | null {
  const p = pattern.trim()
  if (!p) return null
  if (/^\*+$/.test(p)) return 'This allows every command.'
  const first = p.match(/^(?:&\s*)?(?:"([^"]+)"|'([^']+)'|(\S+))/)
  const word = first ? (first[1] ?? first[2] ?? first[3] ?? '') : ''
  const name = (word.split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/, '')
  if (RUNS_ANYTHING.has(name)) return `${word} runs whatever code or command it is given, so this rule lets the model run anything.`
  // Methods that run code: .Invoke(), [scriptblock]::Create(), $ExecutionContext.InvokeCommand…
  if (/\.invoke\w*\(|scriptblock|invokecommand|invokescript/i.test(p)) return 'This runs code it is given, so this rule lets the model run anything.'
  return null
}
