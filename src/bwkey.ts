// 1.7: la llave de Bitwarden de la barra de título.
// - Color: verde (desbloqueada y sincronizada), ámbar (desbloqueada pero sin
//   conexión con el servidor: se usa la copia local), rojo (bloqueada), gris
//   (ninguna conexión usa Bitwarden).
// - Clic: menú con desbloquear, sincronizar, bloquear y Ajustes.
// - Sincroniza al desbloquear y cada 10 min SOLO mientras está desbloqueada.
// - Explica por qué se pide una contraseña a mano, con un botón para arreglarlo.
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { endTask, setTask } from "./tasks";
import { writeClip } from "./clip";
import { api, BwAccess, BwAccount, BwImportPlan, BwMiss, BwSync, Conn } from "./api";
import { app } from "./app";
import { I } from "./icons";
import { settings, update } from "./settings";
import { ask, confirm, contextMenu, MenuItem, prompt, toast } from "./ui";
import { keyUnlocked } from "./effects";
import { errCode, errMsg, h } from "./util";

let st: BwSync = { unlocked: false, minutesLeft: 0, lastOk: "", offline: false, error: "", pending: 0 };
/** 2.5: la bóveda de la empresa (árbol «Equipo»): otra sesión, siempre de solo lectura. */
let teamSt: BwSync = { ...st };
let keyEl: HTMLElement | null = null;
let syncTimer = 0;
let lastAutoSync = 0;
const listeners: (() => void)[] = [];

const SYNC_EVERY = 10 * 60 * 1000;
/** 1.8: desbloqueo en segundo plano (bw tarda ~10-15 s): la llave gira y cuenta. */
let busy: { what: string; since: number } | null = null;
let busyTimer = 0;
const unlocking = new Map<boolean, Promise<boolean>>();

function setBusy(what: string | null) {
  clearInterval(busyTimer);
  busy = what ? { what, since: Date.now() } : null;
  if (busy) busyTimer = window.setInterval(paint, 1000);
  // 1.9: también en las tareas en segundo plano de la barra de título.
  if (what) setTask({ id: "bitwarden", label: what, progress: null });
  else endTask("bitwarden");
  paint();
}

/** ¿Se está desbloqueando ahora? (las conexiones esperan a que termine). */
export function bwBusy(): boolean {
  return !!busy;
}

export function bwState(team = false): BwSync {
  return team ? teamSt : st;
}

/** ¿La contraseña de esta conexión (o entrada) está en la bóveda de la empresa? */
export const ofTeam = (x: { vault?: string }): boolean => x.vault === "team";

/** Servidor, correo y CLI de cada bóveda. */
function cfgOf(team: boolean) {
  const mine = settings.bitwarden || { server: "https://vault.bitwarden.com", cli: "" };
  return team ? { server: settings.bitwardenTeam?.server || "", email: settings.bitwardenTeam?.email || "", cli: mine.cli } : { ...mine, email: mine.email || "" };
}
function setCfg(team: boolean, server: string, email: string) {
  update(team ? { bitwardenTeam: { server, email } } : { bitwarden: { ...(settings.bitwarden || { cli: "" }), server, email } });
}
const nameOf = (team: boolean) => (team ? "la bóveda de la empresa" : "Bitwarden");

export function onBwChange(fn: () => void) {
  listeners.push(fn);
}

/** 2.4: la cuenta abierta en la CLI de Drakode. */
let acc: BwAccount | null = null;
const NOBODY: BwAccount = { email: "", server: "", writable: false };
export async function account(fresh = false): Promise<BwAccount> {
  if (!acc || fresh) acc = await api.bwAccount(settings.bitwarden?.cli || "").then((a) => a || NOBODY).catch(() => null);
  return acc || NOBODY;
}
/** «correo · servidor» de la cuenta abierta, o "". */
export function accountText(a: { email: string; server: string } = acc || NOBODY): string {
  if (!a.email) return "";
  return `${a.email} · ${a.server.replace(/^https?:\/\//, "").replace(/^vault\./, "") || "bitwarden.com"}`;
}

/** Cierra la sesión de Bitwarden de Drakode (para entrar con otra cuenta). */
export async function logout(team = false): Promise<boolean> {
  if (!team && st.pending && !(await confirm("Hay cambios sin guardar en Bitwarden", `${st.pending === 1 ? "Un cambio espera" : `${st.pending} cambios esperan`} a que vuelva la red. Si cierras la sesión se pierden.`, "Cerrar igualmente", true))) return false;
  try {
    await api.bwLogout(settings.bitwarden?.cli || "", team);
  } catch (e) {
    toast(errMsg(e), "error");
    return false;
  }
  if (!team) acc = null;
  await refresh();
  return true;
}

/** Cambiar de cuenta: se elige servidor y correo, se cierra la de ahora y se entra en la otra. */
export async function changeAccount(): Promise<boolean> {
  const { chooseAccount } = await import("./bwaccount");
  const now = await account(true);
  const next = await chooseAccount(now);
  if (!next) return false;
  if (now.email && !(await logout())) return false;
  update({ bitwarden: { ...(settings.bitwarden || { cli: "" }), server: next.server, email: next.email } });
  acc = null;
  return unlock();
}

/** 2.5: elige la cuenta de la empresa, entra y carga el árbol «Equipo». */
export async function setupTeam(): Promise<boolean> {
  const { chooseTeam } = await import("./bwaccount");
  const next = await chooseTeam();
  if (!next) return false;
  const old = settings.bitwardenTeam;
  if (old && (old.server !== next.server || old.email !== next.email) && !(await logout(true))) return false;
  setCfg(true, next.server, next.email);
  if (await unlock(true)) return true;
  if (!old) update({ bitwardenTeam: null });
  return false;
}

/** Quita la bóveda de la empresa de Drakode (en Bitwarden no cambia nada). */
export async function removeTeam(): Promise<boolean> {
  if (!(await confirm("¿Quitar la bóveda de la empresa?", "Se cierra esa sesión en Drakode y sus conexiones salen del árbol «Equipo». En Bitwarden no cambia nada.", "Quitar", true))) return false;
  if (!(await logout(true))) return false;
  await api.bwTeamClear().catch((e) => toast(errMsg(e), "error"));
  await saveAccess([], true).catch(() => {});
  update({ bitwardenTeam: null });
  await reloadTree();
  return true;
}

async function reloadTree() {
  await app.remote.reloadConns();
  app.sidebar.connsChanged();
}

let loadingTeam: Promise<BwImportPlan> | null = null;
/** Lee la bóveda de la empresa y pone al día el árbol «Equipo». */
export function loadTeamVault(): Promise<BwImportPlan> {
  loadingTeam ||= (async () => {
    setTask({ id: "bw-equipo", label: "Cargando la bóveda de la empresa", progress: null });
    try {
      await sync(true, true);
      const plan = await api.bwTeamLoad();
      await saveAccess(plan.access || [], true).catch((e) => toast(`Los accesos de cada cliente no se han podido guardar: ${errMsg(e)}`, "error"));
      await reloadTree();
      return plan;
    } finally {
      endTask("bw-equipo");
      loadingTeam = null;
    }
  })();
  return loadingTeam;
}

/** ¿Alguna conexión usa Bitwarden? (si no, la llave se queda gris). */
function inUse(team?: boolean): boolean {
  return !!app.remote?.conns.some((c) => c.secretSource === "bitwarden" && (team === undefined || ofTeam(c) === team));
}

export function keyColor(): "green" | "amber" | "red" | "off" {
  if (!st.unlocked && !teamSt.unlocked) return inUse() ? "red" : "off";
  return (st.unlocked && st.offline) || (teamSt.unlocked && teamSt.offline) ? "amber" : "green";
}

export function keyTip(): string {
  if (busy) return `${busy.what}… ${Math.round((Date.now() - busy.since) / 1000)} s (puedes seguir trabajando)`;
  return [tipOf(st), settings.bitwardenTeam ? teamTip() : ""].filter(Boolean).join("\n");
}

function teamTip(): string {
  if (!teamSt.unlocked) return "Empresa: bloqueada";
  return `Empresa: desbloqueada · quedan ${teamSt.minutesLeft} min${teamSt.offline ? " · sin conexión, copia local" : ""}`;
}

function tipOf(st: BwSync): string {
  if (!st.unlocked) return inUse(false) ? "Bitwarden bloqueado: las contraseñas se piden a mano. Clic para desbloquear" : "Bitwarden: desbloquear y ver el estado";
  if (st.offline) return `Bitwarden sin conexión · se usa la copia local${st.lastOk ? ` (última sincronización ${st.lastOk})` : ""} · quedan ${st.minutesLeft} min`;
  return `Bitwarden desbloqueado · quedan ${st.minutesLeft} min${st.lastOk ? ` · sincronizado a las ${st.lastOk}` : ""}`;
}

function paint() {
  if (keyEl) {
    keyEl.dataset.bw = busy ? "busy" : keyColor();
    keyEl.setAttribute("data-tip", keyTip());
    keyEl.setAttribute("aria-label", keyTip());
  }
  listeners.forEach((f) => f());
}

/** La barra de título registra su botón aquí. */
export function attachKey(el: HTMLElement) {
  keyEl = el;
  paint();
  refresh();
  setTimeout(() => account().then(paint), 4000);
  // Minutos que quedan y caducidad: se mira cada minuto (sin llamar a bw).
  window.setInterval(refresh, 60 * 1000);
}

export async function refresh() {
  st = await api.bwState().catch(() => st);
  if (settings.bitwardenTeam || teamSt.unlocked) teamSt = await api.bwState(true).catch(() => teamSt);
  const open = st.unlocked || teamSt.unlocked;
  if (!open) stopAutoSync();
  else if (!syncTimer) startAutoSync();
  paint();
}

function startAutoSync() {
  stopAutoSync();
  if (settings.bwAutoSync === false) return;
  syncTimer = window.setInterval(() => {
    if (!st.unlocked && !teamSt.unlocked) return stopAutoSync();
    if (Date.now() - lastAutoSync < SYNC_EVERY - 5000) return;
    lastAutoSync = Date.now();
    if (st.unlocked) sync(true);
    if (teamSt.unlocked) sync(true, true);
  }, SYNC_EVERY);
}

function stopAutoSync() {
  clearInterval(syncTimer);
  syncTimer = 0;
}

/**
 * `bw sync`. Sin internet (VPN que lo corta) no es un error: la llave se pone
 * en ámbar y se sigue con la copia local.
 */
export async function sync(quiet = false, team = false): Promise<boolean> {
  if (!bwState(team).unlocked) {
    if (!quiet) toast(`Desbloquea ${nameOf(team)} para sincronizar`);
    return false;
  }
  if (!team) lastAutoSync = Date.now();
  if (!quiet) setBusy(`Sincronizando ${nameOf(team)}`);
  const now = await api.bwSync(team).catch(() => bwState(team));
  if (team) teamSt = now;
  else st = now;
  // El aviso de abajo habla de la bóveda que se ha sincronizado.
  const cur = now;
  if (!quiet) setBusy(null);
  paint();
  if (!quiet) {
    if (cur.offline) toast(`Sin conexión con el servidor de ${nameOf(team)}: se usa la copia local${cur.lastOk ? ` (última sincronización ${cur.lastOk})` : ""}`, "info", 6000);
    else toast(team ? `Bóveda de la empresa sincronizada (${cur.lastOk})` : `Bitwarden sincronizado (${cur.lastOk})`);
  }
  return !cur.offline;
}

/**
 * Pide la contraseña maestra (y el código si hace falta) y desbloquea 30 min.
 * 1.8: si ya se está desbloqueando (varias pestañas a la vez), se espera a ese
 * mismo desbloqueo en vez de volver a pedir la contraseña.
 */
export function unlock(team = false): Promise<boolean> {
  if (team && !settings.bitwardenTeam) return setupTeam();
  const now = unlocking.get(team);
  if (now) return now;
  const p = doUnlock(team).finally(() => {
    unlocking.delete(team);
    setBusy(null);
  });
  unlocking.set(team, p);
  return p;
}

/** Desde la bandeja: la tuya, o la de la empresa si es la única que se usa. */
export function unlockUsual() {
  return unlock(!!settings.bitwardenTeam && inUse(true) && !inUse(false));
}

async function doUnlock(team: boolean): Promise<boolean> {
  const cfg = cfgOf(team);
  const title = team ? "Desbloquear la bóveda de la empresa" : "Desbloquear Bitwarden";
  let email = cfg.email;
  if (!email) {
    const st0 = await api.bwStatus(cfg.server, cfg.cli, team).catch(() => null);
    if (st0 && !st0.installed) {
      toast("No encuentro la CLI de Bitwarden (bw). Instálala con «winget install Bitwarden.CLI» o indica dónde está en Ajustes › Bitwarden.", "error", 9000);
      return false;
    }
    if (st0?.status === "unauthenticated") {
      const e = await prompt(title, "Correo de la cuenta (solo la primera vez)", "", { okLabel: "Seguir" });
      if (!e) return false;
      email = e.trim();
      setCfg(team, cfg.server, email);
    }
  }
  const pw = await prompt(title, `Contraseña maestra de ${accountText({ email, server: cfg.server }) || "tu cuenta"} (no se guarda)`, "", { password: true, okLabel: "Desbloquear" });
  if (!pw) return false;
  setBusy(`Desbloqueando ${nameOf(team)}`);
  try {
    let call = () => api.bwUnlock(cfg.server, cfg.cli, email, pw, team);
    for (;;) {
      try {
        const r = await call();
        if (!r.unlocked) {
          toast("Bitwarden no se ha desbloqueado", "error");
          return false;
        }
        break;
      } catch (e) {
        if (errCode(e) !== "need_code") throw e;
        setBusy(null);
        const c = await prompt("Código de verificación", errMsg(e), "", { okLabel: "Seguir" });
        setBusy("Comprobando el código");
        if (!c || !c.trim()) {
          await api.bwLoginCancel(team).catch(() => {});
          return false;
        }
        call = () => api.bwLoginCode(c.trim(), team);
      }
    }
  } catch (e) {
    if (errCode(e) === "other_account") {
      // La sesión de Drakode es de otra cuenta: se dice cuál y se elige.
      setBusy(null);
      const [have, server] = errMsg(e).split("|");
      const r = await ask("Está abierta otra cuenta de Bitwarden", `Ahora: ${accountText({ email: have, server })}\nLa que has puesto: ${accountText({ email, server: cfg.server })}`, [
        { label: "Cancelar", value: "" },
        { label: "Seguir con la de ahora", value: "keep" },
        { label: "Entrar en la otra", value: "change", primary: true },
      ], "");
      if (r === "keep") setCfg(team, server, have);
      else if (r !== "change" || !(await logout(team))) return false;
      return doUnlock(team);
    }
    toast(errMsg(e), "error", 8000);
    await refresh();
    return false;
  }
  setBusy(null);
  if (!team) account(true).then(paint);
  await refresh();
  keyUnlocked(keyEl);
  if (team) {
    opened("Bóveda de la empresa abierta");
    // De paso se pone al día el árbol «Equipo» (sin esperar).
    loadTeamVault().catch((e) => toast(`El árbol «Equipo» no se ha podido actualizar: ${errMsg(e)}`, "error", 9000));
    return true;
  }
  opened("Bitwarden abierto");
  // Trae los cambios de la bóveda (sin bloquear: sin internet sigue con la copia local).
  sync(true).then((ok) => {
    if (!ok) toast(`Bitwarden sin conexión con el servidor: se usa la copia local${st.lastOk ? ` (última sincronización ${st.lastOk})` : ""}. Las contraseñas siguen funcionando.`, "info", 7000);
  });
  return true;
}

/** 2.6: la isla dice que ya está (isla.ts usa este módulo: se carga al hacer falta). */
const opened = (title: string) => import("./isla").then((m) => m.islaFlash({ icon: I.check, tone: "ok", title, sub: "Durante 30 min" }, 3000));

/** Bloquea una bóveda, o las dos si no se dice cuál. */
export async function lockNow(team?: boolean) {
  await api.bwLock(team).catch(() => {});
  await refresh();
  // La tuya lo dice la isla al ver que se ha cerrado, con su botón para volver a abrirla.
  if (team) toast("Bóveda de la empresa bloqueada");
}

/** Menú de la llave. */
export function keyMenu(x: number, y: number) {
  const items: MenuItem[] = [{ title: true, label: busy ? keyTip() : tipOf(st) }];
  const who = accountText();
  if (who) items.push({ label: `Cuenta: ${who}`, disabled: true, action: () => {} });
  else account(true);
  if (st.pending) items.push({ label: `${st.pending === 1 ? "1 cambio" : `${st.pending} cambios`} por guardar al volver la red`, disabled: true, action: () => {} });
  if (busy) {
    // Mientras gira, solo se informa (se puede seguir trabajando).
  } else if (st.unlocked) {
    items.push({ label: "Sincronizar ahora", action: () => sync(false) });
    items.push({ label: settings.bwAutoSync === false ? "Sincronizar cada 10 min (ahora: solo a mano)" : "✓ Sincronizar cada 10 min", action: () => {
      update({ bwAutoSync: settings.bwAutoSync === false });
      if (settings.bwAutoSync === false) stopAutoSync();
      else startAutoSync();
    } });
    items.push({ label: "Bloquear ya", action: () => lockNow(false) });
  } else {
    items.push({ label: "Desbloquear…", action: () => unlock() });
  }
  items.push({ separator: true, label: "" });
  if (!busy) items.push({ label: "Cambiar de cuenta…", action: () => changeAccount() });
  // 2.5: la bóveda de la empresa, si se usa.
  if (settings.bitwardenTeam && !busy) {
    items.push({ separator: true, label: "" }, { title: true, label: teamTip() });
    if (teamSt.unlocked) items.push(
      { label: "Actualizar el árbol «Equipo»", action: () => loadTeamVault().then((p) => toast(`Árbol «Equipo» al día: ${p.conns.length} conexiones`)).catch((e) => toast(errMsg(e), "error", 9000)) },
      { label: "Bloquear la de la empresa", action: () => lockNow(true) });
    else items.push({ label: "Desbloquear la de la empresa…", action: () => unlock(true) });
    items.push({ separator: true, label: "" });
  }
  items.push({ label: "Ajustes de Bitwarden…", action: () => import("./settingsview").then((m) => m.openSettings("bitwarden")) });
  contextMenu(x, y, items);
}

/** Dirección de la entrada en la web de la bóveda (bitwarden.com, .eu o Vaultwarden). */
function itemUrl(id: string, team: boolean): string {
  const server = (cfgOf(team).server || "https://vault.bitwarden.com").replace(/\/+$/, "");
  return `${server}/#/vault?itemId=${encodeURIComponent(id)}`;
}

export async function openItem(c: Conn) {
  if (c.secretSource !== "bitwarden" || !c.secretRef) {
    toast("Esta conexión no está enlazada a una entrada de Bitwarden");
    return;
  }
  await openEntry(c.secretRef, c.vault);
}

/** Abre una entrada de la bóveda en el navegador. */
export async function openEntry(id: string, vault = "") {
  const { openUrl } = await import("@tauri-apps/plugin-opener");
  await openUrl(itemUrl(id, vault === "team")).catch((e) => toast(errMsg(e), "error"));
}

/** Texto corto del motivo para el diálogo de contraseña. */
export async function whyManual(c: Conn): Promise<{ text: string; miss: BwMiss | null }> {
  if (c.secretSource !== "bitwarden") return { text: "", miss: null };
  const miss = await api.bwWhy(c.id).catch(() => null);
  if (!miss) {
    if (!bwState(ofTeam(c)).unlocked) {
      const message = ofTeam(c) ? "La bóveda de la empresa está bloqueada" : "Bitwarden está bloqueado";
      return { text: `${message}.`, miss: { code: "locked", message } };
    }
    return { text: "", miss: null };
  }
  return { text: `${miss.message}.`.replace(/\.\.$/, "."), miss };
}

/** Clic derecho › Copiar usuario / contraseña desde Bitwarden. */
export async function copyFromVault(c: Conn, field: "username" | "password") {
  if (c.secretSource !== "bitwarden") {
    if (field === "username" && c.user) {
      await writeClip(c.user).catch(() => {});
      toast("Usuario copiado");
    } else toast("Esta conexión no está enlazada a Bitwarden");
    return;
  }
  if (!bwState(ofTeam(c)).unlocked && !(await unlock(ofTeam(c)))) return;
  try {
    await api.bwCopy(c.id, field);
    toast(field === "password" ? "Contraseña copiada: se borra del portapapeles en 30 s" : "Usuario copiado");
  } catch (e) {
    if (errCode(e) === "locked" && (await unlock(ofTeam(c)))) return copyFromVault(c, field);
    toast(errMsg(e), "error");
  }
}

// ---------- 2.0: acceso del cliente (【ACCESO】) y ver la contraseña ----------

let accessCache: BwAccess[] | null = null;
/** 2.5: lo mismo, de la bóveda de la empresa. */
let teamAccess: BwAccess[] | null = null;
/** Lo de 【ACCESO】 de cada cliente, guardado al cargar el árbol desde Bitwarden. */
export async function clientAccess(client: string): Promise<BwAccess | null> {
  // Si no se puede leer, no se da por vacío: se intenta otra vez la próxima.
  if (!accessCache) accessCache = await api.loadStore<BwAccess[]>("bw-access").then((l) => l || []).catch(() => null);
  if (!teamAccess) teamAccess = await api.loadStore<BwAccess[]>("bw-access-equipo").then((l) => l || []).catch(() => null);
  return accessCached(client);
}
// Otra ventana ha cargado el árbol: lo de aquí ya no vale.
listen<string>("access-changed", (e) => {
  if (e.payload === getCurrentWindow().label) return;
  accessCache = teamAccess = null;
  clientAccess("");
}).catch(() => {});
export function accessCached(client: string): BwAccess | null {
  const k = client.trim().toLowerCase();
  const find = (l: BwAccess[] | null) => l?.find((a) => a.client.trim().toLowerCase() === k) || null;
  const mine = find(accessCache);
  const team = find(teamAccess);
  if (!mine || !team) return team || mine;
  // En las dos bóvedas: manda la de la empresa y se añade lo que solo está en la tuya.
  const join = (a: BwAccess["entries"] = [], b: BwAccess["entries"] = []) => [...a, ...b.filter((e) => !a.some((x) => x.name === e.name))];
  return { client: team.client, text: team.text || mine.text, entries: join(team.entries, mine.entries), creds: join(team.creds, mine.creds) };
}
/** Falla si no se puede guardar, y entonces sigue valiendo lo que había. */
export async function saveAccess(list: BwAccess[], team = false) {
  if (team) {
    await api.saveStore("bw-access-equipo", list);
    teamAccess = list;
  } else {
    await api.saveStore("bw-access", list);
    accessCache = list;
  }
}

/** Copia usuario o contraseña de una entrada que no es conexión (p. ej. la VPN del cliente). */
/** 2.1: menú con las credenciales de dentro del escritorio remoto («DENTRO DEL RDP:» de la guía). */
export function innerMenu(c: Conn): MenuItem[] {
  const out: MenuItem[] = [];
  for (const e of c.inner || []) {
    const short = e.name.split(">").pop()?.trim() || e.name;
    out.push({ title: true, label: short });
    out.push({ label: "Copiar usuario", action: () => copyItem(e.id, "username", short, e.vault) });
    out.push({ label: "Copiar contraseña (se borra a los 30 s)", action: () => copyItem(e.id, "password", short, e.vault) });
    if (e.note) out.push({ label: "Ver la nota", action: () => import("./clientcreds").then((m) => m.showNote(e)) });
  }
  return out;
}

export async function copyItem(itemId: string, field: "username" | "password", label: string, vault = ""): Promise<void> {
  const team = vault === "team";
  if (!itemId) return toast(`No encuentro la entrada «${label}» en la bóveda`, "error");
  if (!bwState(team).unlocked && !(await unlock(team))) return;
  try {
    await api.bwCopyItem(itemId, field, vault);
    toast(field === "password" ? `Contraseña de ${label} copiada: se borra en 30 s` : `Usuario de ${label} copiado`);
  } catch (e) {
    if (errCode(e) === "locked" && (await unlock(team))) return copyItem(itemId, field, label, vault);
    toast(errMsg(e), "error");
  }
}

/** Enseña la contraseña 15 s (solo al pedirlo con un clic; no se guarda). */
export async function revealPassword(c: Conn) {
  if (c.secretSource !== "bitwarden") return toast("Esta conexión no está enlazada a Bitwarden");
  if (!bwState(ofTeam(c)).unlocked && !(await unlock(ofTeam(c)))) return;
  try {
    const pw = await api.bwCopy(c.id, "password", true);
    const { modal } = await import("./ui");
    const field = h("div.fp", { style: { fontSize: "15px", userSelect: "all" } }, pw);
    const bar = h("div.reveal-bar");
    let close = () => {};
    const d = h("div.dialog.small", null,
      h("h2", null, `Contraseña · ${c.name}`),
      h("p.muted", null, "Se oculta sola en 15 segundos. No se guarda en ningún sitio."),
      field, bar,
      h("div.buttons", null, h("span.grow"),
        h("button.btn", { onclick: () => { copyFromVault(c, "password"); close(); } }, "Copiar"),
        h("button.btn.primary", { onclick: () => close() }, "Cerrar")));
    close = modal(d, () => close());
    const t = setTimeout(() => close(), 15000);
    const done = close;
    close = () => { clearTimeout(t); field.textContent = ""; done(); };
  } catch (e) {
    if (errCode(e) === "locked" && (await unlock(ofTeam(c)))) return revealPassword(c);
    toast(errMsg(e), "error");
  }
}
