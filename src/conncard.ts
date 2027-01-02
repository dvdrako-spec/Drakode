// Ficha de una conexión. Al pasar el ratón sale para mirar; desde la 2.3, un
// clic la deja fija: copiar la IP, el usuario y la contraseña, verla 15 s y
// corregir los datos sin abrir el formulario. La contraseña se lee de
// Bitwarden al pedirla y no se guarda.
import { hopConn } from "./route";
import { api, Conn } from "./api";
import { app } from "./app";
import { unlock, bwState, ofTeam, accessCached, copyFromVault, openItem } from "./bwkey";
import { credRow } from "./clientcreds";
import { writeClip } from "./clip";
import { connMenuFor, connState, openConn } from "./connections";
import { addressOf, editable, editInPlace, linkEntry, saveAddress, saveUser } from "./connedit";
import { failReason, lastUsed, whenText } from "./connstate";
import { connKind, connTile, KIND_LABEL, kindSvg } from "./conntype";
import { deviceType, DEVICE_LABEL } from "./fileicon";
import { stripClient } from "./group";
import { I } from "./icons";
import { displayName } from "./names";
import { settings } from "./settings";
import { iconButton, toast } from "./ui";
import { clear, errCode, errMsg, h } from "./util";

type Menu = (x: number, y: number) => void;
const REVEAL_MS = 15000;

let timer: number | undefined;
let cardEl: HTMLElement | null = null;
let pinned = false;

const overlay = () => document.dispatchEvent(new Event("drakode-overlay"));

/** ¿Hay un diálogo o un menú encima de la ficha? (isDialogOpen cuenta también la propia ficha). */
const covered = () => !!document.querySelector("body > .scrim, body > .qo-scrim, body > .menu, body > .popover");

export function hideCard() {
  clearTimeout(timer);
  if (!cardEl) return;
  const el = cardEl;
  const was = pinned;
  cardEl = null;
  pinned = false;
  el.remove();
  if (was) overlay();
}

/** 2.1: la ficha se queda si el ratón pasa a ella (tiene botones). */
export function leaveSoon() {
  if (pinned) return;
  clearTimeout(timer);
  timer = window.setTimeout(() => {
    if (!pinned && !cardEl?.matches(":hover")) hideCard();
  }, 220);
}

/** Al abrir una conexión el ratón sigue en su fila: la ficha taparía la pestaña. */
let opened = { ids: [] as string[], at: 0 };
export function justOpened(...ids: string[]) {
  hideCard();
  opened = { ids, at: Date.now() };
}

export function scheduleCard(row: HTMLElement, c: Conn, menu: Menu, all: Conn[] = [c]) {
  if (pinned || (opened.ids.includes(c.id) && Date.now() - opened.at < 6000)) return;
  hideCard();
  timer = window.setTimeout(() => {
    if (row.isConnected && row.matches(":hover") && !covered()) show(row.getBoundingClientRect(), c, menu, false, all);
  }, 550);
}

/** Un clic: se espera un momento por si es el primero de un doble clic. */
export function pinSoon(row: HTMLElement, c: Conn, menu: Menu, all: Conn[] = [c]) {
  clearTimeout(timer);
  // El árbol se puede repintar mientras tanto: se guarda dónde estaba la fila.
  const at = row.getBoundingClientRect();
  timer = window.setTimeout(() => show(at, c, menu, true, all), 200);
}

/** Ficha fija en el centro (desde el buscador). */
export function openCard(c: Conn) {
  show(null, c, (x, y) => connMenuFor(c, x, y), true);
}

function copy(text: string, what: string) {
  writeClip(text).then((ok) => toast(ok ? `${what} copiad${/a$|ón$|IP/.test(what) ? "a" : "o"}` : "No se pudo copiar", ok ? "info" : "error")).catch(() => {});
}

/** Fila de la contraseña: puntos, ojo (15 s) y copiar; o el enlace para elegir la entrada. */
export function secretCell(c: Conn, changed: () => void): HTMLElement {
  if (c.protocol === "ssh" && c.auth === "key") return h("span.cc-val", null, "Clave SSH");
  if (c.protocol === "ssh" && c.auth === "agent") return h("span.cc-val", null, "Agente SSH");
  if (c.secretSource !== "bitwarden" || !c.secretRef) {
    if (!editable(c)) return h("span.cc-val.muted", null, "Se pide al conectar");
    return h("button.cc-link", { onclick: async (e: MouseEvent) => { e.stopPropagation(); if (await linkEntry(c)) changed(); } }, "Elegir entrada de Bitwarden");
  }
  const val = h("span.cc-val.mono", null, "••••••••");
  let left = 0;
  let tick: number | undefined;
  const hide = () => {
    clearInterval(tick);
    left = 0;
    val.textContent = "••••••••";
    val.classList.remove("shown");
    eye.classList.remove("on");
  };
  const reveal = async (): Promise<void> => {
    if (left) return hide();
    if (settings.demoMode) return toast("En el modo demo no se enseñan contraseñas");
    if (!bwState(ofTeam(c)).unlocked && !(await unlock(ofTeam(c)))) return;
    eye.classList.add("on");
    try {
      const pw = await api.bwCopy(c.id, "password", true);
      if (!val.isConnected) return;
      const secs = h("small");
      const paint = () => (secs.textContent = `se oculta en ${left} s`);
      left = REVEAL_MS / 1000;
      clear(val);
      val.classList.add("shown");
      val.append(h("span.cc-pw", null, pw), secs);
      paint();
      tick = window.setInterval(() => {
        left--;
        if (left <= 0 || !val.isConnected) hide();
        else paint();
      }, 1000);
    } catch (e) {
      hide();
      if (errCode(e) === "locked" && (await unlock(ofTeam(c)))) return reveal();
      toast(errMsg(e), "error");
    }
  };
  const eye = iconButton(I.eye, "Ver la contraseña 15 s", null, (e) => { e.stopPropagation(); reveal(); }, "icon-btn");
  const cp = iconButton(I.copy, "Copiar la contraseña (se borra a los 30 s)", null, (e) => { e.stopPropagation(); copyFromVault(c, "password"); }, "icon-btn");
  return h("span.cc-secret", null, val, eye, cp);
}

/** `all`: las conexiones de su equipo; la ficha enseña una y deja pasar a las otras. */
function show(at: DOMRect | null, c0: Conn, menu: Menu, pin: boolean, all: Conn[] = [c0]) {
  hideCard();
  const el = h(`div.conn-card${pin ? ".pinned" : ""}`, { role: "dialog", onmouseleave: () => leaveSoon() });
  cardEl = el;
  pinned = pin;
  const draw = () => {
    if (cardEl !== el) return;
    const c = app.remote.conns.find((x) => x.id === c0.id);
    if (!c) return hideCard();
    el.setAttribute("aria-label", `Ficha de ${displayName(c.name)}`);
    clear(el);
    el.append(...body(c, c0 === all[0] && all.length === 1 ? menu : (x, y) => connMenuFor(c, x, y), draw).filter((x): x is HTMLElement => !!x));
    if (all.length > 1) el.querySelector(".cc-head")?.after(h("div.cc-tabs", { role: "group", "aria-label": "Accesos del equipo" }, ...all.map((x) => {
      const same = all.filter((y) => y.protocol === x.protocol).length > 1;
      const b = h(`button.cc-tab.k-${connKind(x)}`, { type: "button", "aria-pressed": String(x.id === c.id), onclick: () => { c0 = x; draw(); } });
      b.innerHTML = kindSvg(connKind(x));
      b.append(h("span", null, `${({ ssh: "SSH", rdp: "Windows", web: "Web", sql: "SQL" } as Record<string, string>)[x.protocol] || ""}${same ? ` · ${x.user || "sin usuario"}` : ""}`));
      return b;
    })));
  };
  draw();
  if (!el.childNodes.length) return;
  document.body.appendChild(el);
  place(el, at);
  if (pin) overlay();
}

function place(el: HTMLElement, r: DOMRect | null) {
  const cr = el.getBoundingClientRect();
  let left = r ? r.right + 8 : (window.innerWidth - cr.width) / 2;
  if (r && left + cr.width > window.innerWidth - 8) left = Math.max(8, r.left - cr.width - 8);
  let top = r ? r.top - 6 : Math.max(60, (window.innerHeight - cr.height) / 3);
  if (top + cr.height > window.innerHeight - 8) top = window.innerHeight - cr.height - 8;
  el.style.left = `${left}px`;
  el.style.top = `${Math.max(8, top)}px`;
}

function body(c: Conn, menu: Menu, redraw: () => void): (HTMLElement | null)[] {
  const p = c.protocol || "ssh";
  const client = (c.group || "").split("/")[0].trim();
  const where = (c.group || "").split("/").map((x) => displayName(x.trim())).filter(Boolean).join(" › ");
  const dev = deviceType(c);
  const state = connState(c);
  const fail = failReason(c.id);
  const can = editable(c);
  const acc = client ? accessCached(client) : null;

  const line = (label: string, val: HTMLElement, ...btns: (HTMLElement | null)[]) => h("div.cc-line", null, h("span.cc-key", null, label), val, ...btns);
  const field = (label: string, what: string, value: string, empty: string, save: (v: string) => Promise<boolean>) => {
    const val = h(`span.cc-val.mono${value ? "" : ".muted"}`, { title: value }, value || empty);
    return line(label, val,
      can ? iconButton(I.rename, `Corregir ${what}`, null, () => editInPlace(val, value, label, save, redraw), "icon-btn") : null,
      value ? iconButton(I.copy, `Copiar ${what}`, null, () => copy(value, label), "icon-btn") : null);
  };
  const lines: (HTMLElement | null)[] = [];
  if (p !== "cred") lines.push(field(p === "web" ? "Dirección" : "IP", p === "web" ? "la dirección" : "la IP", addressOf(c), "Falta", (v) => saveAddress(c, v)));
  if (p !== "web" || c.user) lines.push(field("Usuario", "el usuario", c.user, "Falta", (v) => saveUser(c, v)));
  lines.push(line("Contraseña", secretCell(c, redraw)));
  const via = hopConn(c);
  if (via) lines.push(line("Pasa por", h("span.cc-val", null, displayName(via.name))));
  if (c.tunnels?.length) lines.push(line("Túneles", h("span.cc-val", null, String(c.tunnels.length))));

  const kind = `${KIND_LABEL[connKind(c)]}${dev && DEVICE_LABEL[dev] && !["web", "linux", "windows"].includes(dev) ? " · " + DEVICE_LABEL[dev] : ""}`;
  const status = state === "on" ? "Conectada" : state === "fail" ? `Falló${fail ? ": " + fail : ""}` : lastUsed(c.id) ? whenText(lastUsed(c.id)) : "Sin abrir";
  const btn = (label: string, fn: (b: HTMLElement) => void, primary = false) => {
    const b: HTMLElement = h(`button.cc-btn${primary ? ".primary" : ""}`, { onclick: (e: MouseEvent) => { e.stopPropagation(); fn(b); } }, label);
    return b;
  };
  let access: HTMLElement | null = null;
  if (acc?.text) {
    let first = acc.text.split("\n").find((l) => l.trim()) || "";
    if (settings.demoMode && demoMod) first = demoMod.demoText(first);
    access = h("div.cc-access", null, h("span.cc-label", null, "Acceso"), first.trim());
  }
  return [
    h("div.cc-head", null, connTile(c, "lg"), h("div.cc-title", null, h("b", null, stripClient(displayName(c.name), displayName(client))), where ? h("span", null, where) : null)),
    h("div.cc-lines", null, ...lines),
    h("div.cc-foot", null, h("span", null, `${kind} · ${status}`), c.secretSource === "bitwarden" && c.secretRef ? h("button.cc-link", { onclick: () => openItem(c) }, "Abrir en Bitwarden") : null),
    c.notes ? h("div.cc-notes", null, h("div.cc-label", null, "Guía"), c.notes.split("\n").slice(0, 6).join("\n").slice(0, 320)) : null,
    c.inner?.length ? h("div.cc-inner", null, h("span.cc-label", null, "Dentro del servidor"), ...c.inner.map(credRow)) : null,
    access,
    p === "cred" ? null : h("div.cc-actions", null,
      btn(state === "on" ? "Ir a la sesión" : "Conectar", () => { hideCard(); openConn(c); }, true),
      p === "ssh" ? btn("Archivos", () => { hideCard(); import("./filestab").then((m) => m.openFiles(c.id)); }) : null,
      acc?.text ? btn("Copiar acceso", () => copy(acc.text, "Información")) : null,
      h("span.grow"),
      btn("⋯", (b) => { const r = b.getBoundingClientRect(); hideCard(); menu(r.left, r.bottom + 4); })),
  ];
}

let demoMod: typeof import("./anon") | null = null;
import("./anon").then((m) => (demoMod = m));

/** Un atajo (Ctrl K, Ctrl Tab…) cierra la ficha y sigue su camino; copiar y pegar no. */
export function shortcutOverCard(e: KeyboardEvent) {
  if (!pinned || covered()) return;
  const edit = /^[acvxz]$/i.test(e.key);
  if (((e.ctrlKey || e.metaKey) && !edit && !["Control", "Meta", "Shift", "Alt"].includes(e.key)) || /^F\d+$/.test(e.key)) hideCard();
}

document.addEventListener("mousedown", (e) => {
  // Con un diálogo encima (elegir la entrada, desbloquear) la ficha espera debajo.
  if (cardEl?.contains(e.target as Node) || (pinned && covered())) return;
  hideCard();
}, true);
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !pinned || covered() || (e.target as HTMLElement).closest?.(".inline-edit")) return;
  e.preventDefault();
  e.stopPropagation();
  hideCard();
}, true);
window.addEventListener("blur", () => {
  if (!pinned) hideCard();
});
