# Nodo: guía de instalación y actualización (Windows)

## Instalar o actualizar a la 1.3 (sin compilar)

Desde la 1.3 el instalador se descarga ya hecho desde GitHub:

1. Cierra Nodo.
2. Entra en https://github.com/dvdrako-spec/Drakode/releases/latest y descarga `Nodo_1.3.0_x64-setup.exe`.
3. Ábrelo. Si Windows dice «Windows protegió su PC» (el instalador no está firmado), pulsa **Más información › Ejecutar de todas formas**.
4. Se instala encima de la 1.2 y conserva ajustes, conexiones, perfiles e historial (`%APPDATA%\Nodo`).

Ya no hace falta `C:\dev\nodo` para usar Nodo; solo si quieres compilar a mano (abajo).

### Qué conviene probar de la 1.3

1. **Conexiones a MX-ONE viejas**: deben conectar igual que antes (la casilla «Servidor antiguo» sale marcada en las MX-ONE ya guardadas). Si algún otro equipo viejo deja de conectar, edita la conexión y marca la casilla.
2. **Filtrar un log muy grande** (cientos de MB): la ventana debe seguir respondiendo mientras filtra.
3. **REC**: abre una terminal con el registro de sesión activado; la pestaña debe mostrar REC.
4. **Borrador de emergencia**: escribe algo sin guardar, cierra Nodo desde el Administrador de tareas y vuelve a abrirlo. Debe ofrecer recuperarlo.

---

## Compilar a mano (como en la 1.2)

### Actualizar desde la 1.1

Ya tienes Rust, Node, Build Tools y WebView2, así que no hay que instalar nada nuevo. Tarda de 10 a 15 minutos, casi todo compilando.

1. Descarga `nodo-v1.2.zip` en la carpeta Descargas.
2. Abre **PowerShell** (no hace falta como administrador) y pega esto, bloque a bloque:

```powershell
# Cierra Nodo si está abierto
Get-Process nodo -ErrorAction SilentlyContinue | Stop-Process

# Aparta la 1.1 por si quieres volver atrás
cd C:\dev
Rename-Item nodo nodo-1.1

# Descomprime la 1.2 (crea C:\dev\nodo)
Expand-Archive "$env:USERPROFILE\Downloads\nodo-v1.2.zip" -DestinationPath C:\dev

# Opcional: reutiliza lo ya compilado (solo si existe; si no, no pasa nada)
if (Test-Path C:\dev\nodo-1.1\src-tauri\target) { Move-Item C:\dev\nodo-1.1\src-tauri\target C:\dev\nodo\src-tauri\target }

# Instala las dependencias y crea el instalador
cd C:\dev\nodo
npm install
npm run tauri build

# Instala encima de la 1.1
& ".\src-tauri\target\release\bundle\nsis\Nodo_1.2.0_x64-setup.exe"
```

3. El instalador sustituye la 1.1 y conserva tus ajustes, conexiones, perfiles e historial (`%APPDATA%\Nodo`).
4. Al primer arranque, Nodo pasa las copias de seguridad de la 1.1 a `%APPDATA%\Nodo\respaldos` y borra la caché vieja que dejaba en la carpeta del programa. No toca nada más.

Si `Expand-Archive` dice que la carpeta ya existe, es que no se renombró la 1.1. Revisa el paso `Rename-Item`.

Para volver a la 1.1: si no moviste `target`, instala `C:\dev\nodo-1.1\src-tauri\target\release\bundle\nsis\Nodo_1.1.0_x64-setup.exe`. Si lo moviste, entra en `C:\dev\nodo-1.1` y ejecuta `npm run tauri build` antes.

### Qué conviene probar en Windows

No se pudo probar aquí, porque necesita Windows o equipos reales:

1. **Arranque**: en Ajustes › Acerca de Nodo › Diagnóstico sale cuánto tardó en abrirse. El objetivo es menos de 1 s. Mira el número tras abrir Nodo dos o tres veces (la primera tras instalar siempre es más lenta).
2. **Escritorio remoto**: clic derecho en una conexión RDP › Abrir. Debe abrir mstsc con el equipo y el usuario. Prueba también una con «Pasar por» una conexión SSH (RDP por el túnel del cliente).
3. **Web por túnel**: una conexión web con «Pasar por» debe abrir el navegador en `https://127.0.0.1:<puerto>`.
4. **Túneles y bastión** en una conexión real: al conectar sale un aviso con los túneles abiertos. Si uno falla, el aviso dice cuál y por qué.
5. **PowerShell local** (Ctrl+Alt+T): colores, flechas, Ctrl+C y cambiar el tamaño de la ventana.
6. **F5 con un .ps1**: tildes bien, `Read-Host` pide el dato abajo en el panel, `Write-Error` marca la línea correcta y el resultado sale en rojo con código 1.
7. **Detener un .bat** que lanza otros programas (Mayús+F5): deben cerrarse todos.
8. **Arrastrar** archivos del Explorador encima de una carpeta remota (en la vista de archivos o en el árbol de una carpeta del servidor): se suben por SFTP.
9. **Modo portable**: Ajustes › Acerca de › Crear copia portable… en un USB, y abrir `nodo.exe` desde ahí.
10. **Modo oscuro**: la selección en el editor y en la terminal debe verse clara.
11. **Generar clave** (en el diálogo de una conexión, Clave SSH › Generar…) y luego clic derecho › Instalar mi clave pública en el servidor.

### Notas de la 1.2

- La contraseña sigue sin guardarse en disco. Mientras Nodo está abierto se recuerda en memoria para reconectar con Enter cuando se cae la sesión. Se olvida al desconectar a mano o al cerrar Nodo.
- Los archivos .ps1 que tienen tildes se guardan con BOM (UTF-8 con marca), que es lo que PowerShell 5 necesita para leerlas bien. Nodo avisa la primera vez que lo hace con un archivo.
- Para modo portable a mano: crea un archivo vacío `portable.txt` al lado de `nodo.exe`. Necesita WebView2, que ya viene en Windows 10 y 11.

---

## Instalación desde cero (otro PC)

Esta guía es para compilar Nodo en tu PC del trabajo (con permisos de administrador). Tardarás unos 30 a 45 minutos la primera vez, casi todo esperando descargas.

## 1. Qué instalar (una sola vez)

Instálalo en este orden. Todo es gratuito.

1. **Visual Studio Build Tools 2022**
   - Descarga: https://visualstudio.microsoft.com/es/visual-cpp-build-tools/
   - En el instalador marca **«Desarrollo para el escritorio con C++»**. Deja marcados por defecto «MSVC v143» y «Windows 11 SDK» (o Windows 10 SDK).
   - Ocupa unos 6 GB. No hace falta Visual Studio completo.
2. **Rust**
   - Descarga `rustup-init.exe` de https://rustup.rs y ejecútalo.
   - Acepta la opción por defecto (1). Usará el toolchain `stable-x86_64-pc-windows-msvc`.
   - Cierra y vuelve a abrir la terminal. Comprueba con `rustc --version` (debe salir 1.88 o superior).
3. **Node.js LTS** (versión 20 o 22)
   - Descarga: https://nodejs.org (botón LTS, instalador .msi).
   - Comprueba con `node --version` y `npm --version`.
4. **WebView2**
   - Ya viene en Windows 11 y en Windows 10 actualizado. Si no lo tienes, el instalador de Nodo lo descarga solo.

Si tu red usa proxy corporativo, configura `npm config set proxy http://...` y la variable `HTTPS_PROXY` antes de seguir.

## 2. Preparar el proyecto

1. Descomprime `nodo-v1.2.zip`, por ejemplo en `C:\dev\nodo`. Evita rutas con OneDrive, porque la carpeta `target` es grande.
2. Abre **PowerShell** en esa carpeta y ejecuta:

```powershell
npm install
```

## 3. Probar en modo desarrollo

```powershell
npm run tauri dev
```

La primera vez compila unas 400 dependencias de Rust y tarda de 5 a 10 minutos. Las siguientes veces tarda segundos. Se abre la ventana de Nodo con recarga en caliente.

## 4. Crear el instalador

```powershell
npm run tauri build
```

Al terminar tendrás:

- Instalador NSIS (recomendado): `src-tauri\target\release\bundle\nsis\Nodo_1.2.0_x64-setup.exe`
- Instalador MSI: `src-tauri\target\release\bundle\msi\Nodo_1.2.0_x64_es-ES.msi`
- Ejecutable suelto: `src-tauri\target\release\nodo.exe`

El instalador NSIS se instala solo para tu usuario y no pide permisos de administrador. Al no estar firmado, SmartScreen mostrará «Windows protegió tu PC». Pulsa **Más información** y luego **Ejecutar de todas formas**.

El instalador añade «Abrir con Nodo» al clic derecho del Explorador.

## 5. Dónde guarda Nodo sus datos

| Qué | Dónde |
|---|---|
| Ajustes, recientes, filtros, conexiones, perfiles de logs, huellas de servidores | `%APPDATA%\Nodo\` |
| Historial local de archivos del servidor (50 versiones por archivo) | `%APPDATA%\Nodo\history\` |
| Copias de seguridad de «Reemplazar en la carpeta» (se borran a los 60 días) | `%APPDATA%\Nodo\respaldos\<fecha>\` |
| Caché: logs remotos y .gz descomprimidos (se borra sola a los 3 días) | `%LOCALAPPDATA%\es.dany.nodo\cache\` |
| Registro de operaciones lentas | `%LOCALAPPDATA%\es.dany.nodo\cache\diagnostico.log` |
| Registros de sesión de la terminal (si los activas) | `Documentos\Nodo\registros\<cliente>\<equipo>\<fecha>.log` |
| Salidas de terminal guardadas a mano | `Documentos\Nodo\` |
| Fragmentos y plantillas | `Documentos\nodo-fragmentos\` |
| Contraseñas | No se guardan en disco. |
| Modo portable | Todo lo anterior va a la carpeta `datos` junto a `nodo.exe`. |

Todas las rutas se ven y se abren en **Ajustes › Acerca de Nodo**. Para llevar tus conexiones a otro PC, usa **Exportar conexiones** en el menú ⋯ del panel de conexiones (o en Ajustes › Conexiones).

## 6. Problemas frecuentes

- **`link.exe not found` o `msvc` no encontrado**: falta Build Tools con «Desarrollo para el escritorio con C++». Reinstala marcando esa carga de trabajo.
- **`npm run tauri` no se reconoce**: no se ejecutó `npm install` en la carpeta del proyecto.
- **Antivirus lento al compilar**: excluye la carpeta `src-tauri\target` del análisis en tiempo real.
- **Un MX-ONE antiguo no conecta**: Nodo ya incluye algoritmos antiguos (diffie-hellman-group1/14-sha1, ssh-rsa, aes-cbc, hmac-sha1). Si aun así falla, mándame el mensaje de error exacto.
- **«La huella del servidor ha cambiado»**: Nodo bloquea la conexión a propósito. Si el cambio es legítimo (por ejemplo, reinstalación), acéptalo en el diálogo.

## 7. Atajos principales

| Atajo | Acción |
|---|---|
| Ctrl+P | Abrir rápido (recientes, archivos de la carpeta y conexiones) |
| Ctrl+O / Ctrl+Mayús+O | Abrir archivo / carpeta |
| Ctrl+N, Ctrl+S, Ctrl+Mayús+S | Nuevo, guardar, guardar como |
| Ctrl+Mayús+T | Reabrir la última pestaña cerrada |
| Ctrl+F / Ctrl+H | Buscar / reemplazar en el archivo |
| Ctrl+Mayús+F | Buscar y reemplazar en toda la carpeta |
| Ctrl+Mayús+E / I / K | Paneles: explorador, fragmentos, conexiones |
| Ctrl+B | Plegar o abrir el panel lateral (queda la barra de iconos) |
| Ctrl+Alt+T | Terminal PowerShell de este equipo |
| Ctrl+Mayús+D | Duplicar la sesión de terminal |
| Ctrl+F (en la terminal) | Buscar en la terminal |
| Ctrl+E | Archivos remotos (SFTP) |
| Ctrl+Tab | Pasar entre pestañas (editor, terminal, archivos) |
| Ctrl+\\ | Dividir (arrastra la línea del centro; doble clic la deja al 50 %) |
| F11 | En la terminal: pantalla completa. En el editor: modo concentración |
| F5 / Mayús+F5 | Ejecutar / detener el script (.py, .ps1, .bat, .cmd) |
| Ctrl+J | Mostrar u ocultar el panel de salida |
| Mayús+Alt+F | Formatear JSON, JSONC, NDJSON, YAML o XML |
| Ctrl+D | Comparar archivos |
| Ctrl+Mayús+V | Vista previa Markdown |
| Ctrl+Mayús+H | Historial local del archivo |
| F8 | En un log: buscar fallos (solo cuando lo pides) |
| Ctrl+F2 / F2 | En un log: marcar línea con nota / ir al siguiente marcador |
| Ctrl+, | Ajustes |
| F5, F6, F7, F2, Supr | En archivos remotos: copiar, mover, nueva carpeta, renombrar, borrar |

Pasa el ratón por cualquier icono para ver su atajo. Clic derecho en una pestaña para fijarla o darle color: las fijadas se vuelven a abrir al arrancar Nodo.
