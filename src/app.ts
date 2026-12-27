// Las cuatro piezas principales de la ventana, para los módulos que las
// necesitan. Se rellenan una sola vez al arrancar (main.ts › initApp); si
// algo las pide antes, el error lo dice claro en vez de fallar con «undefined».
// Lo demás que antes colgaba de aquí (modo, título, refrescar la ventana,
// tiempos de arranque) vive en chrome.ts.
import type { Workspace } from "./workspace";
import type { Sidebar } from "./sidebar";
import type { RemoteView } from "./remote";
import type { Toolbar } from "./toolbar";

interface Parts {
  ws: Workspace;
  sidebar: Sidebar;
  remote: RemoteView;
  toolbar: Toolbar;
}

let parts: Parts | null = null;

export function initApp(p: Parts) {
  if (parts) throw new Error("initApp: Drakode ya estaba iniciado");
  parts = p;
}

function get<K extends keyof Parts>(k: K): Parts[K] {
  if (!parts) throw new Error(`Drakode aún no ha terminado de arrancar (se pidió «${k}»)`);
  return parts[k];
}

export const app = {
  /** Falso mientras se montan las piezas: aún no hay pestañas ni conexiones que mirar. */
  get ready() {
    return !!parts;
  },
  get ws() {
    return get("ws");
  },
  get sidebar() {
    return get("sidebar");
  },
  get remote() {
    return get("remote");
  },
  get toolbar() {
    return get("toolbar");
  },
};
