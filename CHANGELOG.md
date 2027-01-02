# Cambios

Todos los cambios relevantes de Drakode (hasta la 1.3.0, **Nodo**) se anotan aquí.
El formato sigue [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/) y las versiones, [Versionado Semántico](https://semver.org/lang/es/).

## [Sin publicar]

### Añadido
- «Guía de pruebas», en el menú del logo › Herramientas: qué probar de esta versión, con Bien o Falla, notas y un botón para copiar el resultado.
- Árbol: el ancho se cambia arrastrando su borde, y hay botones para ir al equipo de la sesión y para plegar todo.
- Cabecera con los clientes abiertos: cada uno enseña solo sus pestañas y cambiar no corta nada. Lo de tu equipo va en «Este PC». Un punto avisa si hay algo nuevo, un error o un corte en un cliente que no se ve.
- Botones para saltar entre SSH, Windows, Web y SQL del mismo equipo, a la derecha de sus pestañas.
- Inicio se abre con la casa de arriba sin cerrar nada, y «Volver a…» regresa de Ajustes, Trazas o Túneles a lo que se tenía.
- Panel Claves: usuario y contraseña del equipo abierto y de los demás de su cliente, para copiarlos, verlos 15 segundos o escribirlos en la terminal. Se piden a Bitwarden al pulsar y se tapan al cambiar de cliente o bloquearlo.
- Archivos: se elige entre el servidor y «Este PC», con la ruta a la vista y botones para abrir, bajar o subir lo elegido. Si ya existe, pregunta.
- Trazas: diagnósticos de audio que llega en silencio, llamada muy corta sin audio, BYE que trae un fallo de red, cancelada sin llegar a sonar, llamada que suena y se queda sin final, audio que se para sin que nadie cuelgue, códec que no se acordó e IP privada hacia una red pública.
- Trazas: cada INVITE tiene su fila, aunque comparta Call-ID con otro, y arriba se ve si las cuentas cuadran: INVITE iniciales, llamadas y los que no se han podido leer.
- Trazas: las llamadas, los REGISTER, los OPTIONS, los SUBSCRIBE y NOTIFY y lo demás van por separado, y lo que se repite entre los mismos equipos se junta en una fila que se abre.
- Trazas: filtros por resultado y por diagnóstico con cuántas hay de cada uno, y las averías que se repiten, dichas una sola vez.
- Trazas: al abrir una llamada, el flujo va al punto del fallo, dibuja el mensaje que falta y pliega los repetidos. Debajo, el audio de cada lado en el tiempo: sonido, silencio, cortes y espera.

### Cambiado
- Paneles con su nombre en la barra de la izquierda. Los túneles pasan de pestaña a panel, con un interruptor cada uno.
- Archivos: un clic elige y dos abren. También con las flechas, Intro, F2 y Supr.
- El árbol se queda fijo al conectar. Quien hubiera elegido esconderlo lo mantiene, y se cambia en Ajustes.
- Las pestañas están en la sesión, no en la barra de la ventana. Con la vista dividida, cada lado dice de qué cliente es.
- Barra de estado siempre abajo: cliente, equipo, usuario, IP y si está conectado.
- La isla de avisos sale junto al buscador y no tapa a los clientes.
- Árbol: cada equipo es una fila con sus botones SSH, Windows, Web y SQL. Cada botón dice a qué usuario, IP, puerto y salto lleva, y si ya está abierto va a su pestaña. Con dos usuarios, pregunta. Solo se juntan las conexiones del mismo equipo: con otra IP, otro puerto u otro salto van aparte.
- Aspecto nuevo en los dos temas: negros y grises neutros, un color fijo para cada tipo de acceso (SSH, escritorio remoto, web y SQL) y colores de cliente que se leen igual de bien en claro y en oscuro. No cambia ningún color guardado.
- Letra IBM Plex Sans en la app y Cascadia Mono en la terminal y el editor, que distinguen 0 y O, y 1, l e I.
- Terminal: lo que va bien sale en verde, los avisos en ámbar y los errores en rojo. También se colorean las tablas, las rutas, los registros y los porcentajes de disco. «unregistered» nunca sale como bueno.
- Iconos del mismo trazo en toda la app.
- PC-Regen: si falla, un aviso dice en qué paso y por qué, y deja copiar los detalles sin la IP ni el usuario. Si es por permisos, ofrece repetir como administrador.
- PC-Regen: si los scripts no dejan ningún dato, el zip se baja igual con el registro entero. Al elegir los scripts vale también la carpeta de encima de «source».
- Trazas: cada llamada lleva por separado lo que pasó (contestada, no contestada, cancelada, ocupada, rechazada, error, sin respuesta, cortada o a medias) y el diagnóstico. El verde solo sale si se ve el ACK, hay sonido en los dos sentidos y acaba con un BYE normal; si falta algo por ver, es «no concluyente» y se dice qué falta.
- Trazas: que alguien cancele o que nadie conteste ya no cuenta como fallo ni como llamada buena.

### Quitado
- Grupos de pestañas plegables (Ctrl+Mayús+G): los sustituyen los clientes de la cabecera.
- Botones flotantes sobre la sesión: están en su tira y en «Más acciones».

### Corregido
- Terminal: lo que copia un programa del equipo (Claude Code, tmux, vim) llega al portapapeles de Windows, con un aviso. Solo desde la pestaña que se está viendo, y el equipo nunca puede leer el portapapeles.
- Terminal: Ctrl+Mayús+C sin nada seleccionado ya no vacía el portapapeles.
- PC-Regen: una centralita que no contesta qué versión tiene, o un perfil de usuario que se cierra solo, ya no impide la recogida.

## [2.9.0] - 2026-12-30

### Añadido
- Página del cliente: vista «Armario», con los equipos montados en un rack, un frontal distinto para SSH, escritorio remoto y web, y el piloto según su estado. Se elige junto a «Tarjetas» y «Lista».
- Inicio y árbol de conexiones: cada cliente enseña un piloto por equipo, encendido si está conectado.
- Terminal: con el tema oscuro, el cursor lleva el color del cliente.

### Cambiado
- Esquinas casi rectas en toda la app, y el campo activo se marca con un fondo más claro y una línea, sin marco. Interruptores más pequeños: verdes encendidos y vacíos apagados.
- Menús: filas más altas y los atajos dibujados como teclas. La lista de pestañas y la isla abierta enseñan el equipo en grande y su cliente aparte.
- Al arrastrar una pestaña se ven las dos mitades en gris, sin relleno de color.
- Avisos: un punto con el color de la urgencia y la respuesta principal en blanco. Una sesión cortada sale en gris con un punto rojo, sin banda.
- Buscar en la terminal, en el documento y en los registros: una sola pieza con la letra más grande. En la terminal, las palabras repetidas se subrayan.
- Editor y registros: números de línea apagados, el día y la hora en gris y las líneas marcadas con un color que se desvanece.
- Archivos: cada parte de la ruta se puede pulsar; un clic en el hueco deja escribirla como antes. Miniaturas grandes en la cuadrícula.
- SQL: la tabla ocupa todo el ancho, sin rejilla.
- Ctrl+Tab y la vista de todas las sesiones: el nombre en grande, con el color del cliente o su piloto. En «Avanzado» de Trazas resalta el mensaje de cada trama.
- Al conectar, los pasos van en una bandeja del armario, con un piloto por paso: apagado, en curso, bien o parado.
- Inicio: los tres últimos equipos salen en bandejas del armario, con su frontal y cuándo entraste.
- Archivos: lista más limpia, con la extensión en gris y una barra que compara los tamaños. La columna Tipo desaparece y la vista previa sale solo al elegir un archivo.
- Markdown: la vista se lee como una hoja, y los datos del principio del archivo salen como ficha.
- Ajustes: el tema se elige por su dibujo y la letra de la terminal por su tamaño real.
- Ctrl+K: buscador más grande, con los datos del equipo dentro del resultado.
- Letra nueva en la app y en la terminal, Atkinson Hyperlegible: distingue mejor 0 y O, y 1, l e I.
- La pestaña abierta queda unida a la sesión, y la fila de pestañas empieza donde empieza la sesión.
- La ficha de acceso del cliente ya no es un bloque claro con el tema oscuro.

### Corregido
- Al salir del modo enfoque se va también su aviso, que seguía unos segundos tapando las pestañas.
- Al presentar, los nombres de las pestañas y los botones de arriba no se leían: salían en oscuro sobre oscuro.

## [2.8.0] - 2026-12-27

### Añadido
- Avisos: si una sesión de otra pestaña pregunta `[y/N]`, se contesta desde el aviso con un clic. Si pide una contraseña o es un equipo en producción, el aviso solo lleva a ella.
- Avisos: al acabar en otra pestaña un comando de más de un minuto, dice cuánto ha tardado y su última línea, y deja copiar la salida. Se quita en Ajustes.
- Avisos: «Por resolver», al pulsar la isla: las subidas que fallan, las sesiones cortadas y lo que falta por guardar en Bitwarden se quedan con el botón que lo arregla.
- Avisos: «Mientras no estabas»: tras 15 minutos sin tocar Drakode, resume lo que terminó, se cortó o dio error en las sesiones abiertas.
- Terminal: «La última vez», al entrar por SSH: la carpeta y los últimos comandos en ese equipo. Un clic los escribe sin ejecutarlos. Se quita en Ajustes.
- Terminal: «Mirar el equipo al entrar» (apagado, en Ajustes): avisa de discos casi llenos y servicios caídos con dos órdenes que solo leen.
- Conexión: si un equipo no contesta, prueba los demás de ese cliente y dice si parece el equipo o la red.
- Terminal: con «No queda sitio en el disco» ofrece ver qué lo llena, y con «Permiso denegado», escribir el mismo comando con `sudo`.
- Árbol: al cambiar de pestaña abre la rama de ese equipo y una línea del color del cliente lleva hasta él.
- Árbol: el filtro entiende palabras sueltas en cualquier orden («mx norte»), marca lo que coincide y dice cuántos equipos quedan de cada cliente.
- Árbol: con Ctrl y Mayús se marcan varios equipos para moverlos, abrirlos o borrarlos a la vez. Al mover se puede deshacer.
- Árbol: «Nueva carpeta» crea la carpeta vacía y se queda hasta que se borre.
- Árbol: «Comprobar» y «+» al pasar por un cliente: qué equipos contestan, sin abrir su página, y conexión nueva ahí mismo.
- Archivos: con una sesión SSH delante enseña la carpeta en la que está la terminal. Al cambiar de pestaña vuelve lo que hubiera abierto de este PC.
- Archivos: el campo de arriba busca por nombre en toda la carpeta de este PC, también en lo que no está desplegado. En un servidor, por ahora, solo en lo que ya se ve.
- Fragmentos: con una terminal delante, un clic escribe el comando en ella sin ejecutarlo; si tiene varias líneas, pregunta antes. Cada uno enseña su primera línea, y también se guarda lo seleccionado en la terminal.
- Columna de la izquierda: botones de Túneles, con un punto verde o rojo según estén, y de Trazas SIP.
- PC-Regen de una MX-ONE con un botón: lanza en segundo plano los scripts que genera el PC-Regen de Mitel, baja el zip a la carpeta del cliente y recuerda qué scripts usa cada centralita. Si se corta la conexión, la recogida sigue y se baja al volver.
- Markdown: botón «Código | Dividido | Vista» arriba a la derecha de los `.md`. Se abren como los dejaste la última vez, y Ctrl+Mayús+V pasa de uno a otro.
- Markdown: el código y la vista previa se desplazan a la par, y al cambiar de vista se sigue por el mismo sitio.
- Markdown: colores en los bloques de código, avisos (`[!NOTE]`, `[!WARNING]`…), notas al pie, imágenes de la carpeta del documento y enlaces entre apartados y a otros archivos, también en los del servidor.

### Cambiado
- Árbol: el cliente se lee como un título, cada equipo lleva el icono de su tipo y las IP quedan alineadas. El número de equipos va sin texto, con un punto verde si hay alguno conectado.
- Árbol: las sedes son rótulos y todos los equipos quedan en la misma columna. Al plegar un cliente siguen a la vista los equipos conectados.
- Conexiones, Archivos y Fragmentos: el buscador y «+» van en una línea. En Conexiones, los filtros (abiertas, SSH, RDP, web y MX-ONE) salen al pulsar en el buscador, y dejar el árbol fijo pasa al menú «+».
- «Buscar en la carpeta» ya no es un panel aparte: es «Contenido», dentro de Archivos. Ctrl+Mayús+F sigue llevando ahí.
- Pestañas: el equipo va en claro y el cliente en gris, y la abierta tiene fondo propio. La isla no sale si no hay nada abierto ni nada que contar.
- Terminal: margen alrededor del texto, colores más suaves en oscuro y sin la franja «Conectado a…».
- Fondos: el marco, la sesión y los menús tienen tonos distintos.
- Inicio, página del cliente, Ajustes y formularios: buscador, equipos y opciones agrupados en bloques, con campos más altos.
- Escritorio remoto: en los equipos sin NLA y con xrdp entra con la contraseña que ya se ha dado, sin volver a pedirla en su pantalla de entrada.
- Markdown: las líneas largas se parten por defecto; Alt+Z en un `.md` cambia solo los `.md`.
- Markdown: las imágenes de internet no se cargan solas, sale su nombre con el enlace.

### Corregido
- Escribiendo muy rápido en una terminal o en un escritorio remoto, alguna letra podía llegar cambiada de orden. Ahora llegan siempre como se teclearon.
- Al dividir la ventana arrastrando una pestaña, Drakode podía quedarse creyendo que se seguía arrastrando: dejaban de ir los atajos y en otra ventana salía «Suelta para traer…» todo el rato.
- Lo que se escribe llega siempre a la sesión: después de maximizar, de cerrar un aviso con pregunta, de hacer clic en la pestaña abierta y de dar la contraseña de un escritorio remoto había que volver a hacer clic.
- Al abrir un script sin ShellCheck instalado salía una pregunta que se comía lo que se estaba escribiendo. Ahora es un aviso con su botón.
- La miniatura de una pestaña se quita al escribir.
- Escritorio remoto: con algunos tamaños de ventana la imagen se veía algo borrosa.
- En una ventana separada, la sesión salía como desconectada y el contador marcaba 0.
- La ventana sin maximizar ya no se abre con la parte de abajo detrás de la barra de Windows.
- Con poco sitio, las pestañas enseñan su nombre y no solo «REC».
- Árbol: el escritorio remoto conectado sale en verde, y repetir una conexión rápida ya no deja filas iguales.
- Árbol: una sede llamada «Sede A» ya no sale como «Sede a».
- Archivos: los errores del servidor salen en español, y las carpetas de compatibilidad de Windows («Configuración local», «Cookies»…) ya no salen si no se enseñan los ocultos.
- El menú de la terminal ya no promete Ctrl+E, que en la terminal es del equipo.
- Markdown: con líneas largas, la vista previa se quedaba fuera de la ventana y no se veía.
- Markdown: las tablas anchas ya no descolocan la página y respetan la alineación, y los datos del principio (`---`) ya no salen como un título.

## [2.7.1] - 2026-12-26

### Añadido
- Trazas: botón «Avanzado» para ver la captura trama a trama: lista con filtro, desglose por capas con sus bytes, clic derecho para filtrar, marcar y medir tiempos, y gráfica de cada audio. Se pueden guardar las tramas que se ven en otra captura.
- Trazas: escuchar una llamada en G.711, con la onda de cada lado, los trozos que faltan en rojo y la opción de guardarla en WAV.
- Trazas: «Comprobar por SSH» prueba desde el servidor si el equipo que no contesta responde a ping y a SIP, en pequeño y con el tamaño del mensaje que falló, y dice si confirma o descarta la causa.
- Trazas: relaciona la llamada que entra en una centralita con la que sale de ella, y se salta de una a otra. Con un error como el 502 dice qué equipo no contesta.
- Trazas: avisa de los mensajes que pueden no caber por la red o llegar partidos, con la prueba para comprobarlo, y de los teléfonos y sedes a los que no les llegan las respuestas.
- Trazas: copiar el filtro de Wireshark de una llamada o de los paquetes de un hallazgo.
- Separar pestañas arrastrando: al soltar una fuera de la ventana se abre en una nueva justo ahí. Con la ventana maximizada, también en la franja de abajo que sale al arrastrar.
- Juntar pestañas arrastrando: al soltar una encima de otra ventana de Drakode pasa a esa, y si la suya se queda vacía, se cierra. También con clic derecho › Devolver a la ventana principal.
- Los archivos de texto y los registros también se pueden sacar a otra ventana (si no tienen cambios sin guardar).

### Cambiado
- Trazas: distingue una línea ocupada de una llamada que sonó y después se rechazó, y dice si el equipo que no contesta da señales de vida.
- Archivos (SFTP): el filtro acepta comodines. `*.pcap` enseña solo los que acaban así; `*` vale por lo que sea y `?` por un carácter. Sin comodines sigue buscando parte del nombre.

### Corregido
- Trazas: ya no dice que el origen no volvió a insistir cuando sí repitió el mensaje.
- Al pasar una terminal a otra ventana ya no se pierde lo que el equipo escribe mientras se abre.
- Las zonas para soltar una pestaña a un lado ya no quedan tapadas por una pestaña web.

## [2.7.0] - 2026-12-25

### Añadido
- Trazas: al abrir una captura `.pcap`, `.pcapng` o `.cap` (también en `.gz`), Drakode enseña sus llamadas SIP, el flujo de mensajes y qué falla en cada una, con los paquetes que lo prueban y qué revisar. También desde Ctrl+K. Todo se analiza en el PC. «Abrir con su programa» sigue abriéndola en Wireshark.
- Lista de pestañas: el número junto al «+» abre las pestañas por cliente, con buscador, una × en cada una y botones para cerrar un grupo entero, cerrar las demás y reabrir la última cerrada.

### Cambiado
- Barra de arriba más limpia: Archivo, Editar, Buscar, Ver y Herramientas salen del logo, «Presentar» está en el menú ⋯ (y en F9) y la isla en reposo enseña solo los números.
- Las pestañas se encogen para caber todas antes de salirse de la barra: primero se acortan los nombres y luego se recortan las más anchas. La que se tiene delante se ve entera.
- «usuario@ip» de la sesión se quita de la barra cuando no caben las pestañas.

## [2.6.0] - 2026-12-25

### Añadido
- La isla: una pieza en la barra de título que cambia de forma con lo que pasa. Enseña los pasos al conectar por SSH y escritorio remoto, las transferencias con su tanto por ciento, el desbloqueo de Bitwarden, la cuenta atrás de una sesión que se corta en otra pestaña y los comandos que terminan. Si pasan dos cosas a la vez, la segunda sale en una burbuja al lado.
- Al tocar la isla se ven las sesiones abiertas, lo que está en marcha y los últimos avisos.
- Cuando Bitwarden se bloquea solo, la isla lo dice con un botón para volver a abrirlo.

### Cambiado
- Los avisos salen en la isla y ya no en la esquina de abajo. Si llega uno encima de otro, el de debajo vuelve después.
- El texto de lo que estaba en marcha en la barra de título pasa a la isla.

## [2.5.0] - 2026-12-24

### Añadido
- Bóveda de la empresa en el árbol «Equipo», con su propia sesión de Bitwarden y a la vez que la personal. Solo lectura. Se pone al día al desbloquearla y permite quitar del árbol personal las conexiones repetidas.
- Material del cliente: capturas, grabaciones, salidas, informes y registros, en miniaturas y por días.
- Vista general de las sesiones abiertas, en columnas por cliente (Ctrl+Mayús+A). Las cortadas dicen a qué hora.
- Ctrl+Tab enseña las pestañas en miniatura mientras se mantiene Ctrl, y con las flechas se cambia de cliente.
- Pase de acceso en la página del cliente: puerta de enlace, puerto, usuario y contraseña de su VPN, cada uno con su botón de copiar, y los pasos para entrar.
- Las líneas y los textos marcados con color en el editor y en los registros se conservan al volver a abrir el archivo.
- Escritorio remoto: copiar y pegar archivos e imágenes en los dos sentidos, sonido del equipo remoto, copiar el texto de una zona de la pantalla (lo lee Windows en este equipo) y escribir lo copiado como si se tecleara, para la pantalla de entrada y las consolas donde no se puede pegar.
- Consultas SQL de solo lectura a SQL Server, directas o por el túnel del cliente: tablas, resultados y exportar a CSV. Cada consulta se deshace al terminar y no bloquea a nadie.
- Archivos de un servidor como administrador, con `sudo`: abrir, editar y guardar lo que solo puede tocar root.
- Qué llena el disco: discos, carpetas y archivos más grandes de un servidor.
- Al subir un archivo encima de otro, el que había queda en «Versiones anteriores».
- Terminal: aviso de Windows al terminar un comando o al salir un texto, quién más está dentro al entrar, reiniciar un equipo y volver a entrar solo, y cambiar la contraseña (también si ha caducado) guardándola en Bitwarden.
- Atajo de Windows que trae Drakode desde cualquier programa y abre el buscador (Ctrl+Alt+K, se cambia en Ajustes).
- Volver a la versión anterior desde Ajustes › Acerca de Drakode, con la firma comprobada, y copia de conexiones y ajustes antes de cada actualización.

### Corregido
- La huella de cada servidor se recuerda por cliente: dos clientes con la misma IP ya no se confunden.
- La auditoría da por buenos los casos que Drakode ya resolvía de otra manera, y PowerShell como administrador puede abrirse dentro de Drakode si `sudo` de Windows 11 está activado.

### Cambiado
- Al conectar, los pasos van sobre una línea con lo que tarda cada uno. Si uno falla, la línea se para ahí.
- Si se corta una sesión, el aviso es una franja encima de ella con la cuenta atrás. Lo que había en pantalla se sigue viendo mientras se reintenta.
- Las salidas de la terminal y los informes se proponen guardar en una carpeta por cliente.

### Quitado
- Pasar por la máquina virtual («Mi MV») y el texto para prepararla: con las VPN que cortan la red no servía. Los clientes y equipos que pasaban por ella vuelven a «Automático» y su conexión queda 30 días en la papelera. Pasar por un SSH del propio cliente sigue igual.

## [2.4.0] - 2026-12-24

### Añadido
- Máquina virtual como puente: un cliente entero (SSH, escritorio remoto y web) puede pasar por el equipo donde está puesta su VPN. Drakode da el texto que activa el servidor SSH de Windows con un usuario que solo puede pasar conexiones, limitado a la red local, y prueba que funciona. Los errores dicen si no responde la máquina o si desde ella no se llega al equipo.
- Ruta automática: si no se llega directo, prueba por los SSH del mismo cliente y recuerda el que funciona. «Pasar por» en el clic derecho de cada conexión y de cada cliente. Se quita en Ajustes › General.
- Usuario y contraseña dentro de la pestaña en SSH, escritorio remoto y web, con las otras entradas de Bitwarden de ese equipo. Si se entra con algo distinto de lo guardado, se ofrece guardarlo.
- «Conectar cuando responda»: espera hasta 2 horas a que un equipo vuelva y lo abre.
- Botón para escribir la contraseña cuando la piden `sudo` o `su`, y vuelta a la misma carpeta tras un corte.
- Página «Túneles»: camino con estado real, puerto automático, borrar con «Deshacer» y encender o apagar todos los de un cliente.
- Bitwarden: guardar en la cuenta personal lo que se guarda en Drakode (sin red queda en memoria hasta que vuelve), ver qué cuenta está abierta, cambiarla y cerrar sesión. En servidores propios Drakode solo lee.
- El árbol se aparta al conectar y vuelve por el borde izquierdo; filas cómodas o compactas; ficha del equipo en Ctrl+K.

### Cambiado
- Diseño más sobrio: un solo tono de fondo, sin marcos ni tarjetas de color, iconos de trazo fino y el nombre corto de cada equipo en el árbol. Subidas, túneles y avisos van en un solo texto en la barra.
- Un túnel tiene su propia vigilancia: comprueba el destino, dice por qué no llega y recupera la conexión si se corta.

### Corregido
- Un túnel ya no dice «Abierto» si el destino no contesta.
- Al guardar una conexión no se pierden los túneles SOCKS o remotos sin puerto.
- El cierre por inactividad no corta una conexión con un túnel en uso.
- Al desbloquear Bitwarden con otra cuenta puesta en Ajustes, ya no se abre la anterior sin avisar.

### Quitado
- El color del cliente que recorría el marco al cambiar de pestaña.

## [2.3.1] - 2026-12-23

### Añadido
- Seis efectos animados: al conectar, el logo vuela a su pestaña (también en el escritorio remoto); al cambiar de cliente, su color sale de la pestaña y recorre el marco; al arrancar, la ventana sale del logo; al desbloquear Bitwarden, la llave gira y los clientes aparecen en cascada; una subida o bajada que termina bien acaba en ✓; y si se corta la conexión, el logo se deshace y el marco pierde el color hasta que vuelve. No hacen esperar. En automático no salen en máquinas virtuales, en PCs justos ni con las animaciones de Windows desactivadas (Ajustes › General › Efectos animados).
- Editor y registros grandes: marcar líneas enteras con uno de 8 colores (Ctrl+1 a Ctrl+8 o clic derecho) y ver solo las marcadas, todas o las de un color (Ctrl+9). Esas líneas se copian o, en el editor, se llevan a un documento nuevo. En los registros, Mayús+clic elige varias líneas y se puede marcar de golpe todo lo filtrado.
- Buscar (Ctrl+F): lista de todas las líneas encontradas, «Filtrar» para ver solo esas y «Marcar» para ponerles color. Al escribir va a la primera coincidencia, y ↑ y ↓ recuperan lo buscado antes.
- Terminal: «Filtrar» en la barra de buscar (Ctrl+F) deja solo las líneas con lo buscado, también las que van llegando, sin repetir el comando. Un clic en una línea vuelve a la terminal en ese punto. Las líneas se copian o se abren en el editor.
- Terminal: al seleccionar una palabra o una IP (doble clic) se marcan las demás veces que sale.
- Terminal: abrir la salida, lo seleccionado o la salida de un comando destacado en una pestaña del editor (menú ⋯ o clic derecho).

### Cambiado
- Buscar no distingue tildes: «como» encuentra «cómo» (botón «Tildes» para distinguirlas). Al reemplazar sí las distingue, salvo que se quite. También en el filtro de los registros y al buscar en las pestañas abiertas.
- Buscar sin expresión regular toma el texto tal cual: en `C:\nuevo`, `\n` ya no es un salto de línea.
- Barras de desplazamiento de documentos y registros más anchas y siempre a la vista. Lo buscado se marca en ámbar y los números de línea se leen mejor.
- Terminal: los comandos ya no se separan con una línea y la hora; el texto se ve seguido. El clic en un comando para destacarlo sigue igual y se quita en Ajustes.
- Bitwarden: si la cuenta no tiene la colección CLIENTES, Drakode pide permiso antes de leer la bóveda entera (al cargar conexiones y al elegir una entrada). Vale hasta cerrar Drakode o cambiar de cuenta. Con varias colecciones de clientes, le pide a Bitwarden solo esas.
- Logo reforzado: el mismo dibujo con el trazo más grueso y el animal relleno. El icono de Windows pasa a fondo marino y en pequeño lleva solo la D del animal, para que no se pierda en la barra de tareas.

### Corregido
- Guardar en este equipo nunca escribe encima del original: si no se puede cambiar de golpe, el archivo se queda como estaba, se explica por qué y se ofrece «Guardar como». En Windows se conservan los permisos y atributos del archivo.
- Guardar en el servidor tampoco. Si el servidor no permite hacerlo de forma segura (archivo de otro usuario, carpeta sin permiso, equipos antiguos), avisa y deja elegir: guardar aquí una copia o escribir encima, haciendo antes una copia de lo que había. Si se corta justo al guardar, dice «sin confirmar» y lo comprueba al volver a conectar.
- Sincronizar: lo que sobra se borra al final, solo si todas las copias han llegado bien y las dos carpetas siguen como en la comparación. Si algo no se puede leer, no se borra nada. La ventana dice cuántos hay en cola, copiados, fallidos, omitidos y borrados.
- Copia de configuración: ningún archivo a medias se queda con su nombre, y la carpeta termina en «INCOMPLETA» hasta que todo ha llegado. `manifiesto.json` dice qué ha pasado con cada archivo, se distingue «no existe» de «sin permiso» y el límite de tamaño cuenta lo que llega de verdad.
- Subir archivos (y copiar de un servidor a otro): mientras suben se llaman `.drakode-part` y solo sustituyen al que había cuando han llegado enteros. Si el servidor no permite sustituirlo así, la cola ofrece «Escribir encima» con copia previa.
- Bajar archivos: se comprueba que han llegado enteros antes de darlos por terminados.
- En el tema oscuro, la selección del editor tapaba el texto seleccionado.
- Terminal: los botones flotantes tapaban la derecha de la barra de buscar. Buscar ya no distingue tildes.
- Terminal: al guardar la salida en un archivo, las líneas largas ya no salen partidas.
- Ajustes: si un cambio no se puede guardar, Drakode lo dice, vuelve a lo que había y deja reintentarlo, también al cerrar. Antes se perdía sin avisar.
- Ajustes: dos ventanas que cambian cosas a la vez ya no se pisan, y lo que se cambia en una se ve en la otra.
- Ajustes: si el archivo no se puede leer al arrancar o está dañado, se avisa, y no se sustituye por los de fábrica mientras no se pueda leer.
- Bitwarden: si las colecciones no se pueden consultar no se lee ninguna entrada, y se explica por qué en vez de decir que la entrada no existe.
- Bitwarden: si los accesos VPN de los clientes no se pueden guardar al cargar el árbol, se avisa y siguen los de antes.
- Terminal: los botones flotantes tapaban el de «Reconectar» del aviso de arriba.

## [2.3.0] - 2026-12-22

### Añadido
- Markdown: la separación entre el código y la vista previa se arrastra para dar más espacio a un lado u otro (doble clic: partes iguales). El reparto se recuerda.
- Modo Presentar (F9 o el botón de arriba) para formaciones y reuniones: letra grande, sin árbol ni avisos y con datos ficticios en la terminal, el árbol y las pestañas. Barra con foco, lupa, lápiz, teclas en pantalla (nunca lo que el equipo no repite, como las contraseñas), tema claro para proyector y telón con cuenta atrás. Al terminar, todo vuelve a como estaba.
- Terminal por bloques: un clic en un comando ya ejecutado lo destaca y apaga el resto; ↑ y ↓ pasan a otro y Esc vuelve. Se puede quitar en Ajustes.
- Inicio con las sesiones abiertas en miniatura, los clientes y el buscador.
- El logo se dibuja mientras conecta y se pone en rojo si falla.
- Tamaño de letra de la terminal en Ajustes y con Ctrl +, Ctrl - y Ctrl 0 (antes era fijo).
- Buscador (Ctrl K) por equipo y cliente: «mxone de cliente ejemplo» enseña primero esa conexión y debajo las demás del cliente. Si el cliente no tiene ese equipo, lo dice y ofrece añadirlo o buscarlo en Bitwarden.
- Ficha de la conexión con un clic: copiar la IP, el usuario y la contraseña, verla 15 segundos y corregir la IP o el usuario ahí mismo. El doble clic sigue conectando.
- Página del cliente en «Lista»: dirección, usuario, contraseña y estado de todos los equipos, para corregirlos en la propia fila, con lo que falta en ámbar.
- Bitwarden: al cargar conexiones, la lista «No se cargan» enseña las entradas mal escritas, dice qué corregir en cada una, las abre en la web de la bóveda y se puede copiar. Lo que es normal que no se cargue (VPN, SQL, programas) va aparte.
- Página del cliente: todas sus VPN en «Acceso VPN» y, en «Otros usuarios y contraseñas», los programas, SQL y webs de dentro de sus servidores y las entradas que acaban en otra cosa que no es SSH, RDP ni WEB, con botones para copiar el usuario y la contraseña y leer la nota de Bitwarden. En el escritorio remoto de ese servidor, también en su ficha y con clic derecho.

### Cambiado
- El marco de la ventana toma el color del cliente con el que se trabaja y los botones principales dejan de ser azules.
- Página del cliente con cabecera de su color, y Archivos y Ajustes con filas y controles más grandes. La transferencia en marcha se ve de lejos.
- Letra más grande por defecto: 15 en la terminal y 14 en el editor.
- Nueva conexión: un campo para pegar una IP, `usuario@ip`, una web o el nombre de la entrada de Bitwarden rellena el resto, y lo menos usado queda en «Más opciones».
- Bitwarden: volver a cargar el árbol respeta la IP y el usuario corregidos a mano mientras la entrada no cambie en la bóveda.
- Bitwarden: Drakode carga solo la colección CLIENTES. Si la cuenta no la tiene (p. ej. una personal), lee la bóveda entera como antes.
- Bitwarden: las carpetas de un mismo cliente o sede que solo cambian en mayúsculas o espacios se juntan en una, también las de las conexiones que ya tenías.

### Corregido
- Modo demo: también cambia las IP con color y el nombre del equipo en la línea de comandos, y se aplica a las terminales ya abiertas.
- Bitwarden: las entradas «- HTTP» sin esquema abren por http (puerto 80), las webs conservan la ruta (`/login`) y, con varias direcciones, se usa la que va con el protocolo.
- Bitwarden: si la entrada no tiene dirección en la URI ni en la guía, se usa la de su propia nota (también si viene en HTML de Remote Desktop Manager o lleva otras IP, como la de NTP); se entienden URI como «SSH:10.1.1.1» y las entradas «- RDP» que llevan a un portal web se abren como web.
- Bitwarden: si la guía da varias IP para un equipo, se usa la de la línea que lo nombra.
- Bitwarden: se entienden nombres con «>» en vez de guiones, sin «>» pero con sus cuatro partes, o con el usuario y el protocolo al revés.
- Bitwarden: la nota de la guía CONEXIONES se actualiza al volver a cargar, salvo que la hayas cambiado a mano.
- Revisión completa del código. Guardar: lo que se escribe mientras se guarda (o se sube al servidor) sigue contando como cambio sin guardar, y dos guardados seguidos no se pisan.
- Ajustes, conexiones e historial de comandos: ya no se pierden los últimos cambios al cerrar, y si un archivo de configuración se daña se conserva una copia.
- Importar, restaurar o sincronizar conexiones guarda primero las nuevas y borra después, y mantiene los saltos SSH y túneles entre ellas.
- SFTP: seleccionar no repinta la lista (el doble clic y el arrastre funcionan siempre), una carpeta lenta no sustituye a la que ya se ve y «Ctrl+A» y borrar solo tocan lo visible con el filtro puesto.
- Terminal: no se pierde la primera salida al conectar y la reconexión no repite preguntas ya contestadas.
- Escritorio remoto: la espera entre reintentos crece de verdad y no quedan teclas pulsadas al cambiar de pestaña.
- Borrar una conexión desde su ventana la manda a la papelera, y «Plegar todas» pliega también el árbol común.
- Cortar solo borra el texto cuando ya está en el portapapeles.
- El cierre por inactividad espera a que terminen las transferencias.
- Visores: los registros grandes filtran sin mezclar resultados, el hexadecimal llega al final de los archivos grandes y los PDF largos gastan menos memoria.

## [2.2.0] - 2026-12-19

### Añadido
- Página del cliente en su propia pestaña (clic en el nombre del cliente en el árbol o clic derecho › Página del cliente): equipos en tarjetas con su estado, datos de la VPN para copiar, guía de CONEXIONES y actividad reciente.
- «Comprobar todos los equipos» de un cliente: prueba el puerto y, si la conexión está enlazada con Bitwarden, el usuario y la contraseña, y enseña la lista en verde o rojo.
- Iconos de color por tipo de conexión (SSH·Linux, escritorio remoto·Windows, web, Archivos, túnel, VPN) en el árbol, las pestañas, Ctrl K, la ficha y el inicio.
- Borde del color del cliente en el panel de la sesión y en la pestaña activa (sustituye a la línea fina de arriba).
- Pestañas: miniatura al pasar el ratón por una pestaña de fondo, progreso de las transferencias de Archivos en la propia pestaña y «Deshacer» durante 5 segundos al cerrar.
- El divisor entre los dos lados se queda en 25, 50 o 75 % al acercarlo (Alt para moverlo libre).
- Borrador de informe de intervención al cerrar la última sesión de un cliente: cliente, fecha, horas, equipos y comandos escritos, para retocar, copiar o guardar en .txt.
- Clic derecho en un equipo SSH (árbol o pestaña) › «Abrir la web de gestión», por el mismo camino que su SSH.

### Cambiado
- Icono de Windows en baldosa clara (#F4F5F7) con el logo original, para que se distinga en la barra de tareas.

### Corregido
- Explorador de archivos del PC: el doble clic abre carpetas y archivos (antes la lista se repintaba con el primer clic). Sin carpeta abierta hay botones Abrir carpeta y Abrir archivo y accesos a Escritorio, Documentos y Descargas.

## [2.1.0] - 2026-12-18

### Añadido
- Logo nuevo en el icono de la app (con tamaños de 24 y 48 px y trazo reforzado en los pequeños), el instalador, la barra, la pantalla de inicio y el README.
- Pantalla de inicio con logo grande, buscador (Ctrl K), conexiones recientes en tarjetas con su estado y accesos discretos.
- Terminal: el comando se colorea por partes mientras se escribe (comando, sudo, opciones, comillas, rutas, variables, operadores, números e IP) y las coincidencias de la búsqueda se marcan en la barra de desplazamiento.
- Clic derecho en la pestaña SSH: «Abrir en Archivos (SFTP)» y «Túneles…», un panel lateral para encender, apagar, crear y guardar túneles a mano. El túnel automático sigue igual.
- Editor al estilo Notepad++: marcadores, marcar con 8 colores, macros, fin de línea visible, autocompletar palabras, tabulaciones y espacios, Base64, URL, hash MD5/SHA, reemplazar en todas las pestañas, volver a abrir con otra codificación y unos 95 lenguajes con colores. Atajos nuevos que no chocan con los de Drakode: Ctrl+Q, Ctrl+Mayús+L y Ctrl+Mayús+↑/↓. La barra de menús aparece solo con un editor delante.
- «Preguntar a la IA» en los errores de conexión, la terminal y el editor: copia un texto listo para pegar en ChatGPT o Claude con IP, clientes y usuarios cambiados por otros falsos.
- Modo demo (Ajustes) con clientes, IP y usuarios ficticios para grabar vídeos.
- Credenciales de dentro del escritorio remoto («DENTRO DEL RDP:» en la guía de CONEXIONES): no crean una conexión y se copian desde la conexión RDP.
- Ctrl K busca también por IP; filtro «Mostrar solo» en el árbol (conectadas, RDP, SSH, MX-ONE, web); F1 abre la hoja de atajos.
- Icono en la bandeja de Windows con las conexiones recientes y desbloquear o bloquear Bitwarden.
- Aviso discreto si el certificado de una web caduca en menos de 30 días.
- Pestañas: punto azul con salida nueva, rojo con un error y latiendo mientras conecta. Línea fina arriba con el color del cliente activo.
- Ficha de conexión con icono grande y botones (Conectar, Archivos, Copiar acceso, más).
- Archivos: vista en cuadrícula con miniaturas de imágenes, favoritos de Este equipo y permisos en varios archivos a la vez.

## [2.0.0] - 2026-12-18

### Añadido
- Pestañas agrupadas por cliente cuando hay dos o más del mismo: el grupo se pliega con un clic (Ctrl+Mayús+G pliega todos) y dentro solo se ve el equipo. Las pestañas ya no se encogen ni se solapan.
- Modo enfoque: doble clic en la pestaña o F11. La sesión ocupa toda la ventana; las pestañas aparecen al acercar el ratón arriba y Esc sale. Se recuerda en cada pestaña.
- Al conectar por SSH se ven los pasos (ruta, equipo, usuario, listo). Si algo falla, dice en qué paso y ofrece Reintentar, Bitwarden o «Ver detalles», un diagnóstico paso a paso (nombre, puerto, respuesta del SSH y equipo intermedio).
- Ficha del cliente: muestra la guía de la nota CONEXIONES y su apartado 【ACCESO】; clic derecho › Copiar › Acceso del cliente para copiar la información, el usuario y la contraseña de la VPN. «Ver la contraseña» la enseña 15 segundos.
- Conexión rápida en Ctrl K: escribe usuario@ip, ip:puerto o una dirección web y elige SSH, escritorio remoto o web.
- Escritorio remoto con poco ancho de banda (en Ajustes o en el menú de la sesión): sin fondo ni animaciones, para VPN lentas.
- Cierre por inactividad (Ajustes, desactivado de serie): tras los minutos que elijas cierra las sesiones y bloquea Bitwarden.
- Editar una conexión abre un panel lateral que guarda solo al salir de cada campo. Los demás diálogos bajan desde arriba; Intro acepta y Esc cancela.
- Ajustes con buscador que filtra las opciones de todas las secciones e iconos en el lateral.
- Árbol con cabeceras de cliente fijas al desplazarse, que dicen cuántos equipos hay y cuántos están conectados.
- Terminal acelerado por la tarjeta gráfica; en PCs flojos y máquinas virtuales se usa el modo normal solo (también se puede elegir en Ajustes).
- Modo claro completo, también en el terminal. El tema «Automático» sigue a Windows en el momento y es el de serie.
- Capturas automáticas de la interfaz en cada cambio e informe de seguridad (`docs/SEGURIDAD.md`).

### Arreglado
- La última fila del terminal salía cortada y los botones flotantes tapaban texto.
- Arrastrar y soltar no funcionaba dentro de Drakode en Windows (Archivos, árbol, pestañas) y fallaba a veces al soltar desde el Explorador.
- Portapapeles del escritorio remoto: lo copiado pasa al servidor al momento; nuevo «Reiniciar el portapapeles» por si se atasca.
- Ventana pequeña: el árbol ocupa como mucho un 30 % y la cabecera se adapta; los menús no se salen de la pantalla.
- Portales VPN web: las ventanas emergentes se abren de verdad, aceptar el certificado ya no devuelve al inicio de sesión y «Entrar» no rellena el campo del token.
- Las conexiones creadas a mano y las copias ya no se borran al volver a cargar o sustituir el árbol desde Bitwarden.
- El lector de Bitwarden acepta guiones largos o sin espacio a un lado y no separa un cliente por espacios de más.
- Mica se desactiva solo en máquinas virtuales (se veía mal).

## [1.9.1] - 2026-12-15

### Añadido
- Auditoría completa con nota (Ajustes › Pruebas): prueba de verdad unas 80 funciones y deja un informe HTML y CSV con nota sobre 100 por bloques: editor frente a Notepad++ (funciones y atajos), pestañas con muchas abiertas, ventana pequeña/mediana/maximizada/pantalla completa (menús que se esconden), terminal (última línea tapada, cursor, botones flotantes encima del texto, tamaño real que ve PowerShell o el servidor, texto desordenado), copiar y pegar (Windows, editor, terminal, portapapeles ocupado por otro programa, con escritorio remoto y web delante) y PowerShell como administrador en pestaña. Solo mide: no cambia nada.

## [1.9.0] - 2026-12-10

### Añadido
- Aspecto estilo WebStorm «Islands»: paneles redondeados sobre marco gris, colores de WebStorm en interfaz, terminal y editor, borde azul en el panel con foco, barras de desplazamiento finas.
- Nombres de conexiones y carpetas en formato título (respeta siglas como MX-ONE, MiCC; lista propia en Ajustes).
- Árbol: icono por tipo de equipo, estado (conectada / falló / nunca usada) y ficha al pasar el ratón. Duplicar conexión.
- Iconos por tipo de archivo en pestañas, explorador, búsqueda y SFTP.
- Desplegable de todas las pestañas; arrastrar una pestaña a un lado parte la pantalla.
- Menús contextuales con submenús; avisos con campana e historial; tareas en segundo plano (Bitwarden, transferencias, reconexiones) en la barra de título.
- SFTP: selector de servidor en el panel (sin segunda lista), ordenar por columna, filtro, ocultos, ruta con Tab y desplegable de carpetas, arrastrar a carpetas, conflictos (sobrescribir/saltar/renombrar), vista previa, comprimir/descomprimir, propiedades, refresco automático y seguir la carpeta de la terminal.
- Terminal: Ctrl+clic en IP (abrir/copiar/nueva conexión) y en rutas (abrir en Archivos).

### Arreglado
- Copiar y pegar fallaba a veces en editor, terminal y PowerShell: portapapeles nativo con reintentos (también en el puente del escritorio remoto).

## [1.8.0] - 2026-12-08

### Añadido
- Escritorio remoto: si falla el integrado, aviso con el motivo y mstsc se abre solo, a pantalla completa (o maximizado) en el monitor de Drakode y por el mismo túnel. «Abrir con mstsc» ya no sale pequeño en una esquina.
- Bitwarden: la CLI `bw` va incluida en el instalador; Drakode también encuentra la instalada (PATH del registro, npm, winget, scoop, Chocolatey, Program Files), aunque la ruta de Ajustes sea vieja. El desbloqueo va en segundo plano (la llave gira y cuenta los segundos) y hace menos llamadas a `bw`.
- Botón «Captura» (cámara) en terminal, escritorio remoto y web: solo la sesión, al portapapeles y a Documentos\Drakode\capturas\CLIENTE. Sustituye a la captura de página de Ajustes › Avanzado.
- Soltar archivos del Explorador encima de una terminal SSH: se suben por SFTP a la carpeta en la que está el prompt.
- Historial de comandos por cliente, buscable: Ctrl+Mayús+H en la terminal (Intro escribe, Mayús+Intro ejecuta).
- Ctrl+Tab salta entre las pestañas del mismo cliente; Ctrl+AvPág / Ctrl+RePág recorren todas.
- El comando se colorea mientras se escribe, no solo al pulsar Intro.
- Árbol común sin conexión: si la carpeta compartida no responde en 4 s, se usa la última copia local.

### Cambiado
- Arranque: la ventana se enseña antes y el informe de errores detalla dónde se va el tiempo; las webs y los túneles no se comprueban con Drakode minimizado.

### Corregido
- Las pestañas web ya no tapan los menús (clic derecho en la pestaña), Ctrl+K ni los diálogos.
- Escritorio remoto con servidores Windows antiguos (también por el SSH del cliente): si el equipo corta el saludo TLS («tls handshake eof»), Drakode reintenta con el TLS de Windows (el mismo que usa mstsc), que admite TLS 1.0/1.1 y cifrados antiguos. También entra en equipos sin NLA.

## [1.7.0] - 2026-12-07

### Añadido
- Bitwarden: llave de colores (verde, ámbar sin internet, rojo bloqueada) con menú; motivo cuando se pide una contraseña a mano y botón para arreglarlo; `bw sync` al desbloquear y cada 10 min mientras está desbloqueada; reintento tras sincronizar si el equipo rechaza la contraseña; funciona sin internet con la copia local.
- Ctrl+Mayús+P escribe la contraseña de la conexión en el terminal; Copiar usuario / contraseña (borrado a los 30 s) y Abrir la entrada de Bitwarden en el clic derecho.
- Prueba de Bitwarden en Ajustes › Pruebas. Árbol común: la entrada encaja también por el nombre del equipo.
- «No llega al equipo: ¿VPN o IP?» cuando el equipo no responde.
- Restaurar las sesiones al abrir; sacar una pestaña a otra ventana; recordar tamaño, posición y monitor; color por cliente; indicador de túnel; reconectar las pestañas de un cliente.
- Papelera de conexiones (30 días); arrastrar carpetas; importar con detección de repetidas y Añadir/Sustituir; proponer conexiones al árbol común.
- Sincronizar la configuración con una carpeta compartida (PC y máquina virtual).
- Grabar sesiones de terminal (asciicast) y reproducirlas.
- Keepalive por conexión; primeros pasos, ayuda rápida y novedades tras actualizar; PHP con colores.

### Corregido
- **Ventana gigante al abrir algunas webs (Windows 365)**: ahora la página llena solo su pestaña y la ventana se queda como estaba. Ctrl+Mayús+F11 recupera el tamaño si hiciera falta.
- «Abrir con Drakode» para .txt, .pdf y otros tipos se registra en el instalador y al arrancar.
- Keepalive «No» en Ajustes mandaba igualmente un aviso cada 30 s.

## [1.6.1] - 2026-12-05

### Añadido
- **Borrar conexiones y carpetas desde el árbol**: clic derecho › «Borrar…» o tecla Supr en una conexión; clic derecho en una carpeta › «Borrar carpeta…» (con sus subcarpetas). Siempre pide confirmación. Las del árbol común no se pueden borrar (son de solo lectura).

## [1.6.0] - 2026-12-05

### Cambiado
- **Interfaz de una sola cabecera**: pestañas en la barra de título con «● usuario@ip:puerto», llave de Bitwarden y menú ⋯. Fuera la segunda fila de la terminal, la barra de comandos guardados, la barra de estado (queda fina solo en el editor), las migas y el texto de ayuda del árbol.
- Botones flotantes en la sesión (comandos guardados, buscar, dividir, pantalla completa); el escritorio remoto ya no tiene barra arriba.
- Árbol de conexiones: se esconde con Ctrl+B (también en la terminal) o con su icono y se recuerda; filtro único «Filtrar o usuario@ip»; IP a la derecha; raíl con Conexiones primero y Ajustes abajo.
- Nuevo logo en la app, el icono, el instalador y el README.
- Visor hexadecimal, F12, LSP, comparar carpetas, miniaturas y captura de página, escondidos por defecto (Ajustes › Avanzado).

### Añadido
- Árbol común del equipo (solo lectura, desde un archivo compartido) junto al personal.
- «Abrir varias…» en las carpetas del árbol, recordando lo marcado.
- Búsqueda global Ctrl+K en pestañas y conexiones.
- Exportar/importar toda la configuración (sin contraseñas, con copia previa).
- Informe de errores de un clic.

### Seguridad
- Bitwarden: ids de entrada validados, límite de tiempo en la CLI, comprobación del equipo en el árbol común.
- El árbol común no abre túneles remotos ni reenvía el agente SSH; importar configuración no cambia la ruta de la CLI «bw».

## [1.5.6] - 2026-12-04

### Corregido
- **Bitwarden: el desbloqueo se quedaba en bucle** (contraseña, código, contraseña, código…). La primera vez, Bitwarden ve Drakode como un dispositivo nuevo y manda un código al correo; cada intento volvía a iniciar sesión, llegaba otro código y el anterior dejaba de valer. Ahora el inicio de sesión se queda esperando, Drakode pide solo el código (sin volver a pedir la contraseña) y se lo pasa a Bitwarden. Vale igual para el código de dos pasos. Si el código es incorrecto o caduca, lo dice claro y basta con volver a pulsar «Desbloquear…». Después de esa primera vez solo se pide la contraseña maestra.

## [1.5.5] - 2026-12-04

### Añadido
- **Bitwarden: desbloquear y cargar Conexiones**. En Ajustes › Bitwarden se desbloquea la bóveda (correo + contraseña maestra, y código de dos pasos si la cuenta lo pide) durante 30 minutos. «Cargar conexiones…» crea el árbol **cliente › sede › equipo** a partir de las entradas «CLIENTE\SEDE > EQUIPO - USUARIO - PROTOCOLO», con la IP y el puerto de la propia entrada o de la guía «CLIENTE\CONEXIONES». Enseña lo que va a hacer antes de guardar y deja elegir entre sustituir todas las conexiones o añadir y actualizar. En cada conexión solo se guarda qué entrada usar, nunca la contraseña.
- **Contraseñas desde Bitwarden al conectar**: con la bóveda desbloqueada, SSH, escritorio remoto y web entran sin pedir la contraseña. Bloqueada o caducada, se pide a mano como siempre.

### Corregido
- El lector de la nota «CLIENTE\CONEXIONES» no veía las secciones con adornos (`━━━ 【VOZ】 ━━━`) y juntaba el último equipo de una sección con el primero de la siguiente.
- Al pegar la nota copiada desde PowerShell llegaba con caracteres raros («Ôöü», «├│», «ÒÇÉ»): ahora se repara sola (también «Ã³» de Windows-1252).
- «CLIENTE\CONEXIONES» en la casilla de nombre ya se reconoce como la guía del cliente.

## [1.5.4] - 2026-12-04

### Añadido
- **PDF en una pestaña**: se ven dentro de Drakode, con zoom (Ctrl + rueda, Ctrl++ / Ctrl+-, «Ancho») y el texto se puede seleccionar y copiar. Botón «Abrir con su programa» para lo demás.
- **Word, Excel, PowerPoint, imágenes, vídeos, zip…** se abren con su programa de Windows con **doble clic** en el explorador (un clic solo los selecciona). También en el clic derecho: «Abrir con su programa de Windows». Si un archivo ejecuta algo (.exe, .bat, .ps1…), pregunta antes.
- **PowerShell como administrador**: clic derecho en el icono de PowerShell, en la pestaña de PowerShell, en el menú «Nueva terminal» o en una carpeta del explorador. Se abre en una ventana aparte con el aviso de Windows (no puede ir dentro de Drakode, que no corre como administrador).
- Explorador: botón **«Cerrar carpeta»** a la vista, «Plegar esta carpeta y las de dentro» y «Plegar todas las carpetas» en el clic derecho, y «Abrir PowerShell aquí» / «Mostrar en el Explorador de Windows» en las carpetas.
- **Drakode en «Abrir con» de Windows** para .txt, .log, .cfg, .conf, .sh, .ini, .json, .xml, .yaml, .md, .csv, .ps1 y .py (Ajustes › General), con un botón para elegirlo como predeterminado.
- **Ajustes › Bitwarden (preparación)**: servidor (bitwarden.com, bitwarden.eu o uno propio como Vaultwarden), CLI «bw» (automática o a mano), botón «Comprobar» (versión, sesión, servidor y cuenta, sin pedir la contraseña maestra) y una prueba del lector de los nombres «CLIENTE\SEDE > EQUIPO - USUARIO - PROTOCOLO» y de la nota «CLIENTE\CONEXIONES». Drakode usa su propia sesión de «bw» y todavía no lee contraseñas.

### Cambiado
- **Tema oscuro negro puro**: fondo negro y paneles casi negros, con los colores Ayu Dark; con Mica también se ve oscuro.
- Los botones del explorador (actualizar, plegar, cerrar) se ven siempre; nuevo archivo, nueva carpeta y filtrar siguen apareciendo al pasar el ratón.

### Corregido
- Los botones «Abrir carpeta» (Ajustes, fragmentos, respaldos, informe de pruebas, descargas web) no hacían nada: Windows no dejaba abrir rutas desde la interfaz.
- Un archivo binario ya ofrece «Abrir con su programa» además de texto y hexadecimal.

## [1.5.3] - 2026-12-03

### Cambiado
- **Nuevo aspecto «islas»** (como la interfaz nueva de JetBrains): el panel lateral y la zona de trabajo son paneles redondeados que flotan sobre el fondo, con una barra de iconos fina a la izquierda y la barra de estado abajo. El tema oscuro usa los colores de **Ayu Dark** (Zed), también en la terminal y en el resaltado de su salida.
- **Una fila menos arriba**: los iconos van en la barra del título. Solo quedan los más usados (guardar, buscar, reemplazar, dividir, conexiones, ajustes y los propios de la pestaña); el resto está en el menú ☰. A la izquierda se ve el **cliente y la sede** de la conexión activa.

### Añadido
- **Menú de clic derecho propio en el editor**: deshacer, cortar/copiar/pegar, comentar, duplicar/borrar/mover/unir líneas, MAYÚSCULAS/minúsculas, insertar fecha y hora, convertir texto, buscar en las pestañas abiertas, ir a la línea, mostrar espacios, recargar e imprimir.
- Atajos tipo Notepad++: **Ctrl+L** borra la línea, **F3 / Mayús+F3** buscar siguiente/anterior, **Ctrl+U / Ctrl+Mayús+U** minúsculas/MAYÚSCULAS sobre la selección, **Ctrl+Alt+D** fecha y hora, **Ctrl+Alt+S** guardar todo, **Alt+J** seleccionar la siguiente igual (varios cursores), **Ctrl + rueda** tamaño de letra.
- Unir líneas, mostrar espacios y tabulaciones (con los espacios al final marcados), recargar a mano desde el disco o el servidor, buscar en todas las pestañas abiertas, imprimir solo el texto.
- «Guardar como» de un archivo del servidor deja elegir: en el servidor (otra ruta) o en este equipo.
- Aviso si un archivo abierto se borra o se mueve fuera de Drakode; botón «Quitar solo lectura» en archivos locales; los archivos del servidor sin permiso de escritura se abren como solo lectura.

### Corregido
- **Guardar en el servidor ya no puede dejar el archivo vacío o a medias** si se corta la conexión: se escribe un temporal, se comprueba y se cambia por el original de golpe (con sus permisos). Si no se puede, se escribe encima y se comprueba el tamaño.
- **Windows-1252**: antes de guardar avisa si hay caracteres que se perderían (→, ✓, emojis…) y ofrece guardar en UTF-8.
- MAYÚSCULAS/minúsculas cambiaban la línea entera en vez de la selección.
- Cambiar CRLF/LF o la codificación dejaba la pestaña «sin guardar» aunque se volviera a la opción original.
- Ctrl+S sin cambios ya no reescribe ni vuelve a subir el archivo; guardar un archivo de solo lectura ya no deja un temporal huérfano.
- Ctrl+/ comenta con «#» en SSH config y en texto plano.
- Esc ya no cierra el buscador cuando el editor lo necesita (autocompletar o varios cursores); el contador de resultados no recorre todo el archivo en cada tecla.
- Ctrl+Alt+D no abría la fecha (lo cogía «Comparar»).
- Pruebas automáticas: la prueba de la web no intentaba entrar con el usuario si la página dibujaba el formulario con JavaScript, y esa fila no salía en el CSV. Ahora siempre se prueba y se apunta como ok o fallo.
- Web en pestaña: «Entrar» y la entrada automática esperan hasta 15 s a que aparezca el formulario.

## [1.5.2] - 2026-12-02

### Añadido
- **Prueba de conexión** (Ajustes › Pruebas): IP, puerto, usuario y contraseña de los tres equipos de pruebas (Linux por SSH/SFTP, Windows por escritorio remoto y una web). «Conectar» comprueba que se llega a cada puerto y que el usuario entra, cada uno en verde o rojo. Se recuerdan IP, puerto y usuario; la contraseña no se guarda nunca.
- **Pruebas automáticas**, lanzadas a mano cuando los tres están en verde: abren las pestañas de verdad para ver cada paso. SSH (terminal, comandos, reconexión tras un corte, salto por bastión), SFTP (subir, bajar y sincronizar comprobando que llegan idénticos con SHA-256), escritorio remoto (se ve el escritorio, reconectar; captura si falla) y web (carga y entrada con el usuario; captura si falla). Informe CSV para Excel (separador «;», UTF-8 con BOM) en `Documentos\Drakode\pruebas`, sin contraseñas.

## [1.5.1] - 2026-12-01

### Corregido
- Escritorio remoto en pestaña: se quedaba en «Conectando…» aunque la sesión ya estaba abierta (el aviso de conexión llegaba antes de que la pestaña supiera su número). Lo mismo podía pasar con la web en pestaña.

## [1.5.0] - 2026-12-01

### Añadido
- **Terminal coloreada** como MobaXterm (títulos, etiquetas, IPs, errores y el comando tecleado), sin tocar programas que ya usan colores. Páginas `--More--` de MX-ONE pasadas solas (ajustable). Reconexión automática que recupera la pestaña (2 s, 5 s, 10 s…).
- **IDE**: ShellCheck en scripts, plegar bloques, formatear al guardar (JSON, YAML, XML, shfmt, ruff), ruta de migas con menús de carpetas y funciones, LSP con errores en vivo y autocompletado (bash, Python, Rust). Las herramientas se descargan a `%APPDATA%\Drakode\herramientas` cuando se piden.
- **Comparar dos carpetas** (de este equipo o de cualquier servidor) y **visor hexadecimal** por trozos.
- **SSH**: el panel izquierdo de Archivos puede ser otro servidor (copiar servidor ↔ servidor), permisos con casillas (chmod, también recursivo), agente SSH de Windows o Pageant con reenvío (`ssh -A`), gestor de huellas en Ajustes con aviso claro si cambia, cadena de bastiones visible en la conexión.
- **Escritorio remoto en una pestaña** con IronRDP (sin mstsc): resolución dinámica al redimensionar, escala HiDPI, portapapeles de texto en los dos sentidos, botón Ctrl+Alt+Supr, miniaturas de todas las sesiones, pantalla completa en uno o en todos los monitores, reconexión automática y certificado recordado por equipo. mstsc sigue disponible en Ajustes y en el menú contextual.
- **Webs en una pestaña** por el SSH del cliente: cookies separadas por cliente, certificado autofirmado recordado por equipo, descargas y capturas en la carpeta del cliente, aviso si la web deja de responder, F12 y «Entrar» con el usuario guardado (la contraseña solo en memoria). Enlaces web en la carpeta de cada cliente del árbol.

### Corregido
- En el editor no se veía la selección de texto (ni en claro ni en oscuro).

## [1.4.0] - 2026-11-30

### Añadido
- **Actualización automática**: al arrancar se mira si hay versión nueva en GitHub Releases; si la hay, se pregunta, se descarga, se comprueba su firma y se instala. Se puede desactivar o buscar a mano en Ajustes › Acerca de. En modo portable solo avisa y abre la página de descargas.
- **Cola de transferencias con pausa, reanudar y reintentar**: sigue donde se quedó (salta lo que ya está entero y continúa el archivo a medias). Muestra archivos hechos/total y velocidad.
- **Sincronizar carpetas** este equipo ↔ servidor (estilo WinSCP) con vista previa: nuevo, más reciente o con otro tamaño; opción de borrar lo que sobra en el destino; patrones para dejar fuera. Botón en Archivos y <kbd>Ctrl</kbd>+<kbd>Mayús</kbd>+<kbd>S</kbd>.
- **Importar de Remote Desktop Manager** (`.rdm` / `.xml` exportado): SSH, RDP, web y credenciales con su árbol de carpetas, vista previa antes de importar y sin contraseñas.
- **Conexión rápida**: `usuario@ip:puerto` (o un `ssh -p … usuario@ip` pegado) en el panel de conexiones conecta y abre la terminal sin guardar; luego se puede guardar con clic derecho. <kbd>Ctrl</kbd>+<kbd>Mayús</kbd>+<kbd>K</kbd> lleva el cursor ahí.
- **Web de un equipo por el túnel del cliente**: «Abrir una web por esta conexión…» y «Web del equipo» en las conexiones SSH; Drakode abre el túnel y la dirección en el navegador.
- **Protección en producción**: casilla «Equipo en producción». La terminal pide confirmación antes de mandar comandos peligrosos (`reboot`, `rm`, `kill`, `systemctl stop`…), también al pegar o con los comandos guardados; la pestaña y la conexión se marcan PROD. Lista editable en Ajustes › Conexiones.
- **Copia de configuración** de un clic (y de toda una carpeta del árbol): baja los archivos clave y guarda la salida de comandos en `Documentos\Drakode\copias\<cliente>\<equipo>\<fecha_hora>\` con un `resumen.txt`. Listas por tipo de equipo en Ajustes › Conexiones.

### Cambiado
- Los tipos de TypeScript de la interfaz se generan desde Rust (`ts-rs`, en `src/bindings`); la CI falla si no están al día.
- `workspace.ts` y `logview.ts` divididos en módulos (`tabs.ts`, `group.ts`, `editorext.ts`, `logshared.ts`, `logfollow.ts`); `app.ts` solo guarda las piezas principales y lo demás pasa a `chrome.ts`.
- La CI ejecuta las pruebas SFTP reales (conexión, contraseña, clave con frase de paso, transferencias con pausa, sincronización y copia de configuración) contra un servidor OpenSSH de prueba.

### Corregido
- El panel «Este equipo» de Archivos salía vacío hasta navegar.
- Un archivo del servidor sin saltos de línea (p. ej. recién creado) se guardaba con CRLF; ahora con LF (salvo `.ps1`, `.bat`, `.cmd`).
- El panel «Este equipo» ya no enseña las carpetas de compatibilidad de Windows («Datos de programa», «Mis documentos»…) salvo con «Mostrar archivos ocultos».

### Seguridad
- El registro de sesión no guarda lo que se teclea tras una petición de contraseña (`Password:`, `[sudo] password for…:`, `Enter passphrase…:`, `Contraseña:`); queda `[oculto]`.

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

[Sin publicar]: https://github.com/dvdrako-spec/Drakode/compare/v1.5.1...HEAD
[1.5.1]: https://github.com/dvdrako-spec/Drakode/releases/tag/v1.5.1
[1.5.0]: https://github.com/dvdrako-spec/Drakode/releases/tag/v1.5.0
[1.4.0]: https://github.com/dvdrako-spec/Drakode/releases/tag/v1.4.0
[1.3.1]: https://github.com/dvdrako-spec/Drakode/releases/tag/v1.3.1
[1.3.0]: https://github.com/dvdrako-spec/Drakode/releases/tag/v1.3.0
