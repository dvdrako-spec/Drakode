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

  ; «Abrir con» de Windows (también en el submenú de Windows 11): .txt, .log… y .pdf.
  ; Drakode lo revisa al arrancar; si la persona lo quitó en Ajustes, no se vuelve a poner.
  ReadRegDWORD $0 HKCU "Software\Drakode" "AbrirConQuitado"
  StrCmp $0 1 drakode_assoc_fin
  WriteRegStr HKCU "Software\Classes\Drakode.Texto" "" "Archivo de texto (Drakode)"
  WriteRegStr HKCU "Software\Classes\Drakode.Texto\DefaultIcon" "" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr HKCU "Software\Classes\Drakode.Texto\shell\open" "FriendlyAppName" "Drakode"
  WriteRegStr HKCU "Software\Classes\Drakode.Texto\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  WriteRegStr HKCU "Software\Classes\Drakode.PDF" "" "Documento PDF (Drakode)"
  WriteRegStr HKCU "Software\Classes\Drakode.PDF\DefaultIcon" "" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr HKCU "Software\Classes\Drakode.PDF\shell\open" "FriendlyAppName" "Drakode"
  WriteRegStr HKCU "Software\Classes\Drakode.PDF\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe" "FriendlyAppName" "Drakode"
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".txt" ""
  WriteRegStr HKCU "Software\Classes\.txt\OpenWithProgids" "Drakode.Texto" ""
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".log" ""
  WriteRegStr HKCU "Software\Classes\.log\OpenWithProgids" "Drakode.Texto" ""
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".cfg" ""
  WriteRegStr HKCU "Software\Classes\.cfg\OpenWithProgids" "Drakode.Texto" ""
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".conf" ""
  WriteRegStr HKCU "Software\Classes\.conf\OpenWithProgids" "Drakode.Texto" ""
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".sh" ""
  WriteRegStr HKCU "Software\Classes\.sh\OpenWithProgids" "Drakode.Texto" ""
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".ini" ""
  WriteRegStr HKCU "Software\Classes\.ini\OpenWithProgids" "Drakode.Texto" ""
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".json" ""
  WriteRegStr HKCU "Software\Classes\.json\OpenWithProgids" "Drakode.Texto" ""
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".xml" ""
  WriteRegStr HKCU "Software\Classes\.xml\OpenWithProgids" "Drakode.Texto" ""
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".yaml" ""
  WriteRegStr HKCU "Software\Classes\.yaml\OpenWithProgids" "Drakode.Texto" ""
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".yml" ""
  WriteRegStr HKCU "Software\Classes\.yml\OpenWithProgids" "Drakode.Texto" ""
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".md" ""
  WriteRegStr HKCU "Software\Classes\.md\OpenWithProgids" "Drakode.Texto" ""
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".csv" ""
  WriteRegStr HKCU "Software\Classes\.csv\OpenWithProgids" "Drakode.Texto" ""
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".ps1" ""
  WriteRegStr HKCU "Software\Classes\.ps1\OpenWithProgids" "Drakode.Texto" ""
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".py" ""
  WriteRegStr HKCU "Software\Classes\.py\OpenWithProgids" "Drakode.Texto" ""
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".pdf" ""
  WriteRegStr HKCU "Software\Classes\.pdf\OpenWithProgids" "Drakode.PDF" ""
  drakode_assoc_fin:
  ; Avisa al Explorador para que el menú se actualice sin reiniciar sesión.
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  DeleteRegKey HKCU "Software\Classes\*\shell\Drakode"
  DeleteRegKey HKCU "Software\Classes\Directory\shell\Drakode"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\Drakode"
  DeleteRegKey HKCU "Software\Classes\Drakode.Texto"
  DeleteRegKey HKCU "Software\Classes\Drakode.PDF"
  DeleteRegKey HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe"
  DeleteRegValue HKCU "Software\Classes\.txt\OpenWithProgids" "Drakode.Texto"
  DeleteRegValue HKCU "Software\Classes\.log\OpenWithProgids" "Drakode.Texto"
  DeleteRegValue HKCU "Software\Classes\.cfg\OpenWithProgids" "Drakode.Texto"
  DeleteRegValue HKCU "Software\Classes\.conf\OpenWithProgids" "Drakode.Texto"
  DeleteRegValue HKCU "Software\Classes\.sh\OpenWithProgids" "Drakode.Texto"
  DeleteRegValue HKCU "Software\Classes\.ini\OpenWithProgids" "Drakode.Texto"
  DeleteRegValue HKCU "Software\Classes\.json\OpenWithProgids" "Drakode.Texto"
  DeleteRegValue HKCU "Software\Classes\.xml\OpenWithProgids" "Drakode.Texto"
  DeleteRegValue HKCU "Software\Classes\.yaml\OpenWithProgids" "Drakode.Texto"
  DeleteRegValue HKCU "Software\Classes\.yml\OpenWithProgids" "Drakode.Texto"
  DeleteRegValue HKCU "Software\Classes\.md\OpenWithProgids" "Drakode.Texto"
  DeleteRegValue HKCU "Software\Classes\.csv\OpenWithProgids" "Drakode.Texto"
  DeleteRegValue HKCU "Software\Classes\.ps1\OpenWithProgids" "Drakode.Texto"
  DeleteRegValue HKCU "Software\Classes\.py\OpenWithProgids" "Drakode.Texto"
  DeleteRegValue HKCU "Software\Classes\.pdf\OpenWithProgids" "Drakode.PDF"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend
