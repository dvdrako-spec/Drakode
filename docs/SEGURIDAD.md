# Revisión de seguridad de Drakode 2.0

Resumen para el responsable técnico. Revisado el 18-12-2026 sobre el código de la versión 2.0.0.

## En una frase

Drakode no guarda contraseñas: las pide a Bitwarden en el momento de conectar, las tiene en memoria solo mientras dura la sesión y las borra (sobrescribe con ceros) al soltarlas.

## Contraseñas

| Tema | Cómo está |
|---|---|
| Dónde se guardan | En ningún sitio de Drakode. Cada conexión guarda solo la referencia a la entrada de Bitwarden, nunca la contraseña. |
| Bóveda de la empresa | Solo lectura. Drakode solo crea o cambia entradas en la cuenta personal. |
| Contraseña de `sudo` | Se pide al abrir archivos como administrador y se queda en memoria hasta cerrar Drakode. |
| En memoria | Tipo `Zeroizing`: al dejar de usarse se sobrescribe con ceros. |
| Copiar contraseña | El portapapeles se vacía a los 30 s si sigue teniendo esa contraseña. |
| Ver contraseña | Solo con un clic del técnico y se oculta a los 15 s. |
| Inactividad (nuevo en 2.0) | Opcional: tras X minutos sin usar Drakode cierra las sesiones y bloquea Bitwarden. |
| Clave de sesión de Bitwarden | Se pasa a la CLI `bw` por variable de entorno del proceso hijo, no por línea de comandos (no aparece en el Administrador de tareas). |
| Informe de errores | Quita contraseñas y parámetros `--password` antes de guardarlo. |

## Conexiones

- **SSH:** se comprueba la huella de cada servidor (como `known_hosts`). Desde la 2.5 se recuerda por cliente: la misma IP en dos clientes no se confunde. Si cambia, se avisa y no se conecta sin confirmar. Los algoritmos antiguos (SHA1/CBC) solo se activan para MX-ONE o con la casilla «Servidor antiguo».
- **Escritorio remoto:** TLS/NLA con IronRDP. Si falla, se abre `mstsc` de Windows. El portapapeles comparte texto, imágenes y archivos: el equipo remoto solo recibe los archivos que se han copiado, y al pegar. El texto de la pantalla lo lee Windows en este equipo, sin internet.
- **SQL Server:** solo se admiten consultas de lectura, y además cada una va en una transacción que se deshace. La protección de verdad es usar un usuario que solo pueda leer. El certificado del servidor SQL no se comprueba: fuera de la red del cliente, úsalo por el túnel SSH.
- **Webs con certificado propio:** se acepta por equipo y puerto, guardando la huella. Si la huella cambia, se vuelve a preguntar.
- **Webs de clientes:** se abren en un navegador aislado por cliente (cookies y descargas separadas), sin acceso a las funciones internas de Drakode. Las páginas remotas no pueden llamar al programa: los permisos solo valen para la interfaz local de Drakode.

## Programa

- Política de contenido (CSP) estricta en la interfaz: solo código propio, sin scripts externos.
- El texto Markdown que se previsualiza pasa por DOMPurify (no ejecuta código).
- Actualizaciones firmadas: el programa solo instala actualizaciones firmadas con la clave de Drakode (clave pública en `tauri.conf.json`; la privada solo en los secretos de GitHub).
- Dependencias de la interfaz: `npm audit` sin vulnerabilidades conocidas (18-12-2026).
- Compilación y pruebas automáticas en cada cambio (Windows): formato, `clippy` sin avisos, pruebas de Rust y capturas de la interfaz.

## Pendiente o a decidir

1. **Firma del instalador (SignPath):** el instalador aún no está firmado con certificado de código, así que Windows SmartScreen avisa al instalarlo. Se pedirá con la versión definitiva.
2. **Revisión de dependencias de Rust** con `cargo audit` en la integración continua.
3. **Configuración local:** las conexiones (sin contraseñas) se guardan en la carpeta de datos del usuario sin cifrar. Contienen nombres de equipo e IP de clientes. Si se quiere, se pueden cifrar con la cuenta de Windows (DPAPI).
