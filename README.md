# Nodo 1.2

Editor ligero para Windows con terminal SSH, archivos remotos SFTP, historial local, comparador y visor de logs grandes con perfiles Mitel (MX-ONE, MiCollab, MiCC).

- Tauri 2 (Rust) + CodeMirror 6 + xterm.js + TypeScript sin framework.
- SSH/SFTP en Rust puro (russh), sin OpenSSL. La contraseña se pide al conectar y no se guarda (`src-tauri/src/secrets.rs` deja el hueco para un gestor de contraseñas propio).

Para compilar, instalar o actualizar, sigue [GUIA-INSTALACION.md](GUIA-INSTALACION.md).

## Estructura

- `src/`: interfaz.
  - Editor y pestañas: `workspace.ts`.
  - Explorador y paneles laterales: `sidebar.ts`, `foldersearch.ts`, `snippets.ts`, `connections.ts`.
  - Remoto: `remote.ts`, `filestab.ts`, `terminal.ts` (SSH, PowerShell local y tail -F).
  - Conexiones en árbol y su diálogo: `connections.ts`, `conndialog.ts`.
  - Logs: `logview.ts`.
  - JSON/YAML/XML: `lint.ts`.
  - Ejecutar scripts: `runner.ts`.
  - Convertir texto: `transform.ts`.
- `src-tauri/src/`: backend.
  - Archivos, codificaciones y .gz: `fsops.rs`.
  - SFTP, conexiones, bastión y keepalive: `sftp.rs`.
  - Túneles local, remoto y SOCKS: `tunnels.rs`.
  - Terminal SSH y PowerShell local, registro de sesión: `term.rs`.
  - Claves SSH y Escritorio remoto (mstsc): `tools.rs`.
  - Carpetas de datos, modo portable y limpieza de caché: `store.rs`.
  - Logs: `logs.rs`.
  - Buscar y reemplazar en carpeta: `search.rs`.
  - Ejecutar scripts: `run.rs`.
  - Historial, perfiles y ssh config.
- `src-tauri/windows/hooks.nsh`: el instalador añade «Abrir con Nodo» al clic derecho del Explorador.

## Pruebas

```powershell
cd src-tauri
cargo test
```

La prueba SFTP real está marcada `#[ignore]`. Para lanzarla contra un servidor de pruebas, define `NODO_TEST_HOST`, `NODO_TEST_PORT`, `NODO_TEST_USER` y `NODO_TEST_PASS`, y ejecuta `cargo test -- --ignored`.

## Licencia

MIT. Ver [LICENSE](LICENSE).
