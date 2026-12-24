// 2.1: F1 abre la hoja de atajos completa, por secciones y con buscador.
import { modal } from "./ui";
import { h } from "./util";

const SHEET: [string, [string, string][]][] = [
  ["General", [
    ["Ctrl+K", "Buscar conexión, pestaña o IP (o escribir usuario@ip para conectar)"],
    ["Ctrl+Alt+K", "Desde cualquier programa: traer Drakode y buscar (se cambia en Ajustes › General)"],
    ["Ctrl+B", "Esconder o enseñar el árbol de Conexiones"],
    ["Ctrl+E", "Cambiar entre Archivos (SFTP) y el editor"],
    ["Ctrl+,", "Ajustes"],
    ["F1", "Esta hoja de atajos"],
    ["F9", "Presentar: letra grande, datos ficticios, foco, lupa, lápiz y telón (F9 otra vez: terminar)"],
    ["F11", "Pantalla completa (doble clic en la pestaña: modo enfoque)"],
    ["Ctrl+Mayús+F11", "Recuperar el tamaño de la ventana"],
    ["Ctrl+ + / − / 0", "Letra más grande, más pequeña o normal (en la terminal, la de la terminal)"],
  ]],
  ["Pestañas", [
    ["Ctrl+Mayús+A", "Ver todas las sesiones abiertas a la vez, por cliente"],
    ["Ctrl+Tab", "Siguiente pestaña (Mayús: anterior). Con Ctrl mantenido, en miniatura; ↓ pasa a otro cliente"],
    ["Ctrl+RePág / AvPág", "Pestaña anterior o siguiente del mismo cliente"],
    ["Ctrl+W", "Cerrar la pestaña (en la terminal: Ctrl+Mayús+W)"],
    ["Ctrl+Mayús+T", "Volver a abrir la última pestaña cerrada"],
    ["Ctrl+Mayús+G", "Plegar o desplegar los grupos de clientes"],
    ["Ctrl+\\", "Dividir el editor en dos"],
  ]],
  ["Terminal", [
    ["Clic en un comando", "Destacarlo con su salida (↑ y ↓ cambian de comando, Esc vuelve)"],
    ["Ctrl+Mayús+D", "Otra terminal con la misma conexión"],
    ["Ctrl+Alt+T", "Terminal local (PowerShell)"],
    ["Ctrl+Mayús+P", "Escribir la contraseña de la conexión (su, sudo, MX-ONE)"],
    ["Ctrl+F", "Buscar en la terminal; «Filtrar» deja solo esas líneas (clic en una: ir a ella)"],
    ["Doble clic", "Seleccionar una palabra o IP y marcar las demás veces que sale"],
    ["Ctrl+Mayús+K", "Buscar conexión desde la terminal"],
    ["Ctrl+clic", "Abrir la IP o la ruta que hay bajo el ratón"],
  ]],
  ["Editor", [
    ["Ctrl+N / O / S", "Nuevo, abrir, guardar (Ctrl+Mayús+S: guardar como)"],
    ["Ctrl+Alt+S", "Guardar todo"],
    ["Ctrl+P", "Abrir un archivo por su nombre"],
    ["Ctrl+F / Ctrl+H", "Buscar / reemplazar (↑ y ↓: búsquedas anteriores)"],
    ["F3", "Siguiente coincidencia (Mayús+F3: anterior)"],
    ["Ctrl+G", "Ir a la línea"],
    ["Ctrl+D", "Comparar con otro archivo o con el portapapeles"],
    ["Ctrl+J", "Panel de salida"],
    ["Ctrl+Q", "Comentar o descomentar"],
    ["Ctrl+Mayús+L", "Borrar la línea"],
    ["Ctrl+Mayús+↑ / ↓", "Subir o bajar la línea"],
    ["Ctrl+1 … 8", "Marcar las líneas seleccionadas con un color (otra vez: quitarlo)"],
    ["Ctrl+9", "Ver solo las líneas marcadas (Ctrl+9 o Esc: ver todo)"],
    ["Ctrl+F2", "Poner o quitar marcador (F2 / Mayús+F2: ir al siguiente o anterior)"],
    ["Ctrl+Mayús+R", "Grabar o parar la macro (Ctrl+Mayús+P: reproducirla)"],
    ["Mayús+Alt+F", "Dar formato al documento"],
    ["Alt+Z", "Ajustar líneas largas"],
    ["F5", "Ejecutar el script (Mayús+F5: parar)"],
  ]],
  ["Escritorio remoto", [
    ["Ctrl+Tab", "Cambiar de pestaña sin salir del escritorio"],
    ["Ctrl+Mayús+W", "Cerrar el escritorio remoto"],
    ["F11", "Pantalla completa"],
  ]],
];

let open = false;

export function showShortcuts() {
  if (open) return;
  open = true;
  const search = h("input.side-filter", { placeholder: "Buscar un atajo…", "aria-label": "Buscar un atajo", spellcheck: false }) as HTMLInputElement;
  const body = h("div.sheet-body");
  const render = () => {
    const q = search.value.trim().toLowerCase();
    body.replaceChildren();
    for (const [title, rows] of SHEET) {
      const hits = rows.filter(([k, t]) => !q || `${k} ${t} ${title}`.toLowerCase().includes(q));
      if (!hits.length) continue;
      body.appendChild(h("section.sheet-sec", null, h("h3", null, title),
        ...hits.map(([k, t]) => h("div.help-row", null, h("kbd", null, k), h("span", null, t)))));
    }
    if (!body.childElementCount) body.appendChild(h("div.side-note", null, "Ningún atajo con ese texto"));
  };
  search.addEventListener("input", render);
  render();
  const d = h("div.dialog.help.keysheet", { role: "dialog", "aria-label": "Atajos de teclado" },
    h("h2", null, "Atajos de teclado"), search, body,
    h("div.buttons", null, h("span.grow"), h("button.btn.primary", { onclick: () => close() }, "Cerrar")));
  const close0 = modal(d, () => close());
  const close = () => { open = false; close0(); };
  setTimeout(() => search.focus(), 0);
}
