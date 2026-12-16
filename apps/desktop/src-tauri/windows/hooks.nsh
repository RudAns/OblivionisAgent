; OblivionisAgent NSIS install hooks
; Update/install copies files over the existing install. The engine sidecar
; (oblivionis-bridge.exe) may still be running and locks its own exe, causing
; "Error opening file for writing". Kill it before file copy.
; v0.9.21 shipped a ConPTY host under $INSTDIR\conpty (removed in 0.9.22: it
; broke terminal echo and scrolling). Stop any copy of it that is still running
; and delete the folder. Only copies under $INSTDIR -- VS Code and Windows
; Terminal ship their own OpenConsole.exe and must not be touched.
!macro OBLIVIONIS_KILL_OWN
  nsExec::Exec 'taskkill /F /IM oblivionis-bridge.exe'
  nsExec::Exec `powershell -NoProfile -NonInteractive -Command "Get-Process OpenConsole -ErrorAction SilentlyContinue | Where-Object { $$_.Path -like '$INSTDIR\conpty\*' } | Stop-Process -Force"`
  RMDir /r "$INSTDIR\conpty"
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro OBLIVIONIS_KILL_OWN
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro OBLIVIONIS_KILL_OWN
!macroend
