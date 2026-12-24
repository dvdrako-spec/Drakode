// 2.5: «Abrir en mi MV». Hay VPN que cortan la red entre el PC y la máquina
// virtual, y entonces no se puede pasar por ella. Pero la carpeta que comparten
// la pone el programa de la máquina virtual y sigue funcionando: este Drakode
// deja en ella una petición y el Drakode de la máquina abre esa conexión.
//
// La petición solo lleva el id de una conexión YA GUARDADA en los dos: nada de
// direcciones, contraseñas ni órdenes. Quien pueda escribir en la carpeta no
// puede hacer más que abrir una pestaña de las que ya hay.
import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { api, Conn } from "./api";
import { app } from "./app";
import { displayName } from "./names";
import { bridges, clientName, hopOf, here, isBridge, learnVpn, loadRoutes, setOnce, vpnOf } from "./route";
import { settings } from "./settings";
import { endTask, setTask } from "./tasks";
import { ask, toast } from "./ui";
import { errMsg, h, joinLocal } from "./util";
import type { MenuItem } from "./ui";

const ASK = "drakode-mv-peticion.json";
const ANSWER = "drakode-mv-respuesta.json";
/** Cada cuánto mira la máquina si hay algo que abrir. */
const LOOK = 1500;

interface Request { v: 1; n: string; de: string; tipo: "hola" | "abrir"; id: string }
interface Answer { v: 1; n: string; equipo: string; estado: "hola" | "abierta" | "no-esta" | "no" }

const file = (name: string) => joinLocal(settings.syncDir.trim(), name);
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** ¿Se le puede pedir a la máquina? (hay carpeta compartida y este no es la máquina) */
export const canAsk = () => !!settings.syncDir.trim() && !here() && !settings.demoMode;

async function read<T extends { v: number; n: string }>(name: string): Promise<T | null> {
  try {
    const st = await api.stat(file(name));
    if (!st.exists || st.dir || st.size > 4096) return null;
    const o = JSON.parse((await api.readText(file(name))).text) as T;
    return o && o.v === 1 && typeof o.n === "string" ? o : null;
  } catch {
    // A medio escribir o la carpeta no responde: en la próxima vuelta.
    return null;
  }
}
const write = (name: string, o: Request | Answer) => api.writeText(file(name), JSON.stringify(o) + "\n", "utf-8", "LF");

// ---------- en el PC ----------

let turn: Promise<unknown> = Promise.resolve();

/** Pide algo a la máquina y espera su respuesta. null: no contesta. */
function request(tipo: Request["tipo"], id: string, ms: number): Promise<Answer | null> {
  const run = turn.then(async () => {
    const n = crypto.randomUUID();
    await write(ASK, { v: 1, n, de: await api.machineName().catch(() => "otro equipo"), tipo, id });
    for (const end = Date.now() + ms; Date.now() < end; ) {
      await wait(400);
      const a = await read<Answer>(ANSWER);
      if (a?.n === n) return a;
    }
    // Que no se abra dentro de un rato, cuando ya no se espera.
    await write(ASK, { v: 1, n: crypto.randomUUID(), de: "", tipo: "hola", id: "" }).catch(() => {});
    return null;
  });
  turn = run.catch(() => {});
  return run;
}

/** ¿Está encendida, con Drakode abierto, aunque por la red no se llegue a ella? */
export async function machineOn(): Promise<boolean> {
  if (!canAsk()) return false;
  return !!(await request("hola", "", 5000).catch(() => null));
}

export async function openInMv(c: Conn): Promise<boolean> {
  const name = displayName(c.name);
  const id = `mv-${c.id}`;
  setTask({ id, label: `Pidiendo a la máquina que abra ${name}`, detail: "Por la carpeta compartida", progress: null });
  try {
    const a = await request("abrir", c.id, 12_000);
    if (a?.estado === "abierta") {
      toast(`${name} se ha abierto en ${a.equipo}`, "info", 5000);
      return true;
    }
    if (a?.estado === "no-esta") toast(`${a.equipo} no tiene «${name}» en su árbol. Abre allí Drakode, sincroniza y vuelve a probar.`, "error", 9000);
    else if (a) toast(`${a.equipo} no la puede abrir`, "error");
    else toast("La máquina virtual no contesta. Comprueba que tiene Drakode abierto, la misma carpeta compartida y, en Ajustes › Copia y errores, marcado «Este equipo es mi máquina virtual».", "error", 12_000, ["Reintentar", () => openInMv(c)]);
  } catch (e) {
    toast(`No se puede escribir en la carpeta compartida: ${errMsg(e)}`, "error", 9000);
  } finally {
    endTask(id);
  }
  return false;
}

/** «Esta vez por Mi MV»: sin cambiar lo guardado. */
export async function openOnce(c: Conn, via = bridges()[0]?.id || "", open?: () => void) {
  if (!via) return;
  await setOnce(c.id, via);
  // Por el camino de antes no se sigue.
  if (app.remote.connected.has(c.id) && !app.ws.allTabs().some((t) => t.tabConn()?.id === c.id)) await app.remote.disconnect(c.id);
  if (open) open();
  else await (await import("./connections")).openConn(c);
}

const eligible = (c: Conn) => c.protocol !== "cred" && !c.temporary && !isBridge(c.id);

/** Para «Abrir ›» en el menú de una conexión. */
export function openItems(c: Conn): MenuItem[] {
  if (!eligible(c)) return [];
  const out: MenuItem[] = [];
  if (vpnOf(clientName(c)) === "mv" && canAsk()) out.push({ label: "En este PC", action: () => import("./connections").then((m) => m.openConn(c, false, true)) });
  const b = bridges()[0];
  if (b && hopOf(c) !== b.id) out.push({ label: `Esta vez por ${displayName(b.name)}`, action: () => openOnce(c, b.id) });
  if (canAsk()) out.push({ label: "En el Drakode de mi MV", action: () => openInMv(c) });
  return out;
}

/** Botones para una pestaña que no ha llegado al equipo. `retry`: volver a intentarlo en ella. */
export function wayOut(c0: Conn, retry: () => void): HTMLElement[] {
  const c = app.remote.conns.find((x) => x.id === c0.id) || c0;
  if (!eligible(c)) return [];
  const out: HTMLElement[] = [];
  const b = bridges()[0];
  if (b && hopOf(c) !== b.id) out.push(h("button.btn.small", { onclick: () => openOnce(c, b.id, retry) }, `Esta vez por ${displayName(b.name)}`));
  if (canAsk()) out.push(h(`button.btn.small${/^(corta|mv)$/.test(vpnOf(clientName(c))) ? ".primary" : ""}`, { onclick: () => openInMv(c) }, "Abrir en mi MV"));
  return out;
}

/**
 * No se llega al puente. Si la máquina contesta por la carpeta, es que está
 * encendida y lo que falla es la red entre los dos: la VPN la corta.
 */
export async function bridgeDown(c: Conn, bridge: Conn): Promise<string> {
  const name = displayName(bridge.name);
  const client = clientName(c);
  if (!(await machineOn())) return `Este PC no llega a ${name} (${bridge.host}). ¿Está encendida? Si lo está, puede que la VPN corte la red entre los dos.`;
  if (client && vpnOf(client) !== "mv") {
    const known = vpnOf(client) === "corta";
    await learnVpn(client, "corta");
    if (!known) toast(`Con la VPN de ${displayName(client)} este PC no llega a ${name}. ¿Abro siempre sus equipos en ${name}?`, "info", 20_000, [["Sí, siempre", () => learnVpn(client, "mv")]]);
  }
  return `${name} está encendida, pero este PC no llega a ella: la VPN corta la red entre los dos. Puedes abrirla allí con «Abrir en mi MV».`;
}

/** Se ha llegado por el puente: con ese cliente funciona. */
export async function bridgeWorked(c: Conn) {
  dropOffer(c);
  const client = clientName(c);
  const how = vpnOf(client);
  if (!client || how === "ok" || how === "mv") return;
  await learnVpn(client, "ok");
}

const offered = new Set<string>();
/** Ha funcionado «esta vez»: proponerlo para todo el cliente, una vez. */
function dropOffer(c: Conn) {
  const client = clientName(c);
  const hop = hopOf(c);
  if (!client || !hop || !isBridge(hop) || offered.has(client)) return;
  offered.add(client);
  import("./route").then((r) => {
    if (r.clientHop(client) || !r.isOnce(c.id)) return;
    const b = app.remote.conns.find((x) => x.id === hop);
    toast(`Por ${displayName(b?.name || "Mi MV")} se llega a ${displayName(client)}. ¿Paso siempre por ella?`, "info", 15_000, [["Sí, siempre", () => r.setClientHop(client, hop)]]);
  });
}

// ---------- en la máquina virtual ----------

let seen: string | null = null;
let looking = false;
let timer = 0;

async function look() {
  if (looking || !settings.syncDir.trim() || !here()) return;
  looking = true;
  try {
    const r = await read<Request>(ASK);
    // Lo que ya estaba al arrancar es de antes: no se abre.
    if (seen === null) {
      seen = r?.n || "";
      return;
    }
    if (!r || r.n === seen) return;
    seen = r.n;
    const answer = async (estado: Answer["estado"]) => write(ANSWER, { v: 1, n: r.n, equipo: await api.machineName().catch(() => "la máquina"), estado });
    if (r.tipo === "hola") return void (await answer("hola"));
    if (r.tipo !== "abrir" || typeof r.id !== "string") return void (await answer("no"));
    const find = () => app.remote.conns.find((c) => c.id === r.id && !c.temporary);
    let c = find();
    if (!c) {
      // Recién creada en el PC: puede estar ya en la carpeta. Sin parar a preguntar.
      await Promise.race([import("./foldersync").then((m) => m.check("focus")), wait(5000)]);
      c = find();
    }
    if (!c) return void (await answer("no-esta"));
    if (c.protocol === "cred" || isBridge(c.id)) return void (await answer("no"));
    await answer("abierta");
    const w = getCurrentWindow();
    w.setFocus().catch(() => {});
    w.requestUserAttention(UserAttentionType.Informational).catch(() => {});
    toast(`${displayName(c.name)}: pedida desde ${String(r.de || "tu PC").slice(0, 40)}`, "info", 5000);
    await (await import("./connections")).openConn(c);
  } catch {
    // La carpeta no responde: en la próxima vuelta.
  } finally {
    looking = false;
  }
}

/** Dice si este equipo es la máquina virtual. */
export async function setHere(on: boolean) {
  await api.routeHere(on);
  await loadRoutes();
  await app.remote.reloadConns();
  run();
}

function run() {
  clearInterval(timer);
  seen = null;
  if (here()) timer = window.setInterval(look, LOOK);
}

/** Al arrancar (ventana principal), después de sincronizar. */
export async function startMv() {
  run();
  // La configuración del PC trae «Mi MV»: ¿es este equipo? Se pregunta una vez.
  if (here() !== null || !settings.syncDir.trim()) return;
  const b = app.remote.conns.find((c) => c.user === "drakode" && !isBridge(c.id) && (c.protocol || "ssh") === "ssh");
  if (!b || bridges().length) return;
  const yes = await ask("¿Este equipo es tu máquina virtual?", `En tu otro Drakode está guardada «${displayName(b.name)}» para pasar por ella. Si es este equipo, abrirá aquí las conexiones que le pidas desde el PC con «Abrir en mi MV».`, [
    { label: "No", value: false },
    { label: "Sí, es este", value: true, primary: true },
  ], null);
  if (yes !== null) await setHere(yes);
}
