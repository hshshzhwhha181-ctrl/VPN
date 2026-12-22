; Strekoza VPN additions to the electron-builder NSIS installer.

!macro customUnInstall
  ; A real uninstall (not the silent one that precedes an update) also removes
  ; the tunnel service (the AmneziaWG one, and the WireGuard one if an old
  ; release left it behind) and its config. That needs administrator
  ; rights, so Windows shows one UAC prompt; declining it leaves the (stopped)
  ; service behind. The AmneziaWG engine itself is not removed.
  ${ifNot} ${isUpdated}
    ExecWait '"$WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "$INSTDIR\resources\windows\strekoza-setup.ps1" -Action uninstall'
  ${endIf}
!macroend
