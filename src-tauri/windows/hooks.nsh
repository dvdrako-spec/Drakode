; «Abrir con Drakode» en el menú del clic derecho del Explorador (solo para este usuario).
; Se puede quitar o volver a poner desde Ajustes › General.

!macro NSIS_HOOK_POSTINSTALL
  ; Hasta la 1.3.0 la app se llamaba Nodo: se quita su entrada antigua del menú.
  DeleteRegKey HKCU "Software\Classes\*\shell\Nodo"
  DeleteRegKey HKCU "Software\Classes\Directory\shell\Nodo"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\Nodo"
  WriteRegStr HKCU "Software\Classes\*\shell\Drakode" "" "Abrir con Drakode"
  WriteRegStr HKCU "Software\Classes\*\shell\Drakode" "Icon" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr HKCU "Software\Classes\*\shell\Drakode\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  WriteRegStr HKCU "Software\Classes\Directory\shell\Drakode" "" "Abrir con Drakode"
  WriteRegStr HKCU "Software\Classes\Directory\shell\Drakode" "Icon" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr HKCU "Software\Classes\Directory\shell\Drakode\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\Drakode" "" "Abrir con Drakode"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\Drakode" "Icon" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\Drakode\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%V"'
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  DeleteRegKey HKCU "Software\Classes\*\shell\Drakode"
  DeleteRegKey HKCU "Software\Classes\Directory\shell\Drakode"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\Drakode"
!macroend
