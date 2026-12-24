// 2.5: archivos de un servidor como administrador (sudo), reiniciar un equipo y
// volver a entrar, y quién más está dentro. La parte del servidor, en admin.rs.
import { api, Conn } from "./api";
import { app } from "./app";
import { displayName } from "./names";
import { direct, hopOf } from "./route";
import { endTask, setTask } from "./tasks";
import { confirm, prompt, toast } from "./ui";
import { ADMIN, baseId, errCode, errMsg, isAdmin } from "./util";

export { baseId, isAdmin };

export function canAdmin(id: string): boolean {
  const c = app.remote.conns.find((x) => x.id === id);
  return !!c && !c.elevated && (c.protocol || "ssh") === "ssh" && c.user !== "root" && !document.body.classList.contains("demo");
}

/** ¿Lo que ha fallado es por falta de permisos? */
export const denied = (e: unknown) => errCode(e) === "denied" || /permission denied|sin permiso|permiso denegado|no tienes permiso/i.test(errMsg(e));

/** Abre la misma conexión como administrador. Devuelve su id, o "" si no se ha podido. */
export async function asAdmin(id: string): Promise<string> {
  if (isAdmin(id)) return (await app.remote.ensureConnected(id)) ? id : "";
  if (!app.remote.connected.has(id) && !(await app.remote.ensureConnected(id))) return "";
  try {
    const c = await api.connAdmin(id);
    await app.remote.reloadConns();
    return (await app.remote.ensureConnected(c.id)) ? c.id : "";
  } catch (e) {
    toast(errMsg(e), "error", 7000);
    return "";
  }
}

/** Pide la contraseña de sudo. `again`: la de antes no era. */
export async function askSudo(c: Conn, again: boolean): Promise<boolean> {
  const p = await prompt(again ? "No es esa la contraseña" : "Contraseña de administrador", `Contraseña de sudo de ${c.user}@${c.host}. Solo se recuerda hasta cerrar Drakode.`, "", { password: true, okLabel: "Entrar" });
  if (!p) return false;
  await api.sudoSecret(baseId(c.id), p);
  return true;
}

/** Hace algo que necesita sudo; si pide la contraseña, la pregunta y repite. */
async function withSudo<T>(c: Conn, run: () => Promise<T>): Promise<T | null> {
  for (let i = 0; ; i++) {
    try {
      return await run();
    } catch (e) {
      if (errCode(e) !== "sudo_secret" || i > 2) throw e;
      if (!(await askSudo(c, i > 0))) return null;
    }
  }
}

export async function openFolderAdmin(id: string, path: string) {
  const a = await asAdmin(id);
  if (!a) return;
  await (await import("./filestab")).openFiles(a);
  await app.remote.goRemote(path);
}

export async function openFileAdmin(id: string, path: string) {
  const a = await asAdmin(id);
  if (!a) return;
  const c = app.remote.conns.find((x) => x.id === a);
  await app.ws.openRemote(a, c?.name || "", path, { asText: true });
}

const rebooting = new Set<string>();
const clock = (ms: number) => { const s = Math.round(ms / 1000); return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`; };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Reinicia el equipo y, en cuanto vuelve, entra otra vez en las mismas pestañas. */
export async function rebootAndBack(c: Conn) {
  if (rebooting.has(c.id)) return toast(`${displayName(c.name)} ya se está reiniciando`);
  const n = app.remote.connected.has(c.id) ? await api.sshWho(c.id).catch(() => []) : [];
  const others = n.length ? `\n\nAhora mismo hay ${n.length === 1 ? "otra persona dentro" : `otras ${n.length} sesiones dentro`}: ${n.map(whoText).join(", ")}.` : "";
  if (!(await confirm(`¿Reiniciar ${displayName(c.name)}?`, `Se reinicia ${c.host}${c.production ? ", que está marcado como EN PRODUCCIÓN" : ""}. Drakode espera a que vuelva y entra otra vez en las mismas pestañas.${others}`, "Reiniciar", true))) return;
  if (!(await app.remote.ensureConnected(c.id))) return;
  rebooting.add(c.id);
  const id = `reboot-${c.id}`;
  const t0 = Date.now();
  let stop = false;
  try {
    if ((await withSudo(c, async () => { await api.sshReboot(c.id); return true; })) === null) return;
    setTask({ id, label: `Reiniciando ${displayName(c.name)}`, detail: "Esperando a que se apague", progress: null, cancel: () => { stop = true; endTask(id); } });
    // Hasta que deja de contestar (o, si se llega por otro equipo, un rato prudente).
    const seen = !hopOf(c);
    for (let gone = 0; !stop && gone < 2 && Date.now() - t0 < (seen ? 180_000 : 45_000); ) {
      await wait(2500);
      if (seen) gone = (await direct(c, 2000)) ? 0 : gone + 1;
    }
    // La sesión se da por cortada ya: si no, tardaría un minuto en enterarse.
    app.remote.connected.delete(c.id);
    app.remote.connected.delete(ADMIN + c.id);
    await api.sshDrop(ADMIN + c.id).catch(() => {});
    await api.sshDrop(c.id).catch(() => {});
    app.remote.onConnChange();
    if (stop) return;
    setTask({ id, label: `Reiniciando ${displayName(c.name)}`, detail: "Apagado. Esperando a que vuelva", progress: null, cancel: () => { stop = true; endTask(id); } });
    while (!stop && Date.now() - t0 < 30 * 60_000) {
      await wait(4000);
      if (!app.remote.connected.has(c.id) && !(await app.remote.connectQuiet(c.id))) continue;
      toast(`${displayName(c.name)} ha vuelto: ha tardado ${clock(Date.now() - t0)}`, "info", 9000);
      import("@tauri-apps/api/window").then((w) => w.getCurrentWindow().requestUserAttention(w.UserAttentionType.Informational)).catch(() => {});
      for (const t of app.ws.allTabs()) if (t.tabConn()?.id === c.id) t.reconnect();
      return;
    }
    if (!stop) toast(`${displayName(c.name)} no ha vuelto en 30 minutos.`, "error", 9000);
  } catch (e) {
    toast(errMsg(e), "error", 8000);
  } finally {
    rebooting.delete(c.id);
    endTask(id);
  }
}

export const whoText = (w: { user: string; from: string; idle: string }) =>
  `${w.user}${w.from ? ` desde ${w.from}` : " en la consola del equipo"}${w.idle && w.idle !== "?" ? ` (sin tocar: ${w.idle})` : ""}`;
