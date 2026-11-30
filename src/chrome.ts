// La ventana alrededor de las pestañas: cambiar a la vista de archivos,
// refrescar barra de herramientas/título/barra lateral y los tiempos de
// arranque. main.ts registra cómo se hace cada cosa; el resto solo llama.

type Mode = "editor" | "remote";

let modeImpl: (m: Mode) => void = () => {};
const refreshers: (() => void)[] = [];
let startup: null | { total: number; ui: number } = null;

/** «remote» abre la pestaña de archivos; «editor» vuelve a la última que no sea esa. */
export function setMode(m: Mode) {
  modeImpl(m);
}

export function onSetMode(fn: (m: Mode) => void) {
  modeImpl = fn;
}

/** Vuelve a pintar barra de herramientas, título y barra lateral. */
export function refreshChrome() {
  refreshers.forEach((f) => f());
}

export function onRefreshChrome(fn: () => void) {
  refreshers.push(fn);
}

/** Tiempos de arranque en ms: desde que arranca el proceso y desde que carga la interfaz. */
export function startupTimes() {
  return startup;
}

export function setStartupTimes(t: { total: number; ui: number }) {
  startup = t;
}
