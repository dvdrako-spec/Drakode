# Contribuir a Drakode

Gracias por dedicarle tiempo. Esta guía explica cómo preparar el entorno, qué se espera de un cambio y cómo se publica una versión.

## Antes de empezar

- Para fallos y propuestas, abre un [issue](https://github.com/dvdrako-spec/Drakode/issues/new/choose) con la plantilla que corresponda.
- Para cambios grandes, comenta la idea en un issue antes de escribir código.
- Los problemas de seguridad **no** van en issues públicos: sigue [SECURITY.md](SECURITY.md).
- Nunca incluyas en capturas, logs o pruebas nombres de clientes, IP reales ni credenciales. Usa `CLIENTE EJEMPLO` y rangos de documentación (`10.20.0.0/16`, `192.0.2.0/24`).

## Entorno

| Herramienta | Versión |
|---|---|
| Windows | 10 u 11, 64 bits |
| Rust | estable, toolchain `x86_64-pc-windows-msvc` |
| Node.js | 20 o superior |
| Visual Studio Build Tools | 2022, carga «Desarrollo para el escritorio con C++» |

```powershell
npm ci
npm run tauri dev
```

## Antes de abrir un pull request

Ejecuta lo mismo que la CI:

```powershell
npm run build
cd src-tauri
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

- Un pull request, un propósito. Separa los arreglos de las refactorizaciones.
- Mensajes de commit en español, en imperativo y con la primera línea por debajo de 72 caracteres (por ejemplo: `Terminal: agrupar la salida antes de mandarla a la interfaz`).
- Si cambias algo visible, añade una captura al pull request y una línea en `CHANGELOG.md` bajo **Sin publicar**.
- En código nuevo que dependa de la red o del disco, evita `unwrap()`: devuelve el error para que la interfaz lo enseñe.
- La interfaz habla con Rust solo a través de `src/api.ts`. Si añades un comando, decláralo ahí con su tipo.
- Los tipos que viajan entre Rust y la interfaz se generan con `ts-rs`: añade `#[derive(ts_rs::TS)]` y `#[ts(export)]` a la estructura, ejecuta `cargo test` y sube lo que cambie en `src/bindings/` (no se editan a mano).
- Lo que toque SFTP o transferencias, pruébalo también contra un servidor real: `bash .github/scripts/sshd-prueba.sh` (Linux o WSL) y `cargo test -- --ignored _real`.

## Estilo

- Rust: `rustfmt` con `src-tauri/rustfmt.toml` (líneas de hasta 160 caracteres) y `clippy` sin avisos.
- TypeScript: `strict`, sin framework, módulos pequeños.
- Textos de la interfaz en español, frases cortas y sin jerga.

## Publicar una versión

1. Sube la versión en `package.json`, `src-tauri/Cargo.toml` y `src-tauri/tauri.conf.json` (y sus archivos `lock`).
2. Mueve las entradas de **Sin publicar** del `CHANGELOG.md` a la versión nueva y escribe las notas en `.github/notas/vX.Y.Z.md`.
3. Fusiona en `main` y lanza **Actions › Release › Run workflow** con la etiqueta `vX.Y.Z` (o sube la etiqueta con `git push origin vX.Y.Z`).
4. El flujo compila en Windows, comprueba que la etiqueta coincide con `tauri.conf.json` y publica la release con el instalador, el MSI, el portable y `SHA256SUMS.txt`.

## Licencia

Al contribuir aceptas que tu aportación se publique bajo la [licencia MIT](LICENSE) del proyecto.
