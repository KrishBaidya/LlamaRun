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

/**
 * Reads base64 command lines from stdin and answers each with one line of JSON. No backticks or dollar-braces: it
 * sits in a template string.
 *
 * It fails closed, the way Claude Code reads commands: only syntax it fully understands passes, and anything else
 * is a reason to ask that no rule can cover. Variables are never filled in (a redirect into "$env:X\y.txt" is named
 * only as it runs); a cast, -as or typed assignment to anything but a plain value runs the type's constructor, so it
 * needs a rule like a method; "% Delete" calls .Delete() (a fixed list of members that only read, like Name and
 * Length, passes); and redefining what a command name runs (function: and
 * alias: drives, Set-Alias, function definitions, $PSDefaultParameterValues) asks, since a rule for "git" would
 * then run whatever git had become.
 */
const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = $utf8
$aliases = @{}
foreach ($a in Get-Alias) { $aliases[$a.Name] = $a.Definition }
$known = @{}
foreach ($k in @('ScriptBlockAst', 'NamedBlockAst', 'StatementBlockAst', 'PipelineAst', 'PipelineChainAst', 'CommandAst', 'CommandParameterAst', 'CommandExpressionAst',
  'StringConstantExpressionAst', 'ExpandableStringExpressionAst', 'ConstantExpressionAst', 'VariableExpressionAst', 'ArrayLiteralAst', 'ArrayExpressionAst',
  'ParenExpressionAst', 'SubExpressionAst', 'ScriptBlockExpressionAst', 'HashtableAst', 'MemberExpressionAst', 'InvokeMemberExpressionAst', 'IndexExpressionAst',
  'FileRedirectionAst', 'MergingRedirectionAst', 'AssignmentStatementAst', 'BinaryExpressionAst', 'UnaryExpressionAst', 'TernaryExpressionAst', 'ConvertExpressionAst',
  'TypeConstraintAst', 'TypeExpressionAst', 'IfStatementAst', 'ForEachStatementAst', 'ForStatementAst', 'WhileStatementAst', 'DoWhileStatementAst', 'DoUntilStatementAst',
  'SwitchStatementAst', 'TryStatementAst', 'CatchClauseAst', 'BreakStatementAst', 'ContinueStatementAst', 'ReturnStatementAst', 'ExitStatementAst', 'ThrowStatementAst')) { $known[$k] = $true }
$plain = @{}
foreach ($t in @('System.Void', 'System.Boolean', 'System.Byte', 'System.SByte', 'System.Char', 'System.Int16', 'System.Int32', 'System.Int64', 'System.UInt16', 'System.UInt32',
  'System.UInt64', 'System.Single', 'System.Double', 'System.Decimal', 'System.String', 'System.DateTime', 'System.DateTimeOffset', 'System.TimeSpan', 'System.Guid',
  'System.Version', 'System.Numerics.BigInteger', 'System.Collections.Hashtable', 'System.Collections.Specialized.OrderedDictionary', 'System.Management.Automation.PSObject',
  'System.Management.Automation.PSCustomObject', 'System.Object', 'System.Array', 'System.Management.Automation.SwitchParameter', 'System.Text.RegularExpressions.Regex')) { $plain[$t] = $true }
$named = @{ FunctionDefinitionAst = 'defines a function, which changes what a command name runs'; TypeDefinitionAst = 'defines a class'; UsingStatementAst = 'has a using statement';
  UsingExpressionAst = 'uses $using:'; DynamicKeywordStatementAst = 'uses a dynamic keyword'; ConfigurationDefinitionAst = 'defines a configuration'; TrapStatementAst = 'sets a trap';
  DataStatementAst = 'has a data section'; ParamBlockAst = 'declares parameters'; AttributeAst = 'uses an attribute' }
$safeEnv = @('NODE_ENV', 'CI', 'NO_COLOR')
$memberSwitches = @('whatif', 'confirm', 'asjob', 'usenewrunspace')
$readMembers = @('Name', 'FullName', 'BaseName', 'Extension', 'Length', 'Count', 'LastWriteTime', 'CreationTime', 'LastAccessTime', 'Directory', 'DirectoryName',
  'Parent', 'Root', 'Exists', 'Mode', 'Attributes', 'Id', 'ProcessName', 'Path', 'Status', 'DisplayName', 'Version', 'Value', 'Key', 'Keys', 'Values',
  'ToString', 'ToUpper', 'ToLower', 'Trim', 'Split', 'GetType')
$sessionWriters = @('set-item', 'new-item', 'remove-item', 'rename-item', 'copy-item', 'move-item', 'clear-item', 'set-content', 'add-content', 'clear-content',
  'new-variable', 'set-variable', 'remove-variable', 'clear-variable', 'out-file', 'tee-object', 'new-psdrive')
function Add-Reason($r) { if (-not $reasons.Contains($r)) { [void]$reasons.Add($r) } }
function Get-Reflected($typeName) {
  $type = $null
  try { $type = $typeName.GetReflectionType() } catch {}
  if ($type) { while ($type.IsArray) { $type = $type.GetElementType() } }
  return $type
}
function Test-Plain($typeName) {
  if ($typeName.FullName -eq 'ordered') { return $true }
  $type = Get-Reflected $typeName
  return $null -ne $type -and $plain.ContainsKey($type.FullName)
}
function Add-Constructor($typeName) {
  $type = Get-Reflected $typeName
  $name = if ($type) { $type.FullName } else { $typeName.FullName }
  [void]$methods.Add('[' + $name + ']::new()')
}
function Add-MemberName($e) {
  if ($null -eq $e) { return }
  $k = $e.GetType().Name
  if ($k -eq 'StringConstantExpressionAst') { if ($readMembers -notcontains $e.Value) { [void]$methods.Add('.' + $e.Value + '()') } }
  elseif ($k -eq 'TypeExpressionAst') { if (-not (Test-Plain $e.TypeName)) { Add-Constructor $e.TypeName } }
  elseif ($k -ne 'ScriptBlockExpressionAst') { Add-Reason 'calls a method named only as it runs' }
}
function Read-ForEach($cmd) {
  $els = $cmd.CommandElements
  $i = 1
  while ($i -lt $els.Count) {
    $e = $els[$i]
    if ($e.GetType().Name -eq 'CommandParameterAst') {
      $p = $e.ParameterName.ToLowerInvariant()
      $value = $e.Argument
      $switch = $false
      foreach ($s in $memberSwitches) { if ($p.Length -gt 0 -and $s.StartsWith($p)) { $switch = $true } }
      if ($null -eq $value -and -not $switch -and ($i + 1) -lt $els.Count) { $i++; $value = $els[$i] }
      if ($p.Length -gt 0 -and 'membername'.StartsWith($p)) { if ($null -eq $value) { Add-Reason 'calls a method named only as it runs' } else { Add-MemberName $value } }
    } elseif ($e.GetType().Name -ne 'ScriptBlockExpressionAst') { Add-MemberName $e }
    $i++
  }
}
function Test-AssignTarget($t) {
  $k = $t.GetType().Name
  if ($k -eq 'ArrayLiteralAst') { foreach ($x in $t.Elements) { Test-AssignTarget $x }; return }
  if ($k -eq 'ConvertExpressionAst') { Test-AssignTarget $t.Child; return }
  if ($k -eq 'IndexExpressionAst') { return }
  if ($k -eq 'VariableExpressionAst') {
    $path = $t.VariablePath
    if ($path.IsDriveQualified -and $path.DriveName -eq 'env') {
      $var = $path.UserPath.Substring($path.DriveName.Length + 1)
      if ($safeEnv -notcontains $var) { Add-Reason ('sets $env:' + $var + ', which can change what later commands run') }
    }
    return
  }
  Add-Reason 'sets a property, which can run code'
}
function Get-Target($loc) {
  $kind = $loc.GetType().Name
  if ($kind -eq 'VariableExpressionAst' -and $loc.VariablePath.UserPath -eq 'null') { return $null }
  $value = $null
  if ($kind -eq 'StringConstantExpressionAst') { $value = $loc.Value }
  elseif ($kind -eq 'ExpandableStringExpressionAst' -and $loc.NestedExpressions.Count -eq 0) { $value = $loc.Value }
  if ($null -eq $value -or $value.StartsWith('~') -or $value.IndexOfAny([char[]]'*?[') -ge 0) { return '' }
  return $value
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
      $reasons = New-Object System.Collections.ArrayList
      if ($src -match 'PSDefaultParameterValues') { Add-Reason 'changes $PSDefaultParameterValues, which changes what later commands do' }
      foreach ($n in $ast.FindAll({ $true }, $true)) {
        $kind = $n.GetType().Name
        if (-not $known.ContainsKey($kind)) {
          if ($named.ContainsKey($kind)) { Add-Reason $named[$kind] } else { Add-Reason ('uses PowerShell syntax the checker does not read (' + $kind + ')') }
          continue
        }
        if ($kind -eq 'CommandAst') {
          $name = $n.GetCommandName()
          $head = $n.CommandElements[0]
          $c = @{ text = $n.Extent.Text; args = $src.Substring($head.Extent.EndOffset, $n.Extent.EndOffset - $head.Extent.EndOffset).Trim() }
          if ($name) {
            $c.name = $name
            $real = $name
            if ($aliases.ContainsKey($name)) { $c.alias = $aliases[$name]; $real = $aliases[$name] }
            if ($n.CommandElements.Count -gt 1) {
              $second = $n.CommandElements[1]
              if ($second.GetType().Name -eq 'StringConstantExpressionAst' -and $second.StringConstantType -eq 'BareWord' -and -not $second.Value.StartsWith('-')) { $c.sub = $second.Value }
            }
            $lower = $real.ToLowerInvariant()
            if (@('set-alias', 'new-alias', 'import-alias') -contains $lower) { Add-Reason 'defines an alias, which changes what a command name runs' }
            if ($lower -eq 'foreach-object') { Read-ForEach $n }
            if ($c.args -match '(^|[\s''"(,=:])(function|alias):') { Add-Reason 'uses the function: or alias: drive, which changes what a command name runs' }
            if ($sessionWriters -contains $lower -and $c.args -match '(^|[\s''"(,=:])(env|variable):') { Add-Reason 'changes environment or session variables' }
          } else { Add-Reason 'runs a command named only as it runs' }
          [void]$commands.Add($c)
        } elseif ($kind -eq 'InvokeMemberExpressionAst') {
          if ($n.Member.GetType().Name -ne 'StringConstantExpressionAst') { Add-Reason 'calls a method named only as it runs' }
          elseif ($n.Static) {
            if ($n.Expression.GetType().Name -ne 'TypeExpressionAst') { Add-Reason 'calls a method on a type named only as it runs' }
            else {
              $type = $n.Expression.TypeName.GetReflectionType()
              $typeName = if ($type) { $type.FullName } else { $n.Expression.TypeName.FullName }
              [void]$methods.Add('[' + $typeName + ']::' + $n.Member.Value + '()')
            }
          } else {
            [void]$methods.Add('.' + $n.Member.Value + '()')
            if ($n.Member.Value -eq 'ForEach' -and $n.Arguments.Count -gt 0) { Add-MemberName $n.Arguments[0] }
          }
        } elseif ($kind -eq 'FileRedirectionAst') {
          $target = Get-Target $n.Location
          if ($null -ne $target) { [void]$writes.Add($target) }
        } elseif ($kind -eq 'VariableExpressionAst') {
          if ($n.VariablePath.IsDriveQualified) {
            $drive = $n.VariablePath.DriveName.ToLowerInvariant()
            if ($drive -eq 'function' -or $drive -eq 'alias') { Add-Reason 'uses the function: or alias: drive, which changes what a command name runs' }
            elseif ($drive -ne 'env' -and $drive -ne 'variable') { Add-Reason ('reads or writes the ' + $drive + ': drive through a variable') }
          }
        } elseif ($kind -eq 'AssignmentStatementAst') {
          Test-AssignTarget $n.Left
        } elseif ($kind -eq 'ConvertExpressionAst') {
          if (-not (Test-Plain $n.Type.TypeName)) { Add-Constructor $n.Type.TypeName }
        } elseif ($kind -eq 'TypeConstraintAst') {
          $parent = $n.Parent.GetType().Name
          if ($parent -ne 'ConvertExpressionAst' -and $parent -ne 'CatchClauseAst') { Add-Reason 'uses a type constraint the checker does not read' }
        } elseif ($kind -eq 'BinaryExpressionAst' -and $n.Operator -eq 'As') {
          if ($n.Right.GetType().Name -eq 'TypeExpressionAst') { if (-not (Test-Plain $n.Right.TypeName)) { Add-Constructor $n.Right.TypeName } }
          else { Add-Reason 'converts to a type named only as it runs' }
        }
      }
      $out = @{ commands = $commands.ToArray(); methods = $methods.ToArray(); writes = $writes.ToArray(); reasons = $reasons.ToArray() }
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
    const reasons = list(raw.reasons).map(String)
    return { ok: true, commands, methods: list(raw.methods).map(String), writes: list(raw.writes).map(String), opaque: reasons.length > 0, reasons }
  } catch {
    return null
  }
}

/**
 * What a command line runs, read by PowerShell on Windows; elsewhere by splitting it. On Windows, if PowerShell
 * doesn't answer, the line always asks: the splitter can't read PowerShell's quoting (curly quotes are quotes there).
 */
export async function parseShell(command: string): Promise<ShellParse> {
  if (process.platform !== 'win32') return parseWithoutPowerShell(command)
  const known = cache.get(command)
  if (known) return known
  let line: string | null = null
  try {
    line = await request(command)
  } catch {
    line = null
  }
  const parsed = line ? fromJson(line) : null
  if (!parsed) {
    const split = parseWithoutPowerShell(command)
    return split.ok ? { ...split, opaque: true, reasons: ["PowerShell's parser didn't answer, so the command couldn't be checked"] } : split
  }
  cache.set(command, parsed)
  if (cache.size > 200) cache.delete(cache.keys().next().value!)
  return parsed
}
