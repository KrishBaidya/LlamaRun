# Run by Llama Run's uninstaller (resources/installer.nsh). Deletes the plugin app shortcuts Llama Run wrote
# (src/main/plugins/apps.ts): .lnk files sitting directly in the given folders whose target is this install's
# Llama Run.exe and whose arguments open a plugin app. Every profile writes to the same folders, so this finds
# them all without a list. Anything else, including links that only look similar, is left alone.
param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [string]$StartMenu = '',
  [string]$Desktop = ''
)
$ErrorActionPreference = 'Stop'

function Get-FullPath([string]$path) {
  try { return [IO.Path]::GetFullPath($path) } catch { return $null }
}

$exePath = Get-FullPath $Exe
if (-not $exePath) { exit 0 }
$shell = New-Object -ComObject WScript.Shell
$deleted = 0
foreach ($dir in @($StartMenu, $Desktop)) {
  if (-not $dir -or -not (Test-Path -LiteralPath $dir -PathType Container)) { continue }
  foreach ($file in Get-ChildItem -LiteralPath $dir -File -Force) {
    if ($file.Extension -ne '.lnk') { continue }
    if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
    try {
      $link = $shell.CreateShortcut($file.FullName)
      $target = Get-FullPath $link.TargetPath
      if (-not $target -or -not [string]::Equals($target, $exePath, [StringComparison]::OrdinalIgnoreCase)) { continue }
      if ($link.Arguments -notmatch '(^|\s)"?--plugin-app=[^\s"]') { continue }
      Remove-Item -LiteralPath $file.FullName -Force
      $deleted++
    } catch {
      # A link that can't be read or deleted stays where it is.
    }
  }
}
Write-Output "deleted $deleted"
