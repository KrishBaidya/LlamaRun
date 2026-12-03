import json
import os
import subprocess
import sys

import llamarun
from llamarun import ui


class SEBCompatibilityCheck(llamarun.Plugin):
    @llamarun.tool
    def seb_readonly_compatibility_check(self) -> dict:
        """Read the Windows SEB installation and relevant running processes without changing settings. Does not determine or override the exam configuration's permissions."""
        if sys.platform != 'win32':
            raise llamarun.ToolError('This checker supports Windows only.')
        script = r'''
$ErrorActionPreference = 'Stop'
$warnings = @()
$installed = @()
$keys = @(
 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'
)
foreach ($key in $keys) {
 try {
  $installed += @(Get-ItemProperty -Path $key -ErrorAction SilentlyContinue |
   Where-Object { $_.DisplayName -like '*Safe Exam Browser*' } |
   Select-Object DisplayName, DisplayVersion, InstallLocation)
 } catch { $warnings += 'Some installation information could not be read.' }
}
$processes = @()
try {
 $matches = @(Get-Process -ErrorAction Stop | Where-Object {
  $_.ProcessName -match '(?i)SafeExamBrowser|^SEB(?:\.|$)|Llama[ _-]?Run'
 })
 foreach ($p in $matches) {
  $exe = $null
  try { $exe = $p.Path } catch { }
  $processes += [PSCustomObject]@{
   name = $p.ProcessName
   pid = $p.Id
   executable_path = $exe
  }
 }
} catch { $warnings += 'Running-process information could not be read.' }
[PSCustomObject]@{
 installations = @($installed)
 relevant_processes = @($processes)
 warnings = @($warnings)
} | ConvertTo-Json -Depth 5 -Compress
'''
        root = os.environ.get('SystemRoot', r'C:\Windows')
        powershell = os.path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        try:
            completed = subprocess.run(
                [powershell, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=25,
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
            )
        except PermissionError:
            raise llamarun.ToolError('The read-only check needs the subprocess permission in this plugin’s settings. No SEB settings have been changed.')
        except subprocess.TimeoutExpired:
            raise llamarun.ToolError('The read-only check timed out. No SEB settings have been changed.')
        except OSError:
            raise llamarun.ToolError('Windows PowerShell could not be started. No SEB settings have been changed.')
        if completed.returncode:
            raise llamarun.ToolError('Windows did not complete the read-only diagnostic. No SEB settings have been changed.')
        try:
            raw = completed.stdout
            text = raw.decode('utf-8-sig') if not raw.startswith((b'\xff\xfe', b'\xfe\xff')) else raw.decode('utf-16')
            data = json.loads(text)
        except (ValueError, UnicodeError):
            raise llamarun.ToolError('The Windows diagnostic returned unreadable output. No settings have been changed.')
        processes = data.get('relevant_processes') or []
        data['seb_process_detected'] = any(
            p.get('name', '').lower().startswith(('safeexambrowser', 'seb')) for p in processes
        )
        data['access_status'] = 'Unknown: installation and process presence do not establish permission to use chat.'
        data['limitations'] = [
            'This plugin does not allow, hide, whitelist, patch, or unblock Llama Run.',
            'A running SEB service alone does not establish that an exam is active.',
            'An executable path may be unavailable or a Llama Run process may use a different name.',
            'No exam link, exam content, credentials, SEB configuration, or unrelated process details are collected.',
        ]
        data['supported_next_step'] = (
            'Ask the exam administrator whether AI chat is permitted. If approved, they must configure '
            'SEB permitted applications and any applicable desktop settings, then test with a non-exam configuration. '
            'A chat-only request does not itself disable Llama Run tools or computer control; that requires '
            'a separate administrator-approved setup. This plugin cannot grant permission.'
        )
        return data

    def show_seb_check(self):
        try:
            result = self.seb_readonly_compatibility_check()
        except Exception as exc:
            ui.alert('SEB compatibility check', str(exc))
            return
        installations = result.get('installations') or []
        lines = ['READ-ONLY DIAGNOSTIC', '', 'Installed Safe Exam Browser:']
        if installations:
            for item in installations:
                lines.append('{} — {}'.format(item.get('DisplayName') or 'SEB', item.get('DisplayVersion') or 'Version unavailable'))
        else:
            lines.append('Not found in standard uninstall registry entries; this is not proof SEB is absent.')
        lines += ['', 'Relevant running processes:']
        processes = result.get('relevant_processes') or []
        for item in processes:
            lines.append('{} (PID {}): {}'.format(item.get('name'), item.get('pid'), item.get('executable_path') or 'Path unavailable'))
        if not processes:
            lines.append('No matching process names detected.')
        lines += ['', result['access_status'], '', result['supported_next_step'], '', 'Limitations:']
        lines.extend('- ' + item for item in result['limitations'])
        lines.extend('- ' + item for item in (result.get('warnings') or []))
        ui.alert('SEB compatibility check', '\n'.join(lines))
