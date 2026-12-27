// 1.9: estado de cada conexión para el árbol: conectada (verde), falló la
// última vez (rojo) o no se ha abierto nunca (gris). La última vez que se
// abrió se guarda en los ajustes; los fallos solo duran mientras Drakode está abierto.
import { settings, update } from "./settings";

const failed = new Map<string, string>();
const listeners: (() => void)[] = [];
let timer: number | undefined;

/** Repinta el punto de estado (árbol y ficha de cliente): algo se ha conectado o cerrado. */
export function changed() {
  clearTimeout(timer);
  timer = window.setTimeout(() => listeners.forEach((f) => f()), 120);
}

export function onConnState(fn: () => void) {
  listeners.push(fn);
}

/** Se acaba de abrir (o intentar abrir) la conexión. */
export function markUsed(id: string) {
  if (!id) return;
  update({ connLastUsed: { ...(settings.connLastUsed || {}), [id]: Date.now() } });
  changed();
}

/** La conexión ha funcionado. */
export function markOk(id: string) {
  if (!id) return;
  if (failed.delete(id)) changed();
}

/** La conexión ha fallado (motivo corto para la ficha). */
export function markFailed(id: string, why = "") {
  if (!id) return;
  failed.set(id, why);
  changed();
}

export function failReason(id: string): string | null {
  return failed.has(id) ? failed.get(id) || "" : null;
}

export function lastUsed(id: string): number {
  return settings.connLastUsed?.[id] || 0;
}

export const hhmm = (ms: number) => new Date(ms).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });

/** «hace 3 días», «hoy a las 10:42»… */
export function whenText(ms: number): string {
  if (!ms) return "Nunca";
  const d = new Date(ms);
  const now = new Date();
  const days = Math.floor((new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() - new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()) / 86400000);
  const hm = d.toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
  if (days <= 0) return `Hoy a las ${hm}`;
  if (days === 1) return `Ayer a las ${hm}`;
  if (days < 30) return `Hace ${days} días`;
  return d.toLocaleDateString("es-ES", { day: "numeric", month: "short", year: "numeric" });
}
