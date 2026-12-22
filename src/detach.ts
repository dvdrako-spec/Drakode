// 1.7: sacar una pestaña a otra ventana (otro monitor).
// - Terminal: la MISMA sesión pasa a la ventana nueva, con lo que había en pantalla.
// - Escritorio remoto, web y archivos: se vuelven a abrir allí (reconectan).
import { api, Conn } from "./api";
import { app } from "./app";
import type { SessionRef, Tab } from "./tabs";
import { toast } from "./ui";
import { errMsg } from "./util";

interface Handoff {
  ref: SessionRef;
  /** Por si la ventana nueva no encuentra la conexión en su lista. */
  conn?: Conn;
  term?: { termId: number; logFile: string; screen: string };
}

export async function detachTab(t: Tab) {
  const ref = t.sessionRef();
  if (!ref) {
    toast("Esta pestaña no se puede sacar a otra ventana");
    return;
  }
  const handoff: Handoff = { ref, conn: t.tabConn() || undefined };
  const term = t as unknown as { release?: () => Handoff["term"] | null };
  if (term.release && (ref.type === "term" || ref.type === "pwsh")) {
    const r = term.release();
    if (r) handoff.term = r;
  }
  try {
    await api.windowDetach(JSON.stringify(handoff), t.title());
  } catch (e) {
    toast(errMsg(e), "error");
    if (handoff.term) (t as unknown as { adopt: (x: Handoff["term"]) => void }).adopt(handoff.term);
    return;
  }
  await app.ws.closeTab(t, true);
}

/** En la ventana nueva: abre lo que se le pasó. Devuelve true si es una ventana sacada. */
export async function receiveHandoff(): Promise<boolean> {
  const raw = await api.windowHandoff().catch(() => null);
  if (!raw) return false;
  let h: Handoff;
  try {
    h = JSON.parse(raw);
  } catch {
    return true;
  }
  document.body.classList.add("detached");
  if (h.conn && !app.remote.conns.some((c) => c.id === h.conn!.id)) app.remote.conns.push(h.conn);
  await openRef(h.ref, h.term).catch((e) => toast(errMsg(e), "error", 9000));
  return true;
}

/** Abre una sesión guardada (restaurar pestañas o ventana nueva). */
export async function openRef(ref: SessionRef, adopt?: Handoff["term"]): Promise<Tab | null | undefined> {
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
