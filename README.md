# Nodo 1.3

Editor ligero para Windows con terminal SSH, archivos remotos SFTP, historial local, comparador y visor de logs grandes con perfiles Mitel (MX-ONE, MiCollab, MiCC).

- Tauri 2 (Rust) + CodeMirror 6 + xterm.js + TypeScript sin framework.
- SSH/SFTP en Rust puro (russh), sin OpenSSL. La contraseña se pide al conectar y no se guarda (`src-tauri/src/secrets.rs` deja el hueco para un gestor de contraseñas propio).

**Instalar**: descarga el instalador `Nodo_x.y.z_x64-setup.exe` de la [última release](https://github.com/dvdrako-spec/Drakode/releases/latest). No hace falta compilar.

Para compilar a mano, sigue [GUIA-INSTALACION.md](GUIA-INSTALACION.md).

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

## Publicar una versión

1. Sube la versión en `package.json`, `src-tauri/Cargo.toml` y `src-tauri/tauri.conf.json` (y escribe las notas en `.github/notas/vX.Y.Z.md`).
2. Crea y sube la etiqueta: `git tag v1.3.0 && git push origin v1.3.0`.
3. GitHub Actions compila en Windows y publica la release con el instalador (`.github/workflows/release.yml`).

Cada push y cada PR pasan por la CI (`.github/workflows/ci.yml`): `cargo fmt --check`, `cargo clippy -D warnings`, `cargo test` y `npm run build`.

## Pruebas

```powershell
cd src-tauri
cargo test
```

La prueba SFTP real está marcada `#[ignore]`. Para lanzarla contra un servidor de pruebas, define `NODO_TEST_HOST`, `NODO_TEST_PORT`, `NODO_TEST_USER` y `NODO_TEST_PASS`, y ejecuta `cargo test -- --ignored`.

## Licencia

MIT. Ver [LICENSE](LICENSE).
