// 1.7: tras arrancar la ventana principal:
// - «Novedades» (3 líneas) la primera vez que se abre una versión nueva.
// - Asistente de primera ejecución (sin conexiones): árbol común, Bitwarden y
//   primera conexión, con una ayuda corta de atajos.
// - Sincronizar con la carpeta compartida (si está configurada).
import { api } from "./api";
import { app } from "./app";
import { settings, update } from "./settings";
import { modal } from "./ui";
import { h } from "./util";

/** Tres líneas por versión: lo que más se nota. */
const NOTES: Record<string, string[]> = {
  "2.9.0": [
    "Aspecto nuevo en toda la app: letra Atkinson, más fácil de leer, esquinas rectas, menús con los atajos en teclas, avisos más claros y la pestaña abierta unida a su sesión.",
    "Página del cliente: vista «Armario», con cada equipo y su piloto. Los pilotos salen también en Inicio, en el árbol y al conectar.",
    "Archivos: barra que compara tamaños, ruta que se puede pulsar por partes y miniaturas grandes. Markdown se lee como una hoja y Ctrl+K enseña los datos del equipo.",
  ],
  "2.8.0": [
    "Muchos fallos corregidos: escribiendo rápido ya no se cambian letras de orden, dividir la ventana arrastrando no deja los atajos sin funcionar, y el teclado vuelve solo a la sesión.",
    "Aspecto y árbol nuevos. Archivos enseña la carpeta de la terminal, y un clic en Fragmentos escribe el comando en ella sin ejecutarlo.",
    "La isla avisa si otra sesión espera respuesta, si termina un comando largo o si algo se corta. PC-Regen de una MX-ONE con un botón, aún sin probar en una centralita real.",
  ],
  "2.7.1": [
    "Trazas: el botón «Avanzado» enseña la captura trama a trama, con filtro, desglose, bytes y la gráfica del audio. Con las llamadas en G.711 también puedes escuchar a cada lado.",
    "Trazas dice mejor por qué no contesta un equipo, y «Comprobar por SSH» lo prueba desde el servidor con un ping y una pregunta SIP.",
    "Arrastra una pestaña fuera de la ventana para separarla, o encima de otra ventana de Drakode para juntarla. El filtro de archivos entiende *.pcap.",
  ],
  "2.7.0": [
    "Trazas: abre una captura de Wireshark o tcpdump (o búscala con Ctrl+K, «traza») y verás qué falla en cada llamada SIP, con qué paquetes y qué revisar. Es la primera entrega: contrasta lo que diga antes de darlo por bueno.",
    "Barra de arriba más limpia: los menús salen del logo, «Presentar» está en ⋯ y las pestañas se encogen para caber. El número junto al «+» abre la lista de pestañas por cliente.",
  ],
  "2.6.0": [
    "La isla: una pieza negra en la barra de arriba que cambia de forma con lo que pasa. Enseña los pasos al conectar, lo que sube o baja, Bitwarden, los avisos y si se corta una sesión de otra pestaña.",
    "Tócala y verás tus sesiones, lo que está en marcha y los últimos avisos. Si prefieres que no se mueva, quita los efectos en Ajustes › General.",
  ],
  "2.5.0": [
    "Escritorio remoto: copia y pega archivos e imágenes, oye el sonido, copia texto de la pantalla y escribe como teclado donde no se puede pegar. Y consultas SQL de solo lectura con clic derecho en un servidor Windows.",
    "Servidores: abre archivos como administrador, mira qué llena el disco, reinicia y vuelve a entrar solo, y cambia una contraseña caducada guardándola en tu Bitwarden. En el menú ⋯ de la terminal, «Avísame».",
    "La bóveda de la empresa sale en «Equipo» (Ajustes › Bitwarden). Ctrl+Tab enseña miniaturas, Ctrl+Mayús+A todas las sesiones y Ctrl+Alt+K trae Drakode desde cualquier programa.",
  ],
  "2.4.0": [
    "Usuario y contraseña se piden en la propia pestaña, y se pueden guardar en tu Bitwarden personal. Si no llega directo, Drakode busca otro camino o espera a que el equipo responda.",
    "Diseño más sobrio: el árbol se aparta al conectar y vuelve por el borde izquierdo. Los túneles tienen página propia (menú ⋯) y dicen si de verdad llegan.",
  ],
  "2.3.1": [
    "Efectos nuevos con tu logo y el color del cliente al arrancar, conectar, cambiar de cliente, desbloquear Bitwarden y terminar una subida. Se quitan en Ajustes › General.",
    "Terminal seguida, sin horas entre comandos: Ctrl+F filtra las líneas y ⋯ pasa la salida al editor. En el editor, buscar no distingue tildes y Ctrl+1 a Ctrl+8 marcan líneas con color.",
    "Guardar, subir y sincronizar no dejan nunca un archivo a medias, y los ajustes avisan si no se pueden guardar. El icono nuevo destaca en la barra de tareas.",
  ],
  "2.3.0": [
    "Bitwarden carga muchas más conexiones (también saca la IP de las notas) y «No se cargan» dice qué corregir. Las VPN y las claves de dentro de los servidores salen en la página del cliente.",
    "Ctrl K entiende «mxone de cliente ejemplo». Para añadir una conexión basta con pegar una IP o una web, y un clic en ella enseña su ficha con IP, usuario y contraseña.",
    "Diseño nuevo con el color del cliente, terminal por bloques y F9 para presentar. En Markdown ya se puede mover la separación entre código y vista previa.",
  ],
  "2.2.0": [
    "Página de cada cliente en su propia pestaña (clic en el nombre del cliente en el árbol): equipos, VPN, guía y «Comprobar todos».",
    "Iconos de color por tipo de conexión, borde del color del cliente y pestañas con miniatura, progreso de SFTP y «Deshacer» al cerrar.",
    "Explorador de archivos arreglado, informe de intervención al terminar con un cliente y «Abrir la web de gestión» en el clic derecho.",
  ],
  "2.1.0": [
    "Logo nuevo, pantalla de inicio con tus recientes y comandos de la terminal coloreados por partes. F1 enseña todos los atajos.",
    "Editor al estilo Notepad++: marcadores, marcar con colores, macros, fin de línea, hash, Base64 y unos 95 lenguajes con colores.",
    "Clic derecho en la pestaña SSH: Archivos y Túneles. «Preguntar a la IA» copia el error sin datos del cliente, y hay modo demo para vídeos.",
  ],
  "1.9.1": [
    "Nueva auditoría completa con nota: Ajustes › Pruebas › «Auditoría completa». Prueba sola el editor frente a Notepad++, las pestañas, la ventana grande y pequeña, la terminal, copiar y pegar y PowerShell.",
    "Deja un informe con nota sobre 100 y la lista de lo que falla o falta en Documentos\\Drakode\\pruebas.",
    "No cambia nada más: los arreglos irán en la siguiente versión.",
  ],
  "1.9.0": [
    "Nuevo aspecto tipo WebStorm: paneles redondeados, nombres en formato título e iconos por tipo de equipo con su estado (verde, rojo, gris). Pasa el ratón por una conexión para ver su ficha.",
    "Archivos (SFTP) renovado: ordenar por columnas, filtro, vista previa, aviso si ya existe, comprimir en el servidor, propiedades y sigue a la carpeta de la terminal.",
    "Copiar y pegar más fiable. Ctrl+clic en una IP o una ruta de la terminal; avisos con campana y tareas en segundo plano en la barra de arriba.",
  ],
  "1.8.0": [
    "Si falla el escritorio integrado, dice por qué y abre mstsc en grande en tu monitor. Bitwarden viene incluido y se desbloquea sin bloquear la app.",
    "Botón Captura (cámara) en terminal, escritorio y web; soltar un archivo en la terminal lo sube a la carpeta actual; Ctrl+Tab salta entre pestañas del mismo cliente.",
    "Ctrl+Mayús+H en la terminal: historial de comandos del cliente. El comando se colorea mientras escribes y las webs ya no tapan los menús.",
  ],
  "1.7.0": [
    "Bitwarden más claro: la llave cambia de color, dice por qué pide una contraseña y funciona sin internet con la copia local.",
    "Ctrl+Mayús+P escribe la contraseña en el terminal; clic derecho en una conexión › Copiar contraseña (se borra a los 30 s).",
    "Pestañas: se restauran al abrir, se pueden sacar a otra ventana y llevan el color del cliente. Papelera y grabación de sesiones.",
  ],
};

export async function afterStart() {
  const version = await api.version().catch(() => "");
  const first = !app.remote.conns.some((c) => !c.shared) && !settings.welcomeDone;
  if (first) {
    if (version) update({ lastVersion: version });
    showWelcome();
  } else if (version && settings.lastVersion !== version) {
    const notes = NOTES[version];
    update({ lastVersion: version });
    if (notes) showNews(version, notes);
  }
  import("./foldersync").then((m) => m.startFolderSync()).catch(() => {});
}

function showNews(version: string, notes: string[]) {
  const d = h("div.dialog.small.news", { role: "dialog", "aria-label": "Novedades" },
    h("h2", null, `Novedades de Drakode ${version}`),
    h("ul.news-list", null, ...notes.map((n) => h("li", null, n))),
    h("div.buttons", null,
      h("button.btn", { onclick: () => { close(); showHelp(); } }, "Ayuda rápida"),
      h("button.btn", { onclick: () => { close(); import("./guiapruebas").then((m) => m.openGuide()); } }, "Qué probar"),
      h("span.grow"),
      h("button.btn.primary", { onclick: () => close() }, "Entendido")));
  const close = modal(d, () => close());
}

/** Asistente de la primera vez. */
export function showWelcome() {
  const step = (n: string, title: string, text: string, btn: string, fn: () => void) =>
    h("div.wiz-step", null,
      h("div.wiz-n", null, n),
      h("div.grow", null, h("b", null, title), h("div.muted", null, text)),
      h("button.btn.small", { onclick: () => { close(); fn(); } }, btn));
  const d = h("div.dialog.wizard", { role: "dialog", "aria-label": "Primeros pasos" },
    h("h2", null, "Primeros pasos con Drakode"),
    h("p.muted", null, "Tres pasos y listo. Puedes saltarlos y volver aquí desde el menú ⋯ › Primeros pasos."),
    step("1", "Árbol común del equipo", "Si tu equipo tiene un archivo de conexiones compartido, elígelo: lo verás arriba, en solo lectura.", "Elegir…",
      () => import("./settingsview").then((m) => m.openSettings("conexiones"))),
    step("2", "Conectar Bitwarden", "Drakode pedirá las contraseñas a Bitwarden al conectar. Nunca las guarda.", "Desbloquear…",
      () => import("./bwkey").then((m) => m.unlock())),
    step("3", "Primera conexión", "SSH, escritorio remoto o web. También puedes escribir usuario@ip en el buscador de Conexiones.", "Nueva conexión…",
      () => app.remote.editConnection()),
    h("div.buttons", null,
      h("button.btn", { onclick: () => { close(); showHelp(); } }, "Ayuda rápida"),
      h("button.btn", { onclick: () => { close(); import("./guiapruebas").then((m) => m.openGuide()); } }, "Qué probar"),
      h("span.grow"),
      h("button.btn", { onclick: () => { update({ welcomeDone: true }); close(); } }, "No volver a enseñar"),
      h("button.btn.primary", { onclick: () => close() }, "Ahora no")));
  const close = modal(d, () => close());
}

const KEYS: [string, string][] = [
  ["Ctrl+K", "Buscar una conexión o una pestaña abierta (o escribir usuario@ip)"],
  ["Ctrl+B", "Esconder o enseñar el árbol de Conexiones"],
  ["Doble clic", "Abrir la conexión (terminal, escritorio remoto o web)"],
  ["Clic derecho", "Más opciones: copiar usuario o contraseña, duplicar, papelera…"],
  ["Ctrl+Mayús+P", "En el terminal: escribir la contraseña de la conexión (su, sudo, MX-ONE)"],
  ["Ctrl+E", "Archivos (SFTP) de la conexión"],
  ["Ctrl+Mayús+D", "Otra terminal con la misma conexión"],
  ["Ctrl+Mayús+T", "Volver a abrir la última pestaña cerrada"],
  ["F11", "Pantalla completa · Ctrl+Mayús+F11 recupera el tamaño de la ventana"],
  ["Llave", "Verde: Bitwarden listo · Ámbar: sin internet, usa la copia local · Rojo: bloqueado"],
];

/** Ayuda corta: los atajos que más se usan. */
export function showHelp() {
  const d = h("div.dialog.help", { role: "dialog", "aria-label": "Ayuda rápida" },
    h("h2", null, "Ayuda rápida"),
    h("div.help-keys", null, ...KEYS.map(([k, t]) => h("div.help-row", null, h("kbd", null, k), h("span", null, t)))),
    h("div.buttons", null, h("span.grow"), h("button.btn.primary", { onclick: () => close() }, "Cerrar")));
  const close = modal(d, () => close());
}
