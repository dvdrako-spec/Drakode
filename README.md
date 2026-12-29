<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.png">
  <img alt="Drakode" src="docs/assets/logo-light.png" width="420">
</picture>

<p>
  <a href="https://github.com/dvdrako-spec/Drakode/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/dvdrako-spec/Drakode/ci.yml?branch=main&style=flat-square&label=CI"></a>
  <a href="https://github.com/dvdrako-spec/Drakode/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/dvdrako-spec/Drakode?style=flat-square&color=0a5fcc"></a>
  <a href="LICENSE"><img alt="Licencia MIT" src="https://img.shields.io/badge/licencia-MIT-1d1d1f?style=flat-square"></a>
  <img alt="Windows 10/11" src="https://img.shields.io/badge/Windows-10%20%7C%2011-1d1d1f?style=flat-square">
  <img alt="Tauri 2" src="https://img.shields.io/badge/Tauri-2-1d1d1f?style=flat-square">
  <img alt="Rust" src="https://img.shields.io/badge/Rust-stable-1d1d1f?style=flat-square">
</p>

<p>
  <a href="https://github.com/dvdrako-spec/Drakode/releases/latest"><b>Descargar</b></a> ·
  <a href="#funciones">Funciones</a> ·
  <a href="#compilar-desde-el-código">Compilar</a> ·
  <a href="#arquitectura">Arquitectura</a> ·
  <a href="#hoja-de-ruta">Hoja de ruta</a> ·
  <a href="CHANGELOG.md">Cambios</a> ·
  <a href="CODE_SIGNING_POLICY.md">Code signing policy</a>
</p>

</div>

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.webp">
  <img alt="Drakode: terminal SSH de una MX-ONE de CLIENTE EJEMPLO con el árbol de conexiones, la raya de color del cliente y el indicador de túnel en la pestaña" src="docs/assets/hero-light.webp">
</picture>

## Qué es

Drakode reúne en una sola ventana lo que normalmente piden tres programas: **un editor de texto, una terminal SSH y un cliente SFTP**. Está pensado para quien mantiene equipos remotos a diario (centralitas, servidores Linux, appliances) y necesita abrir un log de cientos de MB, cambiar un archivo de configuración en el servidor y lanzar un comando, sin saltar entre aplicaciones.

- **Ligero de verdad.** Tauri 2 y Rust: instalador de 4 MB, sin un Chromium propio a cuestas; usa el WebView2 que ya trae Windows.
- **SSH en Rust puro.** [russh](https://github.com/Eugeny/russh) con `ring`, sin OpenSSL. Las contraseñas no se escriben en disco y se borran de memoria (`zeroize`) al terminar.
- **Hecho para el trabajo real.** Perfiles de logs para Mitel MX-ONE, MiCollab y MiCC, conexiones en árbol por cliente, túneles y bastión.

> [!NOTE]
> Hasta la 1.3.0 la app se llamaba **Nodo**. Desde la 1.3.1 se llama **Drakode** y, la primera vez que se abre, copia los datos de Nodo (conexiones, ajustes, fragmentos y registros). Pasos en la [guía de instalación](GUIA-INSTALACION.md#pasar-de-nodo-a-drakode-131).

## Funciones

<table>
<tr>
<td width="50%" valign="top">

### Terminal y conexiones
- Terminal SSH y PowerShell local como pestañas, en panel dividido o a pantalla completa.
- Conexiones en árbol por cliente y tipo de equipo, con iconos para SSH, RDP, web y credenciales.
- Túneles local, remoto y SOCKS con puerto automático, estado real del destino y reconexión propia; salto por bastión.
- La bóveda de Bitwarden de la empresa llena el árbol «Equipo», aparte de tus conexiones y en solo lectura.
- Abrir todas las conexiones de una carpeta de golpe, cada una en su panel.
- Reconectar con <kbd>Enter</kbd>, keepalive y duplicar sesión.
- Ratón estilo PuTTY: seleccionar copia, clic derecho pega.
- Registro de sesión automático por cliente, equipo y fecha.
- Escritorio remoto en una pestaña (IronRDP, sin mstsc): se adapta al tamaño, portapapeles, Ctrl+Alt+Supr, varios monitores y miniaturas; también por el túnel SSH del cliente.
- En el escritorio remoto, archivos e imágenes por el portapapeles, sonido, copiar texto de la pantalla y escribir como teclado.
- Consultas SQL Server de solo lectura, también por el túnel del cliente.
- Archivos como administrador (`sudo`), qué llena el disco, reiniciar y volver a entrar, y cambio de contraseñas caducadas.
- Avisos de Windows cuando termina un comando o sale un texto en la terminal.
- Conexión rápida: escribe `usuario@ip:puerto` y conecta sin guardar.
- Webs de los equipos (p. ej. el SBC) en una pestaña, por el túnel del cliente, con cookies separadas por cliente y certificados recordados.
- Doble panel SFTP estilo WinSCP (también servidor ↔ servidor), permisos con casillas, agente SSH y gestor de huellas.
- Salida de la terminal coloreada (títulos, IPs, errores) y páginas `--More--` de MX-ONE pasadas solas.
- Equipos en producción: confirma antes de `reboot`, `rm`, `kill`… y la pestaña se ve en rojo.
- Copia de configuración de un clic: archivos clave y salida de comandos, con fecha y por cliente.
- Importa conexiones de Remote Desktop Manager con su árbol de carpetas (sin contraseñas).
- Contraseñas desde **Bitwarden** (también Vaultwarden): no se escriben en el disco; en la cuenta personal también guarda los cambios; funciona sin internet con la copia local y la llave de la barra dice el estado.
- Escribe la contraseña en el terminal (<kbd>Ctrl</kbd>+<kbd>Mayús</kbd>+<kbd>P</kbd>) o la copia (se borra del portapapeles a los 30 s).
- Restaura las sesiones al abrir, separa y junta pestañas entre ventanas arrastrándolas, color por cliente y papelera de conexiones.
- Graba una sesión de terminal y la reproduce, con el nº de incidencia en el nombre.

</td>
<td width="50%" valign="top">

### Editor y archivos
- CodeMirror 6 con resaltado para PowerShell, Python, PHP, JSON, YAML, XML, Markdown y más.
- Archivos remotos por SFTP: abrir, editar y guardar en el servidor; arrastrar desde el Explorador de Windows.
- Buscar y reemplazar en toda una carpeta, con vista previa y copia de seguridad.
- Comparador en vista dividida, local contra remoto o entre dos equipos.
- Historial local de cada archivo remoto (50 versiones).
- Validación en vivo y formateo de JSON, YAML y XML; ShellCheck y LSP (bash, Python, Rust) con errores en vivo y autocompletado.
- Plegar bloques, ruta de migas, comparar carpetas y visor hexadecimal.
- Fragmentos y plantillas en una carpeta portátil.
- Borrador de emergencia si la app se cierra de golpe.

</td>
</tr>
</table>

### Visor de logs grandes

Abre logs de cientos de MB sin congelar la interfaz: solo se lee del disco lo que está en pantalla y el filtrado, la búsqueda de fallos y la línea de tiempo van en un hilo aparte. También sigue un log remoto en directo (`tail -F`) sin descargarlo.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logs-dark.webp">
  <img alt="Visor de logs filtrando 1,2 millones de líneas por MAJOR|CRITICAL con la gráfica de errores por hora" src="docs/assets/logs-light.webp">
</picture>

Filtros con expresiones regulares, errores por hora, marcadores con notas, comparar dos logs, fusionar varios por hora y exportar un informe.

### Terminal SSH

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/terminal-dark.webp">
  <img alt="Clic derecho en una conexión: copiar usuario o contraseña de Bitwarden, abrir su entrada, duplicar…" src="docs/assets/terminal-light.webp">
</picture>

## Instalación

1. Descarga **`Drakode_x.y.z_x64-setup.exe`** de la [última release](https://github.com/dvdrako-spec/Drakode/releases/latest).
2. Ábrelo. Se instala encima de la versión anterior de Drakode y conserva ajustes, conexiones e historial. Si vienes de Nodo, mira la [guía](GUIA-INSTALACION.md#pasar-de-nodo-a-drakode-131).
3. Desde la 1.4, Drakode avisa al arrancar cuando hay una versión nueva y se actualiza solo (comprueba la firma antes de instalar). Se puede desactivar en Ajustes › Acerca de.

| Archivo | Para qué |
|---|---|
| `Drakode_x.y.z_x64-setup.exe` | Instalador recomendado (NSIS). Añade «Abrir con Drakode» al menú contextual. |
| `Drakode_x.y.z_x64_*.msi` | El mismo programa como paquete MSI, para despliegues gestionados. |
| `Drakode_x.y.z_x64_portable.exe` | Sin instalar. Crea un `portable.txt` a su lado y guarda todo en su carpeta. |
| `SHA256SUMS.txt` | Huellas para comprobar la descarga. |

> [!IMPORTANT]
> El instalador todavía no está firmado. Windows SmartScreen puede mostrar «Windows protegió su PC»: pulsa **Más información › Ejecutar de todas formas**. Puedes verificar el archivo con `Get-FileHash .\Drakode_x.y.z_x64-setup.exe` y compararlo con `SHA256SUMS.txt`.

### Firma de código

Drakode ha solicitado la firma gratuita para proyectos de código abierto. Cuando se apruebe: Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org). Detalles, roles y privacidad en la [Code signing policy](CODE_SIGNING_POLICY.md).

**Privacidad:** Drakode solo se conecta a los equipos que configuras y, al arrancar, a GitHub para ver si hay versión nueva (sin enviar datos tuyos; se desactiva en Ajustes › Acerca de). No tiene telemetría. Detalles en la [Code signing policy](CODE_SIGNING_POLICY.md#privacidad--privacy).

**Requisitos:** Windows 10 u 11 de 64 bits con WebView2 (ya incluido en Windows 11; el instalador lo descarga si falta).

## Compilar desde el código

Necesitas [Rust](https://rustup.rs) estable (toolchain MSVC), [Node.js](https://nodejs.org) 20 o superior y Visual Studio Build Tools 2022 con «Desarrollo para el escritorio con C++».

```powershell
git clone https://github.com/dvdrako-spec/Drakode.git
cd Drakode
npm ci
npm run tauri dev      # modo desarrollo con recarga en caliente
npm run tauri build    # instalador en src-tauri\target\release\bundle
```

Pruebas y comprobaciones, las mismas que pasa la CI en cada push:

```powershell
cd src-tauri
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

Las pruebas contra un servidor SSH real (`sftp_real` y `transfers_real`) están marcadas `#[ignore]` y la CI las lanza en Linux contra un OpenSSH de prueba. En local: `bash .github/scripts/sshd-prueba.sh` levanta el servidor e imprime las variables `DRAKODE_TEST_*`; luego `cargo test -- --ignored _real`.

Los tipos de TypeScript de `src/bindings/` salen de las estructuras de Rust con [ts-rs](https://github.com/Aleph-Alpha/ts-rs): `cargo test` los regenera y la CI falla si no están al día.

La guía paso a paso, con problemas frecuentes y la lista completa de atajos, está en [GUIA-INSTALACION.md](GUIA-INSTALACION.md).

## Arquitectura

```mermaid
flowchart LR
  subgraph UI["Interfaz · WebView2"]
    direction TB
    WS["Editor y pestañas<br/><sub>CodeMirror 6</sub>"]
    TT["Terminal<br/><sub>xterm.js</sub>"]
    LV["Visor de logs"]
    CN["Conexiones y SFTP"]
  end
  subgraph Core["Núcleo · Rust"]
    direction TB
    SSH["SSH / SFTP<br/><sub>russh · russh-sftp</sub>"]
    TUN["Túneles y bastión"]
    PTY["PTY local<br/><sub>portable-pty · ConPTY</sub>"]
    LOG["Índice de logs<br/><sub>memchr · regex</sub>"]
    FS["Archivos, historial<br/>y codificaciones"]
  end
  UI <-- "invoke / eventos IPC" --> Core
  SSH --> R[("Equipos remotos")]
  TUN --> R
```

- **Interfaz** en TypeScript sin framework (`src/`), empaquetada con Vite. Cada vista es un módulo pequeño y la comunicación con Rust pasa por un único punto, [`src/api.ts`](src/api.ts).
- **Núcleo** en Rust (`src-tauri/src/`) sobre Tokio. El trabajo de disco y red nunca bloquea la interfaz: los logs se indexan por desplazamiento de línea y solo se leen las páginas visibles.
- **Tolerante a fallos.** Cada log abierto tiene su propio `Arc<Mutex<…>>` y el trabajo pesado va a `spawn_blocking`; los bloqueos envenenados se recuperan y un pánico queda en `diagnostico.log` en lugar de cerrar la app.

<details>
<summary><b>Mapa del código</b></summary>

| Ruta | Responsabilidad |
|---|---|
| `src/workspace.ts` | Editor, pestañas, paneles divididos, borrador de emergencia |
| `src/terminal.ts` | Terminales SSH, PowerShell y `tail -F` |
| `src/connections.ts`, `src/conndialog.ts` | Árbol de conexiones y su diálogo |
| `src/remote.ts`, `src/filestab.ts` | Explorador y transferencias SFTP |
| `src/logview.ts` | Visor de logs, filtros, línea de tiempo, marcadores |
| `src/sidebar.ts`, `src/foldersearch.ts`, `src/snippets.ts` | Panel lateral, búsqueda en carpeta, fragmentos |
| `src-tauri/src/sftp.rs` | Conexiones SSH/SFTP, bastión, keepalive, algoritmos antiguos opcionales |
| `src-tauri/src/tunnels.rs` | Túneles local, remoto y SOCKS |
| `src/route.ts`, `src-tauri/src/routes.rs` | Por dónde se llega a cada equipo |
| `src/access.ts` | Usuario y contraseña dentro de la pestaña |
| `src-tauri/src/bwwrite.rs` | Guardar en la cuenta personal de Bitwarden |
| `src-tauri/src/term.rs` | PTY remoto y local, registro de sesión |
| `src-tauri/src/logs.rs` | Índice y filtrado de logs grandes y `.gz` |
| `src-tauri/src/secrets.rs` | Secretos con `zeroize`; punto de enganche para un gestor de contraseñas |
| `src-tauri/src/store.rs` | Carpetas de datos, modo portable, limpieza de caché |
| `src-tauri/windows/hooks.nsh` | «Abrir con Drakode» en el Explorador |

</details>

## Seguridad y privacidad

- Las contraseñas se piden al conectar y **no se guardan en disco**. Se borran de memoria al desconectar o al fallar la autenticación.
- Las huellas de los servidores se guardan y **un cambio bloquea la conexión** hasta que lo aceptas.
- Los algoritmos antiguos (SHA1, CBC) solo se usan en las conexiones marcadas como «Servidor antiguo».
- El registro de sesión no guarda lo que se teclea tras una petición de contraseña (`Password:`, `[sudo] password for…`): queda `[oculto]`.
- Las actualizaciones van firmadas: Drakode solo instala lo firmado con la clave del proyecto.
- Sin telemetría. La app solo se conecta a lo que le pidas y, si está activado, a GitHub para mirar si hay versión nueva.

Para informar de una vulnerabilidad, sigue [SECURITY.md](SECURITY.md).

<details>
<summary><b>Dónde guarda los datos</b></summary>

| Qué | Dónde |
|---|---|
| Ajustes, conexiones, perfiles, huellas | `%APPDATA%\Drakode\` |
| Historial de archivos remotos | `%APPDATA%\Drakode\history\` |
| Caché de logs remotos y `.gz` | `%LOCALAPPDATA%\es.dany.drakode\cache\` |
| Registros de sesión | `Documentos\Drakode\registros\<cliente>\<equipo>\<fecha>.log` |
| Copias de configuración | `Documentos\Drakode\copias\<cliente>\<equipo>\<fecha_hora>\` |
| Copia antes de actualizar | `%APPDATA%\Drakode\antes-de-actualizar\` |
| Modo portable | Carpeta `datos` junto al ejecutable |

</details>

<details>
<summary><b>Atajos principales</b></summary>

| Atajo | Acción |
|---|---|
| <kbd>Ctrl</kbd>+<kbd>P</kbd> | Abrir rápido: recientes, archivos y conexiones |
| <kbd>Ctrl</kbd>+<kbd>Mayús</kbd>+<kbd>K</kbd> | Panel de conexiones y conexión rápida |
| <kbd>Ctrl</kbd>+<kbd>Mayús</kbd>+<kbd>S</kbd> | En Archivos: sincronizar carpetas |
| <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>T</kbd> | Terminal PowerShell local |
| <kbd>Ctrl</kbd>+<kbd>E</kbd> | Archivos remotos (SFTP) |
| <kbd>Ctrl</kbd>+<kbd>\\</kbd> | Dividir la vista |
| <kbd>Ctrl</kbd>+<kbd>Mayús</kbd>+<kbd>F</kbd> | Buscar y reemplazar en la carpeta |
| <kbd>Ctrl</kbd>+<kbd>D</kbd> | Comparar archivos |
| <kbd>F5</kbd> | Ejecutar el script (.py, .ps1, .bat, .cmd) |
| <kbd>F8</kbd> | En un log: buscar fallos |
| <kbd>F11</kbd> | Terminal a pantalla completa / modo concentración |

La lista completa está en [GUIA-INSTALACION.md](GUIA-INSTALACION.md#7-atajos-principales).

</details>

## Hoja de ruta

- [ ] Firmar el instalador para que SmartScreen no avise.
- [ ] Proveedores de credenciales (Bitwarden, KeePass, Administrador de credenciales de Windows) a través de `secrets.rs`.
- [x] IDE (ShellCheck, LSP, formatear al guardar), RDP y web en pestaña (1.5).
- [x] Actualización automática desde GitHub Releases (1.4).
- [x] Tipos de TypeScript generados desde Rust con `ts-rs` (1.4).
- [x] `workspace.ts` y `logview.ts` divididos en módulos (1.4).
- [x] Prueba SFTP real en la CI (1.4).
- [x] Releases automáticas con instalador, MSI, portable y SHA-256.
- [x] CI en Windows: formato, clippy, pruebas y build de la interfaz.

Las versiones publicadas y sus cambios están en el [CHANGELOG](CHANGELOG.md).

## Contribuir

Las propuestas y los fallos se gestionan con [issues](https://github.com/dvdrako-spec/Drakode/issues/new/choose). Antes de abrir un pull request, lee [CONTRIBUTING.md](CONTRIBUTING.md).

## Licencia

[MIT](LICENSE) © 2026 Dany. Construido con [Tauri](https://tauri.app), [CodeMirror](https://codemirror.net), [xterm.js](https://xtermjs.org) y [russh](https://github.com/Eugeny/russh).
