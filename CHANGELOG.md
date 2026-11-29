# Cambios

Todos los cambios relevantes de Drakode (hasta la 1.3.0, **Nodo**) se anotan aquí.
El formato sigue [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/) y las versiones, [Versionado Semántico](https://semver.org/lang/es/).

## [1.3.1] - 2026-11-29

### Cambiado
- La app pasa a llamarse **Drakode** en todas partes: ventana, instalador (`Drakode_1.3.1_x64-setup.exe`), ejecutable (`drakode.exe`), identificador (`es.dany.drakode`), menú «Abrir con Drakode» y variables de prueba `DRAKODE_TEST_*`.
- Carpetas nuevas: `%APPDATA%\Drakode`, `%LOCALAPPDATA%\es.dany.drakode\cache`, `Documentos\Drakode` y `Documentos\drakode-fragmentos`.

### Añadido
- Al primer arranque se copian los datos de Nodo (`%APPDATA%\Nodo`, `Documentos\Nodo`, `Documentos\nodo-fragmentos`) a las carpetas nuevas, sin borrar las antiguas ni pisar datos que ya tenga Drakode. Un aviso lo confirma.
- Se quita la entrada antigua «Abrir con Nodo» del menú del Explorador.
- «Deshacer reemplazo» sigue funcionando con las copias de seguridad hechas con Nodo.

### Documentación
- README nuevo con capturas en tema claro y oscuro, arquitectura y hoja de ruta.
- `CONTRIBUTING.md`, `SECURITY.md`, plantillas de issues y de pull request, `.editorconfig`.

## [1.3.0] - 2026-11-29

Primera versión publicada en GitHub Releases con instalador, MSI, portable y `SHA256SUMS.txt`.

### Añadido
- Borrador de emergencia: al reabrir tras un cierre inesperado se ofrece recuperar las pestañas sin guardar.
- Casilla «Servidor antiguo» para permitir algoritmos SSH SHA1/CBC solo donde hacen falta.
- Indicador REC en las pestañas de terminal que se están grabando.
- Aviso de tiempo agotado (30 s) en los comandos que lanza la app por SSH.
- CI en Windows (`fmt`, `clippy -D warnings`, `cargo test`, build de la interfaz), releases automáticas y Dependabot.

### Cambiado
- El visor de logs hace todo el trabajo de disco en segundo plano: abrir, filtrar, buscar fallos, línea de tiempo, comparar y fusionar ya no congelan la interfaz.
- La salida de la terminal se agrupa en bloques de 30 ms o 16 KB; el eco al escribir sigue siendo inmediato.

### Seguridad
- Las contraseñas se borran de memoria (`zeroize`) al desconectar, al fallar la autenticación y tras cada intento.
- Las conexiones nuevas usan solo algoritmos SSH modernos salvo que se marque «Servidor antiguo».
- Un pánico interno ya no cierra la app: queda registrado en `diagnostico.log`.

## [1.2.0] - 2026-11-26

### Añadido
- Conexiones en árbol por cliente y tipo de equipo, con iconos por protocolo (SSH, RDP, web, credenciales).
- Túneles local, remoto y SOCKS por conexión, y salto por bastión.
- Terminal PowerShell local como pestaña; duplicar sesión; buscar en la terminal; reconectar con Enter; keepalive.
- Ratón estilo PuTTY en la terminal y selección bien visible en tema oscuro.
- Abrir todas las conexiones de una carpeta, cada una en su panel.
- Escritorio remoto (mstsc), también a través del túnel SSH del cliente.
- Generar claves SSH y copiar la pública para `authorized_keys`.
- Registro de sesión automático por cliente, equipo y fecha; guardar la salida de la terminal.
- Arrastrar archivos del Explorador de Windows a una carpeta remota.
- Seguir un log remoto en directo (`tail -F`) y comparar archivos locales con remotos.
- Usuario por defecto según el tipo de equipo, importar y exportar conexiones, modo portable.
- Panel lateral plegable con barra de actividad.

## [1.1.0] - 2026-11-25

### Añadido
- Pantalla dividida, buscar y reemplazar en carpeta, ejecutar scripts (F5).
- Validación y formateo de JSON, YAML y XML.
- Fragmentos y plantillas, historial de pestañas cerradas, modo concentración, abrir `.gz`.
- Visor de logs: buscar fallos, línea de tiempo, comparar, marcadores con notas, fusionar por hora, exportar informe.
- Pestañas fijadas y grupos, «Abrir con Nodo» en el Explorador.
- Conexiones simples y terminal SSH como pestaña.

### Corregido
- Abrir archivos locales tardaba más de 10 s en la versión de producción.

## [1.0.0] - 2026-11

- Primera versión: editor, archivos remotos por SFTP, historial local y visor de logs con perfiles Mitel.

[Sin publicar]: https://github.com/dvdrako-spec/Drakode/compare/v1.3.0...HEAD
[1.3.0]: https://github.com/dvdrako-spec/Drakode/releases/tag/v1.3.0
