// 2.4: «Conectar cuando responda»: el equipo está apagado o reiniciando.
// Drakode lo comprueba cada poco y, en cuanto contesta, lo abre y avisa.
import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { api, Conn } from "./api";
import { app } from "./app";
import { displayName } from "./names";
import { destOf, direct, hopOf } from "./route";
import { endTask, setTask } from "./tasks";
import { toast } from "./ui";

const waiting = new Map<string, () => void>();
const LIMIT = 2 * 60 * 60 * 1000;

export const isWaiting = (id: string) => waiting.has(id);
export const stopWaiting = (id: string) => waiting.get(id)?.();

export async function answers(c: Conn): Promise<boolean> {
  const hop = hopOf(c);
  if (!hop) return direct(c, 5000);
  const d = destOf(c);
  // Sin pedir nada: si el equipo por el que pasa no está abierto, basta con que responda él.
  if (!app.remote.connected.has(hop)) {
    const h = app.remote.conns.find((x) => x.id === hop);
    return !!h && !hopOf(h) && direct(h, 5000);
  }
  return api.routeCheck(hop, d.host, d.port).then(() => true, () => false);
}

/** La pestaña que esperaba se ha cerrado: se abre otra. */
export function openAgain(c: Conn) {
  import("./connections").then((m) => m.openConn(app.remote.conns.find((x) => x.id === c.id) || c));
}

/** Espera a que responda y entonces llama a `open` (por defecto, abrir la conexión). */
export function waitFor(c: Conn, open?: () => void) {
  if (waiting.has(c.id)) return;
  const id = `wait-${c.id}`;
  const name = displayName(c.name);
  const t0 = Date.now();
  let timer = 0;
  const stop = () => {
    clearTimeout(timer);
    waiting.delete(c.id);
    endTask(id);
  };
  waiting.set(c.id, stop);
  setTask({ id, label: `Esperando a ${name}`, detail: "Se abrirá en cuanto responda", progress: null, cancel: stop });
  const look = async () => {
    const ok = await answers(c).catch(() => false);
    if (!waiting.has(c.id)) return;
    if (ok) {
      stop();
      getCurrentWindow().requestUserAttention(UserAttentionType.Informational).catch(() => {});
      toast(`${name} ya responde`, "info", 8000);
      if (open) open();
      else openAgain(c);
      return;
    }
    if (Date.now() - t0 > LIMIT) {
      stop();
      toast(`${name} no ha respondido en 2 horas: he dejado de esperar.`, "error");
      return;
    }
    timer = window.setTimeout(look, Date.now() - t0 < 120_000 ? 4000 : 10_000);
  };
  look();
}
