// 1.8: historial de comandos POR CLIENTE, buscable.
// Cada Intro en una terminal SSH guarda la línea escrita en el historial del
// cliente (la carpeta raíz de la conexión en el árbol), con el equipo y la
// hora. Las contraseñas no llegan aquí: no se ven en pantalla al escribirlas
// (y Ctrl+Mayús+P las manda por otro camino). Las líneas que empiezan por un
// espacio no se guardan (como en bash).
// Ctrl+Mayús+H en la terminal (o clic derecho) abre la búsqueda: Intro escribe
// el comando en la terminal sin ejecutarlo; Mayús+Intro lo ejecuta.
import { api, Conn } from "./api";
import { h, clear } from "./util";

export interface CmdEntry {
  cmd: string;
  /** Nombre del equipo donde se escribió. */
  host: string;
  at: number;
}

type Store = Record<string, CmdEntry[]>;

const STORE = "historial-comandos";
const MAX_PER_CLIENT = 3000;
let data: Store | null = null;
let saveTimer = 0;

/** Cliente de una conexión: carpeta raíz del árbol (o el nombre si no tiene). */
export function clientKey(c: Conn): string {
  return (c.group || "").split("/")[0].trim() || c.name || c.host;
}

async function load(): Promise<Store> {
  if (data) return data;
  const s = await api.loadStore<Store>(STORE).catch(() => null);
  data = s && typeof s === "object" && !Array.isArray(s) ? s : {};
  return data;
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(flushHistory, 1500);
}

/** Guarda ya lo pendiente (al cerrar Drakode). */
export async function flushHistory() {
  if (!saveTimer) return;
  clearTimeout(saveTimer);
  saveTimer = 0;
  if (data) await api.saveStore(STORE, data).catch(() => {});
}

export async function record(c: Conn, line: string) {
  if (!line.trim() || line.startsWith(" ") || line.length > 2000) return;
  const cmd = line.trim();
  const d = await load();
  const key = clientKey(c);
  const list = (d[key] ||= []);
  // Sin repetidos: el mismo comando sube arriba.
  const i = list.findIndex((e) => e.cmd === cmd && e.host === c.name);
  if (i >= 0) list.splice(i, 1);
  list.unshift({ cmd, host: c.name, at: Date.now() });
  if (list.length > MAX_PER_CLIENT) list.length = MAX_PER_CLIENT;
  scheduleSave();
}

export async function forget(client: string) {
  const d = await load();
  delete d[client];
  scheduleSave();
}

/** 2.3: el cliente cambia de nombre de carpeta: su historial va con él. */
export async function renameClients(to: (client: string) => string) {
  const d = await load();
  let changed = false;
  for (const old of Object.keys(d)) {
    const now = to(old);
    if (now === old) continue;
    d[now] = [...(d[now] || []), ...d[old]].sort((a, b) => b.at - a.at).slice(0, MAX_PER_CLIENT);
    delete d[old];
    changed = true;
  }
  if (changed) scheduleSave();
}

function when(at: number): string {
  const d = new Date(at);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" }) : d.toLocaleDateString("es-ES", { day: "2-digit", month: "2-digit" });
}

/**
 * Búsqueda en el historial del cliente de `c` (todas las palabras, en
 * cualquier orden). `use(cmd, run)` escribe el comando en la terminal.
 */
export async function openHistory(c: Conn, use: (cmd: string, run: boolean) => void) {
  const d = await load();
  const client = clientKey(c);
  let onlyHere = false;
  const input = h("input", { placeholder: `Buscar en los comandos de ${client}`, spellcheck: false }) as HTMLInputElement;
  const list = h("div.ql", { role: "listbox" });
  const scope = h("button.btn.small", { onclick: () => { onlyHere = !onlyHere; render(); input.focus(); } });
  const box = h("div.qo", { role: "dialog", "aria-label": `Historial de comandos de ${client}` },
    h("div.qi", null, input, scope),
    list,
    h("div.qf", null, h("span", null, h("b", null, "Intro"), " escribir"), h("span", null, h("b", null, "Mayús Intro"), " ejecutar"), h("span", null, h("b", null, "Esc"), " cerrar")));
  const scrim = h("div.qo-scrim", null, box);
  let rows: CmdEntry[] = [];
  let active = 0;
  const close = () => {
    scrim.remove();
    document.removeEventListener("keydown", onKey, true);
  };
  const pick = (e: CmdEntry | undefined, run: boolean) => {
    if (!e) return;
    close();
    use(e.cmd, run);
  };
  function render() {
    scope.textContent = onlyHere ? `Solo ${c.name}` : `Todo ${client}`;
    const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
    rows = (d[client] || []).filter((e) => (!onlyHere || e.host === c.name) && words.every((w) => e.cmd.toLowerCase().includes(w) || e.host.toLowerCase().includes(w))).slice(0, 200);
    active = Math.min(active, Math.max(0, rows.length - 1));
    clear(list);
    if (!rows.length) {
      list.append(h("div.qsec", null, (d[client] || []).length ? "Nada coincide" : `Aún no hay comandos guardados de ${client}`));
      return;
    }
    rows.forEach((e, i) => {
      list.append(h(`button.qrow${i === active ? ".active" : ""}`, { onclick: (ev: MouseEvent) => pick(e, ev.shiftKey), title: e.cmd },
        h("span.mono", { style: { flexGrow: "1", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, e.cmd),
        h("span.qm", { style: { fontSize: "11.5px", flex: "none" } }, `${e.host} · ${when(e.at)}`)));
    });
    list.querySelector(".active")?.scrollIntoView({ block: "nearest" });
  }
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") close();
    else if (e.key === "ArrowDown") { active = Math.min(rows.length - 1, active + 1); render(); }
    else if (e.key === "ArrowUp") { active = Math.max(0, active - 1); render(); }
    else if (e.key === "Enter") pick(rows[active], e.shiftKey);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  input.addEventListener("input", () => { active = 0; render(); });
  scrim.addEventListener("mousedown", (e) => { if (e.target === scrim) close(); });
  document.addEventListener("keydown", onKey, true);
  document.body.appendChild(scrim);
  render();
  input.focus();
}

/** 2.3: los últimos comandos de un equipo, del más viejo al más nuevo (inicio). */
export async function lastCommands(c: Conn, n: number): Promise<string[]> {
  const d = await load();
  return (d[clientKey(c)] || []).filter((e) => e.host === c.name).slice(0, n).map((e) => e.cmd).reverse();
}

/** Los últimos comandos de un equipo, el más nuevo primero. */
export async function recentOf(c: Conn, n: number): Promise<CmdEntry[]> {
  const d = await load();
  return (d[clientKey(c)] || []).filter((e) => e.host === c.name).slice(0, n);
}

/** 2.2: comandos del cliente escritos desde `at` (más nuevos primero). */
export async function since(client: string, at: number): Promise<CmdEntry[]> {
  const d = await load();
  return (d[client] || []).filter((e) => e.at >= at);
}
