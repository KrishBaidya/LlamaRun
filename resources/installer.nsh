; Uninstalling Llama Run deletes the Start menu and desktop shortcuts it wrote for plugin apps
; (src/main/plugins/apps.ts). uninstall-app-shortcuts.ps1 checks each .lnk in those two folders and deletes only
; the ones that run this install's Llama Run.exe with --plugin-app, so a stray or look-alike link is never touched.
; Updates run the old uninstaller too, so those are skipped.

!macro customUnInstall
  ${ifNot} ${isUpdated}
    ; Apps are per user, even when Llama Run is installed for everyone.
    SetShellVarContext current
    InitPluginsDir
    File "/oname=$PLUGINSDIR\uninstall-app-shortcuts.ps1" "${BUILD_RESOURCES_DIR}\uninstall-app-shortcuts.ps1"
    nsExec::Exec '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\uninstall-app-shortcuts.ps1" -Exe "$INSTDIR\${APP_EXECUTABLE_FILENAME}" -StartMenu "$SMPROGRAMS" -Desktop "$DESKTOP"'
    Pop $0
    ; The rest of the uninstaller expects the context it started with.
    ${if} $installMode == "all"
      SetShellVarContext all
    ${endif}
  ${endIf}
!macroend
