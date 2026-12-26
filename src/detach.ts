// 1.7: sacar una pestaña a otra ventana (otro monitor), o pasarla a una que ya
// está abierta para juntarlas.
// - Terminal: la MISMA sesión pasa a la otra ventana, con lo que había en pantalla.
// - Archivos de texto y registros: se abren allí (sin cambios por guardar).
// - Escritorio remoto, web y archivos del servidor: se vuelven a abrir allí (reconectan).
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, Conn } from "./api";
import { app } from "./app";
import { flushHistory } from "./cmdhistory";
import { flushSettings } from "./settings";
import type { SessionRef, Tab, TabRef } from "./tabs";
import { toast } from "./ui";
import { errMsg } from "./util";

interface TermHandoff { termId: number; logFile: string; screen: string }

interface Handoff {
  ref?: SessionRef;
  /** Un archivo o un registro, en vez de una sesión. */
  file?: TabRef;
  /** Por si la otra ventana no encuentra la conexión en su lista. */
  conn?: Conn;
  term?: TermHandoff;
  color?: string;
}

type Movable = Tab & { release?: () => Promise<TermHandoff | null>; adopt?: (t: TermHandoff) => void };

export const isDetached = () => document.body.classList.contains("detached");

/** Por qué no se puede pasar a otra ventana (vacío = sí se puede). */
export function cantMove(t: Tab): string {
  if (t.sessionRef()) return "";
  if (!t.ref()) return "Esta pestaña no se puede pasar a otra ventana";
  return t.isDirty() ? `Guarda «${t.title()}» antes de pasarla a otra ventana` : "";
}

/** Las que se están pasando: arrastrarlas otra vez mientras tanto no hace nada. */
const moving = new Set<Tab>();

/**
 * Pasa la pestaña a la ventana `to`, o a una nueva si no se dice. Con `atCursor`
 * la nueva sale donde está el ratón. Devuelve false si se queda donde estaba.
 */
export async function moveToWindow(t: Tab, to = "", atCursor = false): Promise<boolean> {
  const why = cantMove(t);
  if (why) {
    toast(why);
    return false;
  }
  if (moving.has(t)) return false;
  moving.add(t);
  const m = t as Movable;
  let term: TermHandoff | null = null;
  try {
    const ref = t.sessionRef() || undefined;
    if (ref && (ref.type === "term" || ref.type === "pwsh")) term = (await m.release?.()) || null;
    const handoff: Handoff = { ref, file: ref ? undefined : t.ref() || undefined, conn: t.tabConn() || undefined, term: term || undefined, color: t.tagColor || undefined };
    const raw = JSON.stringify(handoff);
    if (to) await api.windowSend(to, raw);
    else await api.windowDetach(raw, t.title(), atCursor);
  } catch (e) {
    toast(errMsg(e), "error");
    // La sesión vuelve a esta pestaña: lo que llegó mientras tanto está esperando.
    if (term) m.adopt?.(term);
    return false;
  } finally {
    moving.delete(t);
  }
  await app.ws.closeTab(t, true);
  // Una ventana sacada que se queda sin pestañas ya no pinta nada.
  if (isDetached() && app.ws.isEmpty()) await closeEmpty();
  return true;
}

/** Sin preguntar por las transferencias: Drakode sigue abierto en la otra ventana. */
async function closeEmpty() {
  const w = getCurrentWindow();
  const saved = await flushSettings().catch(() => false);
  await flushHistory().catch(() => {});
  // Con ajustes sin guardar, el cierre normal, que avisa.
  await (saved ? w.destroy() : w.close()).catch(() => {});
}

export const detachTab = (t: Tab) => moveToWindow(t);

/** Abre lo que otra ventana haya pasado a esta (al arrancar o al avisar). */
export async function receiveHandoff(): Promise<void> {
  for (;;) {
    const raw = await api.windowHandoff().catch(() => null);
    if (!raw) return;
    let h: Handoff;
    try {
      h = JSON.parse(raw);
    } catch {
      continue;
    }
    try {
      if (h.conn && !app.remote.conns.some((c) => c.id === h.conn!.id)) app.remote.conns.push(h.conn);
      const t = h.ref ? await openRef(h.ref, h.term) : h.file ? await app.ws.reopen(h.file) : null;
      if (t && h.color) app.ws.setTagColor(t, h.color);
    } catch (e) {
      toast(errMsg(e), "error", 9000);
    }
  }
}

/** Abre una sesión guardada (restaurar pestañas o ventana nueva). */
export async function openRef(ref: SessionRef, adopt?: TermHandoff): Promise<Tab | null | undefined> {
  const conn = (id?: string): Conn | undefined => app.remote.conns.find((c) => c.id === id);
  const term = await import("./terminal");
  if (ref.type === "pwsh") {
    if (adopt) {
      const t = new term.TerminalTab({ ...term.LOCAL_CONN }, "local");
      app.ws.addTab(t);
      t.adopt(adopt);
      return t;
    }
    return term.openLocalTerminal();
  }
  const c = conn(ref.connId);
  if (!c) return null;
  if (ref.type === "term") {
    if (adopt) {
      const t = new term.TerminalTab({ ...c, commands: [...(c.commands || [])] });
      app.ws.addTab(t);
      t.adopt(adopt);
      return t;
    }
    return term.openTerminal(c.id);
  }
  if (ref.type === "rdp") {
    (await import("./rdp")).openRdp(c);
    return null;
  }
  if (ref.type === "web") {
    (await import("./webtab")).openWebTab(c, ref.url, ref.via);
    return null;
  }
  if (ref.type === "files") {
    await (await import("./filestab")).openFiles(c.id);
    return null;
  }
  return null;
}
