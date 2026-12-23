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
import { api, BwMiss, BwSync, Conn } from "./api";
import { app } from "./app";
import { settings, update } from "./settings";
import { ask, contextMenu, MenuItem, prompt, toast } from "./ui";
import { keyUnlocked } from "./effects";
import { errCode, errMsg, h } from "./util";

let st: BwSync = { unlocked: false, minutesLeft: 0, lastOk: "", offline: false, error: "" };
let keyEl: HTMLElement | null = null;
let syncTimer = 0;
let lastAutoSync = 0;
const listeners: (() => void)[] = [];

const SYNC_EVERY = 10 * 60 * 1000;
/** 1.8: desbloqueo en segundo plano (bw tarda ~10-15 s): la llave gira y cuenta. */
let busy: { what: string; since: number } | null = null;
let busyTimer = 0;
let unlocking: Promise<boolean> | null = null;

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

export function bwState(): BwSync {
  return st;
}

export function onBwChange(fn: () => void) {
  listeners.push(fn);
}

/** ¿Alguna conexión usa Bitwarden? (si no, la llave se queda gris). */
function inUse(): boolean {
  return !!app.remote?.conns.some((c) => c.secretSource === "bitwarden");
}

export function keyColor(): "green" | "amber" | "red" | "off" {
  if (!st.unlocked) return inUse() ? "red" : "off";
  return st.offline ? "amber" : "green";
}

export function keyTip(): string {
  if (busy) return `${busy.what}… ${Math.round((Date.now() - busy.since) / 1000)} s (puedes seguir trabajando)`;
  if (!st.unlocked) return inUse() ? "Bitwarden bloqueado: las contraseñas se piden a mano. Clic para desbloquear" : "Bitwarden: desbloquear y ver el estado";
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
  // Minutos que quedan y caducidad: se mira cada minuto (sin llamar a bw).
  window.setInterval(refresh, 60 * 1000);
}

export async function refresh() {
  const was = st.unlocked;
  st = await api.bwState().catch(() => st);
  if (was && !st.unlocked) stopAutoSync();
  if (st.unlocked && !syncTimer) startAutoSync();
  paint();
}

function startAutoSync() {
  stopAutoSync();
  if (settings.bwAutoSync === false) return;
  syncTimer = window.setInterval(() => {
    if (!st.unlocked) return stopAutoSync();
    if (Date.now() - lastAutoSync < SYNC_EVERY - 5000) return;
    sync(true);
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
export async function sync(quiet = false): Promise<boolean> {
  if (!st.unlocked) {
    if (!quiet) toast("Desbloquea Bitwarden para sincronizar");
    return false;
  }
  lastAutoSync = Date.now();
  if (!quiet) setBusy("Sincronizando Bitwarden");
  st = await api.bwSync().catch(() => st);
  if (!quiet) setBusy(null);
  paint();
  if (!quiet) {
    if (st.offline) toast(`Sin conexión con el servidor de Bitwarden: se usa la copia local${st.lastOk ? ` (última sincronización ${st.lastOk})` : ""}`, "info", 6000);
    else toast(`Bitwarden sincronizado (${st.lastOk})`);
  }
  return !st.offline;
}

/**
 * Pide la contraseña maestra (y el código si hace falta) y desbloquea 30 min.
 * 1.8: si ya se está desbloqueando (varias pestañas a la vez), se espera a ese
 * mismo desbloqueo en vez de volver a pedir la contraseña.
 */
export function unlock(): Promise<boolean> {
  if (unlocking) return unlocking;
  unlocking = doUnlock().finally(() => {
    unlocking = null;
    setBusy(null);
  });
  return unlocking;
}

async function doUnlock(): Promise<boolean> {
  const cfg = settings.bitwarden || { server: "https://vault.bitwarden.com", cli: "" };
  let email = cfg.email || "";
  if (!email) {
    const st0 = await api.bwStatus(cfg.server, cfg.cli).catch(() => null);
    if (st0 && !st0.installed) {
      toast("No encuentro la CLI de Bitwarden (bw). Instálala con «winget install Bitwarden.CLI» o indica dónde está en Ajustes › Bitwarden.", "error", 9000);
      return false;
    }
    if (st0?.status === "unauthenticated") {
      const e = await prompt("Desbloquear Bitwarden", "Correo de la cuenta (solo la primera vez)", "", { okLabel: "Seguir" });
      if (!e) return false;
      email = e.trim();
      update({ bitwarden: { ...cfg, email } });
    }
  }
  const pw = await prompt("Desbloquear Bitwarden", `Contraseña maestra de ${email || "tu cuenta"} (no se guarda)`, "", { password: true, okLabel: "Desbloquear" });
  if (!pw) return false;
  setBusy("Desbloqueando Bitwarden");
  toast("Desbloqueando Bitwarden en segundo plano: puedes seguir trabajando (la llave gira)", "info", 3500);
  try {
    let call = () => api.bwUnlock(cfg.server, cfg.cli, email, pw);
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
          await api.bwLoginCancel().catch(() => {});
          return false;
        }
        call = () => api.bwLoginCode(c.trim());
      }
    }
  } catch (e) {
    toast(errMsg(e), "error", 8000);
    await refresh();
    return false;
  }
  setBusy(null);
  await refresh();
  keyUnlocked(keyEl);
  toast("Bitwarden desbloqueado durante 30 minutos");
  // Trae los cambios de la bóveda (sin bloquear: sin internet sigue con la copia local).
  sync(true).then((ok) => {
    if (!ok) toast(`Bitwarden sin conexión con el servidor: se usa la copia local${st.lastOk ? ` (última sincronización ${st.lastOk})` : ""}. Las contraseñas siguen funcionando.`, "info", 7000);
  });
  return true;
}

export async function lockNow() {
  await api.bwLock().catch(() => {});
  stopAutoSync();
  await refresh();
  toast("Bitwarden bloqueado");
}

/** Menú de la llave. */
export function keyMenu(x: number, y: number) {
  const items: MenuItem[] = [{ title: true, label: keyTip() }];
  if (busy) {
    // Mientras gira, solo se informa (se puede seguir trabajando).
  } else if (st.unlocked) {
    items.push({ label: "Sincronizar ahora", action: () => sync(false) });
    items.push({ label: settings.bwAutoSync === false ? "Sincronizar cada 10 min (ahora: solo a mano)" : "✓ Sincronizar cada 10 min", action: () => {
      update({ bwAutoSync: settings.bwAutoSync === false });
      if (settings.bwAutoSync === false) stopAutoSync();
      else startAutoSync();
    } });
    items.push({ label: "Bloquear ya", action: () => lockNow() });
  } else {
    items.push({ label: "Desbloquear…", action: () => unlock() });
  }
  items.push({ separator: true, label: "" });
  items.push({ label: "Ajustes de Bitwarden…", action: () => import("./settingsview").then((m) => m.openSettings("bitwarden")) });
  contextMenu(x, y, items);
}

/** Dirección de la entrada en la web de la bóveda (bitwarden.com, .eu o Vaultwarden). */
function itemUrl(id: string): string {
  const server = (settings.bitwarden?.server || "https://vault.bitwarden.com").replace(/\/+$/, "");
  return `${server}/#/vault?itemId=${encodeURIComponent(id)}`;
}

export async function openItem(c: Conn) {
  if (c.secretSource !== "bitwarden" || !c.secretRef) {
    toast("Esta conexión no está enlazada a una entrada de Bitwarden");
    return;
  }
  await openEntry(c.secretRef);
}

/** Abre una entrada de la bóveda en el navegador. */
export async function openEntry(id: string) {
  const { openUrl } = await import("@tauri-apps/plugin-opener");
  await openUrl(itemUrl(id)).catch((e) => toast(errMsg(e), "error"));
}

/** Texto corto del motivo para el diálogo de contraseña. */
export async function whyManual(c: Conn): Promise<{ text: string; miss: BwMiss | null }> {
  if (c.secretSource !== "bitwarden") return { text: "", miss: null };
  const miss = await api.bwWhy(c.id).catch(() => null);
  if (!miss) {
    if (!st.unlocked) return { text: "Bitwarden está bloqueado.", miss: { code: "locked", message: "Bitwarden está bloqueado" } };
    return { text: "", miss: null };
  }
  return { text: `${miss.message}.`.replace(/\.\.$/, "."), miss };
}

/**
 * Antes de pedir la contraseña a mano de una conexión enlazada a Bitwarden:
 * dice por qué y ofrece arreglarlo. Devuelve "retry" si se arregló (hay que
 * volver a conectar sin contraseña), "manual" para escribirla a mano o
 * "cancel".
 */
export async function explainAndFix(c: Conn): Promise<"retry" | "manual" | "cancel"> {
  const { text, miss } = await whyManual(c);
  if (!miss) return "manual";
  const fix: Record<string, string> = {
    locked: "Desbloquear Bitwarden",
    not_found: "Sincronizar y reintentar",
    bw_error: "Sincronizar y reintentar",
    timeout: "Reintentar",
    mismatch: "Abrir la entrada",
    not_linked: "Ajustes de Bitwarden",
  };
  const label = fix[miss.code] || "Reintentar";
  const r = await ask(`Contraseña de ${c.name}`, `Bitwarden no ha dado la contraseña: ${text}`, [
    { label: "Cancelar", value: "cancel" },
    { label: "Escribirla a mano", value: "manual" },
    { label, value: "fix", primary: true },
  ], "cancel");
  if (r !== "fix") return r as "manual" | "cancel";
  if (miss.code === "locked") return (await unlock()) ? "retry" : "cancel";
  if (miss.code === "not_found" || miss.code === "bw_error") {
    await sync(false);
    return "retry";
  }
  if (miss.code === "mismatch") {
    await openItem(c);
    return "cancel";
  }
  if (miss.code === "not_linked") {
    import("./settingsview").then((m) => m.openSettings("bitwarden"));
    return "cancel";
  }
  return "retry";
}

/**
 * El servidor dijo «contraseña incorrecta» con la de Bitwarden: primero se
 * sincroniza (puede que la cambiaran en la bóveda) y se reintenta una vez; si
 * sigue fallando, se ofrece abrir la entrada para corregirla.
 */
const retried = new Set<string>();
export async function onAuthFailed(c: Conn): Promise<"retry" | "manual" | "cancel"> {
  if (c.secretSource !== "bitwarden" || !st.unlocked) return "manual";
  if (!retried.has(c.id)) {
    retried.add(c.id);
    setTimeout(() => retried.delete(c.id), 60 * 1000);
    toast("El equipo no aceptó la contraseña de Bitwarden: sincronizo y lo intento otra vez…", "info", 5000);
    await sync(true);
    return "retry";
  }
  retried.delete(c.id);
  const r = await ask(`Autenticación fallida en ${c.name}`, `El equipo no acepta el usuario o la contraseña de la entrada de Bitwarden (ya sincronizada). Puede que haya cambiado: ábrela para comprobarla.`, [
    { label: "Cancelar", value: "cancel" },
    { label: "Escribirla a mano", value: "manual" },
    { label: "Abrir la entrada de Bitwarden", value: "open", primary: true },
  ], "cancel");
  if (r === "open") {
    await openItem(c);
    return "cancel";
  }
  return r as "manual" | "cancel";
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
  if (!st.unlocked && !(await unlock())) return;
  try {
    await api.bwCopy(c.id, field);
    toast(field === "password" ? "Contraseña copiada: se borra del portapapeles en 30 s" : "Usuario copiado");
  } catch (e) {
    if (errCode(e) === "locked" && (await unlock())) return copyFromVault(c, field);
    toast(errMsg(e), "error");
  }
}

// ---------- 2.0: acceso del cliente (【ACCESO】) y ver la contraseña ----------

let accessCache: import("./api").BwAccess[] | null = null;
/** Lo de 【ACCESO】 de cada cliente, guardado al cargar el árbol desde Bitwarden. */
export async function clientAccess(client: string): Promise<import("./api").BwAccess | null> {
  // Si no se puede leer, no se da por vacío: se intenta otra vez la próxima.
  if (!accessCache) accessCache = await api.loadStore<import("./api").BwAccess[]>("bw-access").then((l) => l || []).catch(() => null);
  return accessCached(client);
}
// Otra ventana ha cargado el árbol: lo de aquí ya no vale.
listen<string>("access-changed", (e) => {
  if (e.payload === getCurrentWindow().label) return;
  accessCache = null;
  clientAccess("");
}).catch(() => {});
export function accessCached(client: string): import("./api").BwAccess | null {
  const k = client.trim().toLowerCase();
  return accessCache?.find((a) => a.client.trim().toLowerCase() === k) || null;
}
/** Falla si no se puede guardar, y entonces sigue valiendo lo que había. */
export async function saveAccess(list: import("./api").BwAccess[]) {
  await api.saveStore("bw-access", list);
  accessCache = list;
}

/** Copia usuario o contraseña de una entrada que no es conexión (p. ej. la VPN del cliente). */
/** 2.1: menú con las credenciales de dentro del escritorio remoto («DENTRO DEL RDP:» de la guía). */
export function innerMenu(c: Conn): MenuItem[] {
  const out: MenuItem[] = [];
  for (const e of c.inner || []) {
    const short = e.name.split(">").pop()?.trim() || e.name;
    out.push({ title: true, label: short });
    out.push({ label: "Copiar usuario", action: () => copyItem(e.id, "username", short) });
    out.push({ label: "Copiar contraseña (se borra a los 30 s)", action: () => copyItem(e.id, "password", short) });
    if (e.note) out.push({ label: "Ver la nota", action: () => import("./clientcreds").then((m) => m.showNote(e)) });
  }
  return out;
}

export async function copyItem(itemId: string, field: "username" | "password", label: string) {
  if (!itemId) return toast(`No encuentro la entrada «${label}» en la bóveda`, "error");
  if (!st.unlocked && !(await unlock())) return;
  try {
    await api.bwCopyItem(itemId, field);
    toast(field === "password" ? `Contraseña de ${label} copiada: se borra en 30 s` : `Usuario de ${label} copiado`);
  } catch (e) {
    if (errCode(e) === "locked" && (await unlock())) return copyItem(itemId, field, label);
    toast(errMsg(e), "error");
  }
}

/** Enseña la contraseña 15 s (solo al pedirlo con un clic; no se guarda). */
export async function revealPassword(c: Conn) {
  if (c.secretSource !== "bitwarden") return toast("Esta conexión no está enlazada a Bitwarden");
  if (!st.unlocked && !(await unlock())) return;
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
    if (errCode(e) === "locked" && (await unlock())) return revealPassword(c);
    toast(errMsg(e), "error");
  }
}
