; «Abrir con Nodo» en el menú del clic derecho del Explorador (solo para este usuario).
; Se puede quitar o volver a poner desde Ajustes › General.

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr HKCU "Software\Classes\*\shell\Nodo" "" "Abrir con Nodo"
  WriteRegStr HKCU "Software\Classes\*\shell\Nodo" "Icon" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr HKCU "Software\Classes\*\shell\Nodo\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  WriteRegStr HKCU "Software\Classes\Directory\shell\Nodo" "" "Abrir con Nodo"
  WriteRegStr HKCU "Software\Classes\Directory\shell\Nodo" "Icon" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr HKCU "Software\Classes\Directory\shell\Nodo\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\Nodo" "" "Abrir con Nodo"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\Nodo" "Icon" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\Nodo\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%V"'
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  DeleteRegKey HKCU "Software\Classes\*\shell\Nodo"
  DeleteRegKey HKCU "Software\Classes\Directory\shell\Nodo"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\Nodo"
!macroend
