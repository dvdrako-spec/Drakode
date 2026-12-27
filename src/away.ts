// «Mientras no estabas»: lo que ha pasado en las sesiones mientras no se tocaba
// Drakode. Al volver, si ha pasado algo, la isla lo cuenta.
export interface AwayEvent {
  /** Con la misma clave solo cuenta la primera vez. */
  key: string;
  icon: string;
  tone: "ok" | "warn" | "bad" | "plain";
  title: string;
  sub: string;
  action?: [string, () => void];
}
export interface Away { from: number; to: number; events: (AwayEvent & { at: number })[] }

export const AWAY_MS = 15 * 60_000;
let last = Date.now();
let log: Away["events"] = [];
let tell: (a: Away) => void = () => {};

/** Se deja de estar a los 30 s: antes de eso se está leyendo la pantalla. */
export const isAway = () => Date.now() - last > 30_000;

export function noteAway(e: AwayEvent) {
  if (!isAway() || log.length >= 40 || log.some((x) => x.key === e.key)) return;
  log.push({ ...e, at: Date.now() });
}

/** Lo apuntado con esa clave cambia: una sesión que se cortó ha vuelto. */
export function updateAway(key: string, change: (e: AwayEvent & { at: number }) => Partial<AwayEvent>) {
  const e = log.find((x) => x.key === key);
  if (e) Object.assign(e, change(e));
}

function back() {
  const from = last;
  last = Date.now();
  if (!log.length) return;
  const events = log;
  log = [];
  if (last - from >= AWAY_MS) tell({ from, to: last, events });
}

export function initAway(fn: (a: Away) => void) {
  tell = fn;
  for (const ev of ["mousemove", "mousedown", "keydown", "wheel"]) window.addEventListener(ev, back, { capture: true, passive: true });
}
