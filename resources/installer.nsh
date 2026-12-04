; Uninstalling Llama Run deletes the Start menu and desktop shortcuts it wrote for plugin apps
; (src/main/plugins/apps.ts). Llama Run itself does it, run with --uninstall-app-shortcuts while its files are still
; here: it reads each .lnk in those folders the way Windows does and deletes only the ones that run this
; Llama Run.exe with a real --plugin-app argument, for every profile. Updates run the old uninstaller too, so
; those are skipped.

!macro customUnInstall
  ${ifNot} ${isUpdated}
    ; Llama Run finds the current user's Start menu and desktop itself, whoever Llama Run was installed for.
    ClearErrors
    ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --uninstall-app-shortcuts' $0
    ${if} ${Errors}
    ${orIf} $0 != 0
      DetailPrint "Couldn't remove the shortcuts of Llama Run's plugin apps (exit code $0). Delete them from the Start menu and the desktop."
    ${endif}
  ${endIf}
!macroend
