# Política de seguridad

Drakode maneja credenciales SSH y acceso a equipos de clientes, así que los fallos de seguridad tienen prioridad sobre cualquier otro trabajo.

## Versiones con soporte

| Versión | Soporte |
|---|---|
| 1.3.x | ✅ |
| < 1.3 | ❌ Actualiza a la última release |

## Cómo informar de una vulnerabilidad

**No abras un issue público.** Usa el aviso privado de GitHub:
[Security › Report a vulnerability](https://github.com/dvdrako-spec/Drakode/security/advisories/new).

Incluye, si puedes:

- Versión de Drakode y de Windows.
- Pasos para reproducirlo y qué impacto tiene.
- Una prueba de concepto mínima, sin datos reales de clientes.

Recibirás respuesta en un plazo de 7 días. Cuando haya arreglo, se publicará una versión nueva y se reconocerá tu aportación en las notas, salvo que prefieras lo contrario.

## Qué cuenta como vulnerabilidad

- Credenciales escritas en disco, en registros o que queden en memoria tras desconectar.
- Aceptar la huella de un servidor sin preguntar o tras un cambio de huella.
- Negociar algoritmos SSH antiguos en una conexión no marcada como «Servidor antiguo».
- Ejecución de código a partir de un archivo, log o respuesta de servidor manipulados.
- Escapar de la carpeta de destino al transferir por SFTP (*path traversal*).

## Diseño de seguridad

- SSH en Rust puro ([russh](https://github.com/Eugeny/russh) con `ring`), sin OpenSSL.
- Contraseñas solo en memoria, envueltas en `zeroize`.
- Huellas de servidor guardadas; un cambio bloquea la conexión.
- Sin telemetría ni conexiones salientes que no pida el usuario.
- Las releases incluyen `SHA256SUMS.txt` y se compilan en GitHub Actions desde la etiqueta publicada.
