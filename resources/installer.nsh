; Uninstalling Llama Run deletes the Start menu and desktop shortcuts it wrote for plugin apps
; (src/main/plugins/apps.ts lists them in PluginApps\shortcuts.txt, UTF-16LE, one per line).
; Updates run the old uninstaller too, so those are skipped.

; Deletes each .lnk listed in LIST that sits directly in START or DESK. Nothing else is touched.
!macro LlamaRunDeleteListedShortcuts LIST START DESK
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  ${If} ${FileExists} "${LIST}"
    ClearErrors
    FileOpen $R0 "${LIST}" r
    ${IfNot} ${Errors}
      ${Do}
        ClearErrors
        FileReadUTF16LE $R0 $R1
        ${If} ${Errors}
          ${Break}
        ${EndIf}
        ; Drop the line break.
        ${Do}
          StrCpy $R2 $R1 1 -1
          ${If} $R2 == "$\r"
          ${OrIf} $R2 == "$\n"
            StrCpy $R1 $R1 -1
          ${Else}
            ${Break}
          ${EndIf}
        ${Loop}
        StrCpy $R2 $R1 4 -4
        ${If} $R2 == ".lnk"
          ; Its folder: everything before the last backslash.
          StrCpy $R3 0
          ${Do}
            IntOp $R3 $R3 - 1
            StrCpy $R2 $R1 1 $R3
            ${If} $R2 == "\"
            ${OrIf} $R2 == ""
              ${Break}
            ${EndIf}
          ${Loop}
          ${If} $R2 == "\"
            StrCpy $R2 $R1 $R3
            ${If} $R2 == "${START}"
            ${OrIf} $R2 == "${DESK}"
              Delete "$R1"
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${Loop}
      FileClose $R0
    ${EndIf}
  ${EndIf}
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
!macroend

!macro customUnInstall
  ${ifNot} ${isUpdated}
    SetShellVarContext current
    !insertmacro LlamaRunDeleteListedShortcuts "$APPDATA\${PRODUCT_NAME}\PluginApps\shortcuts.txt" "$SMPROGRAMS" "$DESKTOP"
  ${endIf}
!macroend
