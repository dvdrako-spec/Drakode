# Drakode: normas para trabajar en el repo

Editor, SSH/SFTP, escritorio remoto y web en una app de Windows (Tauri 2, Rust, TypeScript sin framework). La guía completa está en [CONTRIBUTING.md](CONTRIBUTING.md); aquí va lo que no se puede saltar.

## Normas

- Textos de la interfaz, comentarios y commits en español. Commits en imperativo y con la primera línea por debajo de 72 caracteres.
- El repo es **público**: nada de clientes, IP, teléfonos ni credenciales reales. Usa `CLIENTE EJEMPLO` y rangos de documentación.
- La interfaz habla con Rust solo por `src/api.ts`. Los tipos salen de `ts-rs`: `src/bindings/` no se edita a mano, se rehace con `cargo test`.
- Sin `unwrap()` con lo que venga de la red o del disco: se devuelve el error (`src-tauri/src/error.rs`).
- Trabajo pesado en `spawn_blocking`. Las pestañas grandes se cargan con `import()` (modelo: `src/pdfview.ts`).
- Dependencias nuevas solo si hacen falta, en Rust puro y con licencia compatible con MIT.
- Lo visible lleva una línea en `CHANGELOG.md`, bajo «Sin publicar». No se publica versión ni se toca `main` sin que Dany lo pida.

## Antes de dar algo por hecho

```
npm run build
cd src-tauri
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

La CI repite esto en Windows. En Linux hacen falta `libwebkit2gtk-4.1-dev`, `libgtk-3-dev` y `librsvg2-dev`.

## Trazas (rama `trazas-sip`)

Analizador de capturas SIP/RTP para técnicos N1/N2: dice qué falla, con qué pruebas y qué revisar. No sustituye a Wireshark.

- Todo en Rust y en local: sin Python, tshark, Npcap ni IA. Ninguna traza sale del PC.
- El motor va en `src-tauri/src/trazas/` y no depende de Tauri ni de la interfaz. Los comandos Tauri van en una capa fina aparte.
- Reglas deterministas y genéricas. Las de un fabricante (MX-ONE, AudioCodes) van en su propio módulo.
- Si faltan datos, el resultado es «no concluyente». Nunca se afirma una causa que la captura no demuestre.
- Una IP privada en el SDP solo es sospechosa si el otro extremo está en una red pública.
- Cada hallazgo lleva código, nivel (problema, aviso, info), título, explicación, qué revisar, si conviene escalar y los números de paquete.
- La captura es entrada no fiable: longitudes comprobadas, memoria limitada, sin `unwrap()` ni índices sin comprobar. Un paquete corrupto se cuenta y se salta.
- El contenido SIP se pinta como texto, nunca como HTML, y no se escribe en `diagnostico.log`.
- No se suben capturas (`.gitignore`): las pruebas las generan por código. Cada regla tiene un caso que salta y otro parecido que no.
- A la interfaz se le manda la lista de llamadas; el detalle se pide al abrir cada una.
- Una fase cada vez, y se para al terminarla: 1 motor, 2 pestaña, 3 integración SSH. La 4 (comparar llamadas y escuchar el audio) no se hace todavía.
- Pasar con datos sintéticos no valida una regla: hay que decir qué falta por probar con trazas reales.
