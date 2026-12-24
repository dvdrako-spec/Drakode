// 2.4: por dónde se llega a cada equipo.
// - Un cliente entero puede pasar por una de sus conexiones SSH.
// - Ruta automática: se prueba directo y, si no llega, por un SSH del mismo
//   cliente. Se recuerda la que funcionó.
// Lo que se elige a mano en una conexión manda siempre. Lo guarda routes.rs.
import { realConn } from "./anon";
import { api, Conn, Routes } from "./api";
import { app } from "./app";
import { bwState, ofTeam } from "./bwkey";
import { lastUsed } from "./connstate";
import { stripClient } from "./group";
import { displayName } from "./names";
import { settings } from "./settings";
import type { MenuItem } from "./ui";
import { errCode, errMsg } from "./util";

let routes: Routes = { clients: {}, learned: {}, retired: false };

export async function loadRoutes() {
  routes = await api.routesGet().then((r) => r || routes).catch(() => routes);
}

/**
 * 2.5: ya no se pasa por la máquina virtual («Mi MV» de la 2.4). Una vez, al
 * arrancar: su conexión va a la papelera y lo que pasaba por ella, a «Automático».
 */
export async function retireMachine() {
  const ids = await api.routesOld();
  if (!ids) return;
  const gone = ids.length ? (await api.connList()).filter((c) => ids.includes(c.id)) : [];
  if (gone.length) await (await import("./trash")).toTrash(gone);
  await api.routesRetire(ids);
}

const isSsh = (c: Conn) => (c.protocol || "ssh") === "ssh";
/** La conexión como está ahora: la que tiene una pestaña puede ser de hace rato. */
const now = (c: Conn) => app.remote.conns.find((x) => x.id === c.id) || c;
export const clientName = (c: Conn) => (c.group || "").split("/")[0].trim();
/** El otro cliente (en minúsculas, como lo guarda la huella) tal como sale en el árbol. */
export const clientLabel = (key: string) => {
  const c = app.remote.conns.find((x) => clientKey(clientName(x)) === key);
  return displayName(c ? clientName(c) : key);
};
/** 2.5: aviso si la huella es la del equipo de otro cliente con la misma IP. */
export const otherClient = (key: string) => (key ? `Esta huella es la del equipo de ${clientLabel(key)} con la misma IP. ¿Tienes puesta la VPN de otro cliente?` : "");
export const clientKey = (name: string) => name.trim().toLowerCase();
export const shortName = (c: Conn) => stripClient(displayName(c.name), displayName(clientName(c)));

/** Id de la conexión SSH por la que pasa, o "" si va directa. */
export function hopOf(c0: Conn): string {
  const c = now(c0);
  return c.route || (isSsh(c) ? c.jump : c.via) || "";
}
export const hopConn = (c: Conn): Conn | undefined => app.remote.conns.find((x) => x.id === hopOf(c));
/** La conexión SSH por la que pasa un cliente entero, o "". */
export const clientHop = (client: string) => routes.clients[clientKey(client)] || "";

/** Todas las conexiones por las que pasa algún cliente o equipo. */
export const hopIds = (): string[] => [...Object.values(routes.clients), ...Object.values(routes.learned)].filter((x): x is string => typeof x === "string");

export function destOf(c0: Conn): { host: string; port: number } {
  const c = realConn(c0);
  if (c.protocol === "web") {
    try {
      const u = new URL(/^[a-z]+:\/\//i.test(c.url) ? c.url : `https://${c.url || c.host}`);
      return { host: u.hostname.replace(/^\[|\]$/g, ""), port: Number(u.port) || (u.protocol === "http:" ? 80 : 443) };
    } catch {}
  }
  return { host: c.host, port: c.port || (c.protocol === "rdp" ? 3389 : c.protocol === "sql" ? 1433 : 22) };
}

/** Equipos a los que se les está buscando el camino (no se usan unos a otros). */
const searching = new Set<string>();
const late = (ms: number) => new Promise<null>((r) => setTimeout(() => r(null), ms));

/** ¿Responde en directo? */
export async function direct(c: Conn, ms = 4000): Promise<boolean> {
  const d = destOf(c);
  const r = await Promise.race([api.testProbe(d.host, d.port).catch(() => null), late(ms)]);
  return !!r?.ok;
}

async function learn(c: Conn, via: string | null) {
  await api.routeLearn(c.id, via).catch(() => {});
  await loadRoutes();
  await app.remote.reloadConns();
}

/** ¿Pasa (también a través de otras) por `id`? */
function passes(c: Conn, id: string): boolean {
  const seen = new Set<string>();
  for (let x: Conn | undefined = c; x && !seen.has(x.id); x = hopConn(x)) {
    if (x.id === id) return true;
    seen.add(x.id);
  }
  return false;
}

/** SSH del mismo cliente que se pueden abrir sin preguntar nada. */
function candidates(c: Conn): Conn[] {
  const client = clientKey(clientName(c));
  if (!client) return [];
  const on = (x: Conn) => app.remote.connected.has(x.id);
  const quiet = (x: Conn) => on(x) || (lastUsed(x.id) > 0 && (x.auth === "agent" || (x.secretSource === "bitwarden" && !!x.secretRef && bwState(ofTeam(x)).unlocked)));
  const rank = (x: Conn) => (on(x) ? 0 : 2) + (x.kind === "mxone" ? 0 : 1);
  return app.remote.conns.filter((x) => isSsh(x) && !x.elevated && x.id !== c.id && clientKey(clientName(x)) === client && !searching.has(x.id) && !passes(x, c.id) && quiet(x)).sort((a, b) => rank(a) - rank(b)).slice(0, 4);
}

/**
 * Busca por dónde se llega. `failed`: lo que había no ha funcionado. Devuelve
 * true si ha cambiado el camino (y merece la pena volver a intentarlo).
 */
export async function findRoute(c0: Conn, failed = false): Promise<boolean> {
  const c = now(c0);
  if (searching.has(c.id)) return false;
  searching.add(c.id);
  try {
    return await search(c, failed);
  } finally {
    searching.delete(c.id);
  }
}

async function search(c: Conn, failed: boolean): Promise<boolean> {
  if (settings.autoRoute === false || c.temporary || c.protocol === "cred" || (isSsh(c) ? c.jump : c.via)) return false;
  const known = routes.learned[c.id];
  if (!failed && known !== undefined) return false;
  if (known === undefined && clientHop(clientName(c))) return false;
  const list = candidates(c);
  if (known) await learn(c, null);
  else if (!list.length) return false;
  // El cliente entero pasa por una conexión: no se busca otro camino por fuera.
  if (clientHop(clientName(c))) return !!known;
  if (known !== "" && (await direct(c))) {
    await learn(c, "");
    return !!known;
  }
  const d = destOf(c);
  // De los que no están abiertos, solo los que responden ahora (a la vez, para no esperar).
  const up = await Promise.all(list.map((x) => x.id !== known && (app.remote.connected.has(x.id) || !!hopOf(x) || direct(x))));
  for (const x of list.filter((_, i) => up[i])) {
    if (!app.remote.connected.has(x.id) && !(await app.remote.connectQuiet(x.id))) continue;
    if (await api.routeCheck(x.id, d.host, d.port).then(() => true, () => false)) {
      await learn(c, x.id);
      return true;
    }
  }
  return !!known;
}

/** Por qué no se llega, dicho con el punto exacto del camino que falla. */
export function whyNot(c: Conn, code: string, msg: string): string {
  const d = destOf(c);
  const hop = hopConn(c);
  if (hop && code === "via_dest") {
    const n = displayName(hop.name);
    return `${n} responde, pero desde él no se llega a ${d.host}:${d.port}.`;
  }
  return msg;
}

/**
 * Escritorio remoto y web: abre el equipo por el que pasan y comprueba que
 * desde él se llega. Devuelve "" si todo va bien o el motivo.
 */
export async function openHop(c: Conn, override = "", dest = destOf(c)): Promise<{ hop: string; why: string; code: string }> {
  if (!override) await findRoute(c);
  for (let again = true; ; again = false) {
    const hop = override || hopOf(c);
    if (!hop) return { hop, why: "", code: "" };
    const h = app.remote.conns.find((x) => x.id === hop);
    const name = h ? displayName(h.name) : "el equipo por el que pasa";
    app.remote.asHop.add(hop);
    if (!(await app.remote.ensureConnected(hop).finally(() => app.remote.asHop.delete(hop)))) {
      const e = app.remote.lastError.get(hop);
      return { hop, why: `No se ha podido abrir ${name}, por donde se llega a este equipo.${e ? ` ${e.msg}` : ""}`, code: e?.code || "" };
    }
    try {
      await api.routeCheck(hop, dest.host, dest.port);
      return { hop, why: "", code: "" };
    } catch (e) {
      if (errCode(e) === "hop_down") {
        // La sesión estaba abierta pero muda: si aún se llega a él, se abre otra.
        app.remote.connected.delete(hop);
        if (again) continue;
        return { hop, why: errMsg(e), code: "hop_down" };
      }
      if (again && !override && (await findRoute(c, true))) continue;
      return { hop, why: whyNot(c, "via_dest", errMsg(e)), code: "via_dest" };
    }
  }
}

/** Todo lo del cliente pasa por `via` ("" = directo o automático). */
export async function setClientHop(client: string, via: string) {
  const ids = app.remote.conns.filter((c) => clientKey(clientName(c)) === clientKey(client)).map((c) => c.id);
  await api.routeClient(client, via, ids);
  await loadRoutes();
  await app.remote.reloadConns();
  app.sidebar.connsChanged();
}

/** Menú «Pasar por» de un cliente. */
export function clientHopMenu(client: string): MenuItem {
  const cur = clientHop(client);
  const mark = (on: boolean, label: string) => `${on ? "✓ " : ""}${label}`;
  const own = app.remote.conns.filter((c) => isSsh(c) && !c.elevated && clientKey(clientName(c)) === clientKey(client));
  return {
    label: "Pasar por",
    items: [
      { label: mark(!cur, "Automático (directo o por su SSH)"), action: () => setClientHop(client, "") },
      ...own.map((c) => ({ label: mark(cur === c.id, shortName(c)), action: () => setClientHop(client, c.id) })),
    ],
  };
}

/** Menú «Pasar por» de una conexión. */
export function connHopMenu(c0: Conn): MenuItem | null {
  const c = now(c0);
  if (c.protocol === "cred" || c.temporary) return null;
  const own = isSsh(c) ? c.jump : c.via;
  const cur = hopOf(c);
  const set = async (id: string) => {
    // La del árbol común es de solo lectura: se recuerda aparte.
    if (c.shared) return learn(c, id || null);
    await api.connSave({ ...c, jump: isSsh(c) ? id : "", via: isSsh(c) ? "" : id });
    if (!id) await learn(c, null);
    else await app.remote.reloadConns();
  };
  const list = app.remote.conns.filter((x) => isSsh(x) && !x.elevated && x.id !== c.id && clientKey(clientName(x)) === clientKey(clientName(c)) && !passes(x, c.id));
  return {
    label: "Pasar por",
    items: [
      { label: `${own ? "" : "✓ "}Automático${!own && cur ? ` (ahora, ${shortName(app.remote.conns.find((x) => x.id === cur) || c)})` : ""}`, action: () => set("") },
      ...list.map((x) => ({ label: `${own === x.id ? "✓ " : ""}${shortName(x)}`, action: () => set(x.id) })),
    ],
  };
}
