// «Por resolver»: lo que ha fallado se queda en la isla con el botón que lo
// arregla. Al arreglarse pasa a «Resuelto hoy». Se vacía al cerrar Drakode.
export interface Pending {
  id: string;
  icon: string;
  tone: "bad" | "warn";
  title: string;
  sub: string;
  label: string;
  run: () => void;
}

const list = new Map<string, Pending>();
let done: { text: string; at: number }[] = [];
const listeners: (() => void)[] = [];
const changed = () => listeners.forEach((f) => f());

export const onPending = (fn: () => void) => void listeners.push(fn);
export const pendingList = () => [...list.values()];
export function solvedToday() {
  const day = new Date().toDateString();
  done = done.filter((x) => new Date(x.at).toDateString() === day);
  return done;
}

export function pend(p: Pending) {
  list.set(p.id, p);
  changed();
}

/** Ya no hay nada que hacer (se ha cerrado o cancelado). Con `text`, está arreglado. */
export function unpend(id: string, text = "") {
  if (!list.delete(id)) return;
  if (text) done = [{ text, at: Date.now() }, ...solvedToday()].slice(0, 20);
  changed();
}
