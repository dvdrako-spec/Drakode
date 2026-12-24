// 2.5: las líneas y los textos marcados con color siguen ahí al volver a abrir
// el archivo o el registro. De cada línea solo se guarda su número, el color y
// una huella corta (no el texto): si la línea ha cambiado, no se pinta.
import { api } from "./api";
import { lineHash, placeLines, SavedLine } from "./colorplace";

export type { SavedLine };
export { lineHash, placeLines };
export interface SavedColors { at: number; lines: SavedLine[]; words: [number, string][] }

const STORE = "colores";
const MAX_FILES = 300;
const MAX_LINES = 5000;
let data: Promise<Record<string, SavedColors>> | null = null;
const load = (): Promise<Record<string, SavedColors>> => (data ||= api.loadStore<Record<string, SavedColors>>(STORE).then((d) => (d && typeof d === "object" ? d : {})).catch((): Record<string, SavedColors> => ({})));

export const colorKey = (path: string, connId = "") => (connId ? `${connId}:${path}` : path.toLowerCase());

export async function savedColors(key: string): Promise<SavedColors | null> {
  const s = (await load())[key];
  return s && Array.isArray(s.lines) && Array.isArray(s.words) ? s : null;
}

const timers = new Map<string, number>();
/** Guarda en un momento (al marcar varias seguidas, una vez). `make` da lo que hay entonces. */
export function keepColors(key: string, make: () => Omit<SavedColors, "at">) {
  clearTimeout(timers.get(key));
  timers.set(key, window.setTimeout(async () => {
    timers.delete(key);
    const now = make();
    const d = await load();
    if (now.lines.length || now.words.length) d[key] = { at: Date.now(), lines: now.lines.slice(0, MAX_LINES), words: now.words };
    else if (d[key]) delete d[key];
    else return;
    const old = Object.keys(d).sort((a, b) => d[b].at - d[a].at).slice(MAX_FILES);
    for (const k of old) delete d[k];
    await api.saveStore(STORE, d).catch(() => {});
  }, 500));
}
