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
- Primero los hechos de cada llamada (`hechos.rs`) y después las reglas que los consultan (`reglas.rs`). Cada regla mira antes qué pudo ver la captura.
- Resultado (qué pasó, sin opinar) y diagnóstico (qué encuentran las reglas) van por separado. El verde solo sale si se ve el ACK, hay sonido en los dos sentidos y un BYE normal; lo que falte por ver lo dice `FALTA_POR_VER`.
- Cada INVITE inicial tiene su fila (`reparto.rs`) y las cuentas cuadran: iniciales = llamadas + ilegibles.
- Un diagnóstico principal por llamada; lo que pueda venir de él va debajo (`parent`).
- Una entrega cada vez, y se para al terminarla: 1 ocho reglas y pestaña sencilla; 2 Dany la prueba con trazas reales; 3 resto de reglas, MX-ONE, exportar e informe, y captura por SSH; 4 unir tramos de un SBC. Comparar llamadas no se hace todavía. Escuchar el audio (`audio.rs`, solo G.711) y «Comprobar por SSH» (`trazas_probe.rs`) los pidió Dany al probarla, igual que la vista «Avanzado» (`tramas.rs`, `desglose.rs`, `filtro.rs`): la lista se hace la primera vez y los bytes se releen del archivo.
- «Comprobar» solo manda ping y OPTIONS, después de preguntar, y a la orden solo llegan IP y números ya comprobados.
- `tests/ui/trazas.json` no se edita a mano: lo rehace `cargo test trazas::pruebas::datos_de_la_interfaz -- --ignored`.
- Pasar con datos sintéticos no valida una regla: hay que decir qué falta por probar con trazas reales.
