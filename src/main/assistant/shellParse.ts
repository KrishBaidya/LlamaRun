import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Socket } from 'node:net'
import { parseWithoutPowerShell, type ShellCommand, type ShellParse } from './commandRules'

/**
 * Reads a command line the way PowerShell will run it, with PowerShell's own parser
 * (System.Management.Automation.Language.Parser): every command in it, nested ones
 * included ({ }, ( ), $( )), what aliases stand for, the .NET methods it calls and the
 * files it redirects into. One PowerShell stays open for this, since starting one takes
 * most of a second; it closes after a while unused.
 */

/** Reads base64 command lines from stdin and answers each with one line of JSON. No backticks or dollar-braces: it sits in a template string. */
const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = $utf8
$aliases = @{}
foreach ($a in Get-Alias) { $aliases[$a.Name] = $a.Definition }
$drives = @('env', 'variable', 'function', 'alias')
function Get-Target($loc) {
  $kind = $loc.GetType().Name
  if ($kind -eq 'StringConstantExpressionAst') { return $loc.Value }
  if ($kind -eq 'VariableExpressionAst' -and $loc.VariablePath.UserPath -eq 'null') { return $null }
  if ($kind -eq 'ExpandableStringExpressionAst') {
    $value = $loc.Value
    foreach ($e in $loc.NestedExpressions) {
      if ($e.GetType().Name -ne 'VariableExpressionAst' -or $e.VariablePath.DriveName -ne 'env') { return '' }
      $value = $value.Replace($e.Extent.Text, [string][Environment]::GetEnvironmentVariable($e.VariablePath.UserPath.Substring(4)))
    }
    return $value
  }
  return ''
}
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  try {
    $src = $utf8.GetString([Convert]::FromBase64String($line))
    $tokens = $null
    $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$tokens, [ref]$errors)
    if ($errors.Count -gt 0) {
      $first = $errors[0]
      $out = @{ error = $first.Message + ' (line ' + $first.Extent.StartLineNumber + ', column ' + $first.Extent.StartColumnNumber + ')' }
    } else {
      $commands = New-Object System.Collections.ArrayList
      $methods = New-Object System.Collections.ArrayList
      $writes = New-Object System.Collections.ArrayList
      $opaque = $false
      foreach ($n in $ast.FindAll({ $true }, $true)) {
        $kind = $n.GetType().Name
        if ($kind -eq 'CommandAst') {
          $name = $n.GetCommandName()
          $head = $n.CommandElements[0]
          $c = @{ text = $n.Extent.Text; args = $src.Substring($head.Extent.EndOffset, $n.Extent.EndOffset - $head.Extent.EndOffset).Trim() }
          if ($name) {
            $c.name = $name
            if ($aliases.ContainsKey($name)) { $c.alias = $aliases[$name] }
            if ($n.CommandElements.Count -gt 1) {
              $second = $n.CommandElements[1]
              if ($second.GetType().Name -eq 'StringConstantExpressionAst' -and $second.StringConstantType -eq 'BareWord' -and -not $second.Value.StartsWith('-')) { $c.sub = $second.Value }
            }
          } else { $opaque = $true }
          [void]$commands.Add($c)
        } elseif ($kind -eq 'InvokeMemberExpressionAst') {
          if ($n.Member.GetType().Name -ne 'StringConstantExpressionAst') { $opaque = $true }
          elseif ($n.Static) {
            if ($n.Expression.GetType().Name -ne 'TypeExpressionAst') { $opaque = $true }
            else {
              $type = $n.Expression.TypeName.GetReflectionType()
              $typeName = if ($type) { $type.FullName } else { $n.Expression.TypeName.FullName }
              [void]$methods.Add('[' + $typeName + ']::' + $n.Member.Value + '()')
            }
          } else { [void]$methods.Add('.' + $n.Member.Value + '()') }
        } elseif ($kind -eq 'FileRedirectionAst') {
          $target = Get-Target $n.Location
          if ($null -ne $target) { [void]$writes.Add($target) }
        } elseif ($kind -eq 'VariableExpressionAst') {
          if ($n.VariablePath.IsDriveQualified -and $drives -notcontains $n.VariablePath.DriveName.ToLowerInvariant()) { $opaque = $true }
        } elseif ($kind -eq 'UsingStatementAst' -or $kind -eq 'DynamicKeywordStatementAst') { $opaque = $true }
      }
      $out = @{ commands = $commands.ToArray(); methods = $methods.ToArray(); writes = $writes.ToArray(); opaque = $opaque }
    }
  } catch {
    $out = @{ fail = $_.Exception.Message }
  }
  [Console]::Out.WriteLine((ConvertTo-Json -InputObject $out -Compress -Depth 5))
  [Console]::Out.Flush()
}
`

const IDLE_MS = 10 * 60_000
const TIMEOUT_MS = 15_000

let shell: ChildProcessWithoutNullStreams | null = null
let buffer = ''
let waiting: ((line: string | null) => void)[] = []
let idle: NodeJS.Timeout | undefined
const cache = new Map<string, ShellParse>()

/** Closes the parser's PowerShell; anything waiting on it gets no answer. */
export function stopParser(): void {
  clearTimeout(idle)
  const p = shell
  shell = null
  buffer = ''
  const pending = waiting
  waiting = []
  for (const done of pending) done(null)
  p?.kill()
}

function open(): ChildProcessWithoutNullStreams {
  const encoded = Buffer.from(SCRIPT, 'utf16le').toString('base64')
  const p = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { windowsHide: true })
  const gone = (): void => {
    if (shell === p) stopParser()
  }
  p.on('exit', gone)
  p.on('error', gone)
  p.stdin.on('error', gone)
  p.stderr.resume()
  p.stdout.setEncoding('utf8')
  p.stdout.on('data', (data: string) => {
    buffer += data
    for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (line) waiting.shift()?.(line)
    }
  })
  // It never keeps Llama Run (or a test run) from exiting; a request in flight has its own timer.
  p.unref()
  for (const s of [p.stdin, p.stdout, p.stderr]) (s as unknown as Socket).unref?.()
  return p
}

function request(command: string): Promise<string | null> {
  const p = (shell ??= open())
  clearTimeout(idle)
  idle = setTimeout(stopParser, IDLE_MS)
  idle.unref()
  return new Promise((done) => {
    const timer = setTimeout(() => shell === p && stopParser(), TIMEOUT_MS)
    waiting.push((line) => {
      clearTimeout(timer)
      done(line)
    })
    p.stdin.write(`${Buffer.from(command, 'utf8').toString('base64')}\n`)
  })
}

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v == null ? [] : [v])

function fromJson(line: string): ShellParse | null {
  try {
    const raw = JSON.parse(line) as Record<string, unknown>
    if (typeof raw.error === 'string') return { ok: false, error: raw.error }
    if (!('commands' in raw)) return null
    const commands = list(raw.commands).map((v): ShellCommand => {
      const c = v as Record<string, unknown>
      return {
        name: typeof c.name === 'string' && c.name ? c.name : null,
        ...(typeof c.alias === 'string' && c.alias ? { alias: c.alias } : {}),
        text: String(c.text ?? ''),
        args: String(c.args ?? ''),
        ...(typeof c.sub === 'string' && c.sub ? { sub: c.sub } : {})
      }
    })
    return { ok: true, commands, methods: list(raw.methods).map(String), writes: list(raw.writes).map(String), opaque: raw.opaque === true }
  } catch {
    return null
  }
}

/** What a command line runs, read by PowerShell on Windows; elsewhere, or if PowerShell doesn't answer, by splitting it. */
export async function parseShell(command: string): Promise<ShellParse> {
  if (process.platform !== 'win32') return parseWithoutPowerShell(command)
  const known = cache.get(command)
  if (known) return known
  const line = await request(command)
  const parsed = line ? fromJson(line) : null
  if (!parsed) return parseWithoutPowerShell(command)
  cache.set(command, parsed)
  if (cache.size > 200) cache.delete(cache.keys().next().value!)
  return parsed
}
