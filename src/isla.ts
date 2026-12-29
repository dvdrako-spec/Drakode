// 2.6: la isla. Una sola pieza en la barra de título que cambia de forma con lo
// que pasa: conectar, subir, desbloquear Bitwarden, una sesión que se corta en
// otra pestaña, los avisos… En reposo dice cuántas sesiones hay; al tocarla se
// abre con las sesiones, lo que está en marcha y los últimos avisos.
//
// - Crece unos segundos y después se queda del alto de la barra, para no tapar
//   la sesión. Sobre una pestaña web (un navegador nativo que se pinta encima)
//   solo crece a lo ancho.
// - Si pasan dos cosas a la vez, la segunda sale en una burbuja al lado.
import { app } from "./app";
import { Away, initAway, noteAway } from "./away";
import { bwState, onBwChange, sync, unlock } from "./bwkey";
import { connKind, kindSvg } from "./conntype";
import { hhmm } from "./connstate";
import { stripClient } from "./group";
import { fxOn } from "./effects";
import { I } from "./icons";
import { displayName } from "./names";
import { onPending, pend, pendingList, solvedToday, unpend } from "./pending";
import { P } from "./presentstate";
import { settings } from "./settings";
import type { Tab } from "./tabs";
import { allTasks, onTasks, type Task } from "./tasks";
import { onTunnels, openTunnels, tunnelCount } from "./tunnelspanel";
import { markNoticesSeen, noticeBadge, notices, noticesPanel, onNotices, setToastView, toast, type ToastSpec } from "./ui";
import { h, svg } from "./util";

type Tone = "ok" | "warn" | "bad" | "plain";
type Action = [label: string, run: () => void, main?: boolean];

export interface Thing {
  id: string;
  icon: string;
  tone: Tone;
  title: string;
  sub?: string;
  /** Lo que dice cuando ya no ocupa más que la barra. */
  short?: string;
  /** Anillo: 0 a 1, o null si no se sabe cuánto falta. */
  ring?: number | null;
  /** Barra con su tanto por ciento: 0 a 1. */
  bar?: number;
  actions?: Action[];
  /** La pestaña de la que habla: si se tiene delante, no hace falta decirlo. */
  behind?: Tab;
  /** Al contrario: solo importa mientras se tiene delante. */
  front?: Tab;
  /** Espera una decisión: recogida, al tocarla vuelve a crecer con sus botones. */
  again?: boolean;
  /** Cuánto se queda grande (ms). */
  tall?: number;
  /** Va delante de lo demás. */
  rank: number;
}

/** Lo que se queda grande antes de recogerse en la barra. */
const TALL_MS = 5000;

interface Live { t: Thing; since: number }
interface Note { n: number; msg?: string; el: HTMLElement; left: number; from: number; timer: number }

const things = new Map<string, Live>();
const notes: Note[] = [];
let flash: { t: Thing; timer: number } | null = null;
let serial = 0;
let open = false;
/** Abierta para contar lo que pasó mientras no se estaba. */
let showAway = false;
let away: Away | null = null;
let root: HTMLElement | null = null;
let isla: HTMLElement;
let sat: HTMLElement;
let gap: HTMLElement;
let shown = "";
let body: HTMLElement | null = null;
let shrinkTimer = 0;

/** `app.ws` aún no existe mientras se monta la ventana. */
let ready = false;
const sessions = () => (ready ? app.ws.allTabs() : []);
const plural = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
const inFront = (t: Tab) => t.group?.active === t;

// ---------- lo que cuentan los demás ----------

/** Algo que está pasando. Con el mismo `id` se actualiza sin volver a crecer. */
export function islaPut(t: Thing) {
  const old = things.get(t.id);
  things.set(t.id, { t, since: old && old.t.title === t.title ? old.since : Date.now() });
  render();
}

export function islaDrop(id: string) {
  if (things.delete(id)) render();
}

/** Algo que acaba de pasar: se enseña un momento y se va. */
export function islaFlash(t: Omit<Thing, "id" | "rank">, ms = 2400) {
  if (P.quiet) return;
  if (flash) clearTimeout(flash.timer);
  const mine = { t: { ...t, id: `ya:${++serial}`, rank: 9 }, timer: 0 };
  mine.timer = window.setTimeout(() => {
    if (flash === mine) flash = null;
    render();
  }, ms);
  flash = mine;
  render();
}

/** Una sesión de otra pestaña se ha cortado. `note` cambia con la cuenta atrás. */
export function islaCut(tab: Tab, icon: string, name: string, note: string, act: Action) {
  islaPut({ id: `corte:${tab.id}`, icon, tone: "bad", rank: 4, behind: tab, title: `${name} se ha cortado`, sub: note, short: `${name}, cortada`, actions: [act] });
}
/** Ya no está cortada: si ha vuelto y no se tiene delante, se dice. */
export function islaUncut(tab: Tab, name = "") {
  const was = things.has(`corte:${tab.id}`);
  islaDrop(`corte:${tab.id}`);
  if (was && name && !inFront(tab)) islaFlash({ icon: I.check, tone: "ok", title: `${name} ha vuelto`, actions: [["Ver", () => app.ws.activate(tab)]] }, 4000);
}

// ---------- avisos ----------

function pushNote(s: ToastSpec) {
  const n = ++serial;
  const gone = () => {
    const i = notes.findIndex((x) => x.n === n);
    if (i < 0) return;
    clearTimeout(notes[i].timer);
    notes.splice(i, 1);
    render();
  };
  const [first, ...rest] = s.msg.split("\n");
  const el = h(`div.isl-r.toast${s.kind === "error" ? ".error" : ""}${s.actions.length > 1 ? ".many" : ""}`, { role: s.kind === "error" ? "alert" : "status" },
    badge(s.kind === "error" ? I.alert : rest.length ? I.bell : I.info, s.kind === "error" ? "bad" : "plain"),
    h("span.isl-t", null, rest.length ? h("b", null, first) : first, rest.length ? h("small", null, `\n${rest.join("\n")}`) : null),
    s.actions.length ? h("span.isl-b", null, ...s.actions.map(([label, fn], i) => h(`button.btn.small${i ? "" : ".primary"}`, { type: "button", onclick: () => { gone(); fn(); } }, label))) : null,
    h("button.t-x", { type: "button", "aria-label": "Cerrar aviso", onclick: gone }, svg(I.x)));
  pauseTop();
  notes.push({ n, msg: s.msg, el, left: s.ms, from: 0, timer: 0 });
  while (notes.length > 3) clearTimeout(notes.shift()!.timer);
  render();
}

/** Quita un aviso que ya no viene a cuento, sin esperar a que se vaya solo. */
export function islaUnsay(msg: string) {
  const i = notes.findIndex((x) => x.msg === msg);
  if (i < 0) return;
  clearTimeout(notes[i].timer);
  notes.splice(i, 1);
  render();
}

/** El que tapa a otro le para el reloj: al irse, el de debajo vuelve con lo que le quedaba. */
function pauseTop() {
  const t = notes[notes.length - 1];
  if (!t || !t.from) return;
  clearTimeout(t.timer);
  t.left -= Date.now() - t.from;
  t.from = 0;
  if (t.left < 900) notes.pop();
}
function runTop() {
  const t = notes[notes.length - 1];
  if (!t || t.from || open || root?.matches(":hover")) return;
  t.from = Date.now();
  t.timer = window.setTimeout(() => {
    const i = notes.indexOf(t);
    if (i >= 0) notes.splice(i, 1);
    render();
  }, Math.max(t.left, 900));
}

// ---------- dibujar ----------

const badge = (icon: string, tone: Tone) => h(`span.isl-i.${tone}`, null, svg(icon));

function ringEl(v: number | null, tone: Tone): HTMLElement {
  const el = h(`span.isl-ring.${tone}${v === null ? ".spin" : ""}`, { "aria-hidden": "true" });
  el.innerHTML = `<svg viewBox="0 0 34 34"><circle cx="17" cy="17" r="13"/><circle class="on" cx="17" cy="17" r="13" stroke-dasharray="${(v ?? 0.3) * 81.7} 82" transform="rotate(-90 17 17)"/></svg>`;
  return el;
}

/** Una cosa, grande o recogida. Lleva `data-*` para actualizarla sin volver a dibujarla. */
function thingEl(t: Thing, tall: boolean): HTMLElement {
  const bar = t.bar === undefined ? null : h("span.isl-bar", null, h("i"));
  const pct = t.bar === undefined ? null : h("small.isl-n");
  const text = tall && t.sub !== undefined ? h("span.isl-t", null, h("b", null, t.title), h("small.isl-sub", null, t.sub)) : h("b.isl-t", null, tall ? t.title : t.short || t.title);
  return h(`div.isl-r${tall ? "" : ".low"}`, null, badge(t.icon, t.tone), text, bar, pct,
    t.ring === undefined ? null : ringEl(t.ring, t.tone),
    tall && t.actions?.length ? h("span.isl-b", null, ...t.actions.map(([label, run, main]) => h(`button.btn.small${main ? ".primary" : ""}`, { type: "button", onclick: run }, label))) : null);
}

function update(el: HTMLElement, t: Thing, tall: boolean) {
  const set = (sel: string, text: string) => {
    const x = el.querySelector(sel);
    if (x && x.textContent !== text) x.textContent = text;
  };
  if (tall && t.sub !== undefined) set(".isl-sub", t.sub);
  else set("b.isl-t", tall ? t.title : t.short || t.title);
  if (t.bar !== undefined) {
    el.querySelector<HTMLElement>(".isl-bar i")!.style.width = `${t.bar * 100}%`;
    set(".isl-n", `${Math.round(t.bar * 100)} %`);
  }
  if (typeof t.ring === "number") el.querySelector(".isl-ring .on")?.setAttribute("stroke-dasharray", `${t.ring * 81.7} 82`);
}

function restEl(): HTMLElement {
  const live = sessions().filter((t) => t.live()).length;
  const tun = tunnelCount();
  const b = noticeBadge();
  const text = [
    live ? plural(live, "sesión", "sesiones") : "Sin sesiones",
    tun.bad ? plural(tun.bad, "túnel no llega", "túneles no llegan") : "",
    pendingList().length ? plural(pendingList().length, "cosa por resolver", "cosas por resolver") : "",
    b.n ? plural(b.n, "aviso", "avisos") : "",
  ].filter(Boolean).join(", ");
  return h("button.isl-r.low.rest", { type: "button", "aria-expanded": "false", title: text, "aria-label": `${text}. Ver lo que está en marcha`, onclick: () => setOpen(true) },
    // 2.7: en reposo, solo los números; lo demás se dice al tocarla o con el ratón encima.
    h(`i.isl-dot${tun.bad || b.error ? ".bad" : live ? ".on" : ""}`), String(live),
    pendingList().length ? h("span.isl-pend", null, svg(I.alert), String(pendingList().length)) : null,
    b.n ? h("span.isl-bell", null, svg(I.bell), String(b.n)) : null);
}

const doRow = (icon: string, tone: Tone, title: string, sub: string, act?: [string, () => void]) => h("div.isl-do", null, badge(icon, tone), h("span.isl-t", null, h("b", null, title), sub ? h("small", null, sub) : null),
  act ? h("button.btn.small", { type: "button", onclick: () => { setOpen(false); closeAway(); act[1](); } }, act[0]) : null);

/** «Por resolver» y lo que ya se ha arreglado hoy. */
function pendingEl(): HTMLElement[] {
  const asks = [...things.values()].map((x) => x.t).filter((t) => t.again && !(t.behind && inFront(t.behind)) && !t.front);
  const list = pendingList();
  const ok = solvedToday();
  return [
    ...(asks.length || list.length ? [h("h3", null, "Por resolver"), h("div.isl-list", null,
      ...asks.map((t) => doRow(t.icon, t.tone, t.title, t.sub || "", ["Ver", () => t.behind && app.ws.activate(t.behind)])),
      ...list.map((x) => doRow(x.icon, x.tone, x.title, x.sub, [x.label, x.run])))] : []),
    ...(ok.length ? [h("h3", null, "Resuelto hoy"), h("div.isl-list", null, ...ok.slice(0, 4).map((x) => h("div.isl-ok", null, h("span", null, x.text), h("small", null, hhmm(x.at)))))] : []),
  ];
}

function awayRows(a: Away): HTMLElement[] {
  const live = sessions().filter((t) => t.live()).length;
  return [h("h3", null, `Mientras no estabas, de ${hhmm(a.from)} a ${hhmm(a.to)}`),
    ...a.events.slice(-6).map((e) => doRow(e.icon, e.tone, e.title, [hhmm(e.at), e.sub].filter(Boolean).join(", "), e.action)),
    h("div.away-end", null, [a.events.length > 6 ? `Y ${plural(a.events.length - 6, "cosa", "cosas")} más antes.` : "", live ? `${plural(live, "sesión sigue conectada", "sesiones siguen conectadas")}.` : "No queda ninguna sesión conectada."].filter(Boolean).join(" "))];
}

let closeAway = () => {};
/** Se ha vuelto y ha pasado algo: se cuenta sin quitar el teclado a la sesión. */
function tellAway(a: Away) {
  if (P.quiet || !root) return;
  away = a;
  if (flat()) return toast(`Mientras no estabas: ${plural(a.events.length, "cosa", "cosas")}`, "info", 15_000, ["Ver", () => { showAway = true; setOpen(true); }]);
  const n = ++serial;
  closeAway = () => {
    const i = notes.findIndex((x) => x.n === n);
    if (i < 0) return;
    clearTimeout(notes[i].timer);
    notes.splice(i, 1);
    render();
  };
  pauseTop();
  notes.push({ n, el: h("div.isl-r.away", { role: "status" }, ...awayRows(a), h("button.t-x", { type: "button", "aria-label": "Cerrar", onclick: () => closeAway() }, svg(I.x))), left: 25_000, from: 0, timer: 0 });
  render();
}

function panelEl(): HTMLElement {
  if (showAway && away) return h("div.isl-pan.away", { role: "dialog", "aria-label": "Mientras no estabas" }, ...awayRows(away));
  const row = (icon: string, name: string, side: string, run?: () => void, dot = "") => h("button.isl-f", { type: "button", onclick: () => { setOpen(false); run?.(); } },
    svg(icon), h("span", null, name), dot ? h(`i.isl-dot.${dot}`) : null, h("small", null, side));
  const tabs = sessions().filter((t) => t.live() !== null);
  const tun = tunnelCount();
  const bw = bwState();
  const team = settings.bitwardenTeam ? bwState(true) : null;
  const going: HTMLElement[] = [
    ...allTasks().map((t) => h("div.isl-f", null, svg(taskIcon(t)), h("span", null, t.label),
      h("small", null, t.progress === null ? t.detail || "" : `${Math.round(t.progress * 100)} %`),
      t.cancel ? h("button.btn.small", { type: "button", onclick: () => t.cancel!() }, "Cancelar") : null)),
    ...(tun.on || tun.bad ? [row(I.tunnel, plural(tun.on, "túnel encendido", "túneles encendidos"), tun.bad ? plural(tun.bad, "no llega", "no llegan") : "", openTunnels, tun.bad ? "bad" : "on")] : []),
    row(I.key, "Bitwarden", bw.unlocked ? "abierto" : "bloqueado", bw.unlocked ? () => bwMenu() : () => unlock(), bw.unlocked ? "on" : ""),
    ...(team ? [row(I.key, "Bóveda de la empresa", team.unlocked ? "abierta" : "bloqueada", team.unlocked ? () => bwMenu() : () => unlock(true), team.unlocked ? "on" : "")] : []),
  ];
  const last = notices.slice(0, 4);
  return h("div.isl-pan", { role: "dialog", "aria-label": "Lo que está en marcha" },
    ...pendingEl(),
    ...(away ? [h("div.isl-list", null, h("button.isl-f", { type: "button", onclick: () => { setOpen(false); showAway = true; setOpen(true); } }, svg(I.bell), h("span", null, "Mientras no estabas"), h("small", null, `${hhmm(away.from)} a ${hhmm(away.to)}`)))] : []),
    h("h3", null, "Sesiones"),
    tabs.length ? h("div.isl-list", null, ...tabs.map((t) => {
      const c = t.tabConn();
      const side = [t.isCut() ? "cortada" : t.connecting() ? "conectando" : "", displayName(app.ws.clientOf(t))].filter(Boolean).join(", ");
      const kind = t.connKindOf() || (c && connKind(c));
      const client = displayName(app.ws.clientOf(t));
      return row(kind ? kindSvg(kind) : t.icon(), c && client ? stripClient(displayName(t.title()), client) : t.title(), side, () => app.ws.activate(t), t.isCut() ? "bad" : t.live() ? "on" : "off");
    })) : h("p", null, "Ninguna abierta"),
    h("h3", null, "En marcha"), h("div.isl-list", null, ...going),
    ...(last.length ? [h("h3", null, "Hace un rato"),
      h("div.isl-list", null, ...last.map((x) => h(`div.isl-f${x.kind === "error" ? ".bad" : ""}`, { title: x.msg }, svg(x.kind === "error" ? I.alert : I.bell), h("span", null, x.msg.replace(/\n/g, ", ")), h("small", null, hhmm(x.at)))),
        row(I.down(17), "Todos los avisos", String(notices.length), () => noticesPanel(isla)))] : []));
}
const bwMenu = () => import("./bwkey").then((m) => m.keyMenu(Math.max(8, innerWidth / 2 - 150), 52));

/** Lo que toca enseñar: primero lo que acaba de pasar y luego lo que sigue en marcha. */
function current(): Live[] {
  if (P.quiet) return [];
  const list = [...things.values()].filter((x) => !(x.t.behind && inFront(x.t.behind)) && !(x.t.front && !inFront(x.t.front))).sort((a, b) => b.t.rank - a.t.rank || a.since - b.since);
  if (flash) list.unshift({ t: flash.t, since: Date.now() });
  return list;
}

/** Con una web delante no se puede bajar de la barra: la web se pinta encima. */
const flat = () => ready && app.ws.groups.some((g) => (g.active as { type?: string } | null)?.type === "web");

function render() {
  if (!root) return;
  clearTimeout(shrinkTimer);
  const list = current();
  const note = open ? undefined : notes[notes.length - 1];
  const low = flat();
  root.classList.toggle("flat", low && !open);
  root.classList.toggle("still", !fxOn());
  const main = note || open ? undefined : list[0];
  const second = open ? undefined : note ? list[0] : list[1];
  const age = main ? Date.now() - main.since : 0;
  const max = main?.t.tall || TALL_MS;
  const tall = !!main && !low && age < max;
  if (tall && main.t !== flash?.t) shrinkTimer = window.setTimeout(render, max - age + 20);
  const key = open ? "panel" : note ? `n${note.n}` : main ? `${main.t.id}|${tall}|${main.t.title}|${main.t.icon}|${main.t.ring === null}|${main.t.bar === undefined}|${main.t.sub === undefined}` : "";
  if (key && key === shown && body && !open) update(body, main?.t || ({} as Thing), tall);
  else {
    const el = open ? panelEl() : note ? note.el : main ? thingEl(main.t, tall) : restEl();
    if (main && !note) update(el, main.t, tall);
    // En reposo casi siempre es lo mismo: no se vuelve a dibujar.
    if (!(key === shown && body && body.outerHTML === el.outerHTML)) put(el, key === shown);
    shown = key;
  }
  root.classList.toggle("rest", !key);
  // Sin nada abierto ni nada que contar, no ocupa sitio.
  const tun = tunnelCount();
  root.classList.toggle("cero", !key && !tun.on && !tun.bad && !notices.length && !pendingList().length && !sessions().some((t) => t.live() !== null));
  sat.classList.toggle("on", !!second);
  if (second) {
    sat.className = `isl-sat on ${second.t.tone}`;
    if (sat.dataset.k !== second.t.icon) {
      sat.dataset.k = second.t.icon;
      sat.replaceChildren(svg(second.t.icon));
    }
    sat.setAttribute("aria-label", second.t.title);
  }
  sat.tabIndex = second ? 0 : -1;
  runTop();
  place();
}

/** Cambia el contenido: lo de antes se va mientras entra lo nuevo. */
function put(el: HTMLElement, same: boolean) {
  const old = body?.parentElement;
  if (old) {
    if (same || root!.classList.contains("still")) old.remove();
    else {
      old.classList.add("out");
      old.inert = true;
      // Un aviso que se va deja de contar como aviso.
      body!.classList.remove("toast");
      setTimeout(() => old.remove(), 170);
    }
  }
  el.classList.toggle("toast", notes.some((n) => n.el === el));
  body = el;
  const box = h(`div.isl-c${same ? ".same" : ""}`, null, el);
  isla.append(box);
  sizes.disconnect();
  sizes.observe(box);
  fit();
}

const sizes = new ResizeObserver(() => { fit(); place(); });
function fit() {
  const box = body?.parentElement;
  if (!box) return;
  isla.style.width = `${box.offsetWidth}px`;
  isla.style.height = `${box.offsetHeight}px`;
  isla.style.borderRadius = `${Math.min(box.offsetHeight / 2, 24)}px`;
}

/**
 * En el centro de la ventana si cabe; si las pestañas llegan hasta ahí, a la
 * derecha, en el hueco que siempre se le guarda junto a la llave.
 */
let wide = 120;
function place() {
  if (!root || !gap.isConnected) return;
  // Recogida no tapa nada: su hueco crece con ella. Grande, tapa un momento.
  const low = !open && body?.classList.contains("low");
  if (low) wide = body!.parentElement!.offsetWidth + (sat.classList.contains("on") ? 39 : 0);
  gap.style.width = `${wide + 12}px`;
  const tabs = gap.parentElement!.querySelector<HTMLElement>(".tb-more.show") || gap.parentElement!.querySelector<HTMLElement>(".tb-tabs");
  const g = gap.getBoundingClientRect();
  const from = (tabs?.getBoundingClientRect().right || 0) + 12;
  const mid = innerWidth / 2;
  const center = mid - wide / 2 > from && mid + wide / 2 < g.right;
  root.classList.toggle("side", !center);
  root.style.left = center ? "50%" : "auto";
  root.style.right = center ? "auto" : `${Math.max(8, innerWidth - g.right)}px`;
}

// ---------- abrir y cerrar ----------

/** Cierra el panel: taparía un diálogo. */
export const closeIsla = () => open && setOpen(false);

export function openIsla() {
  setOpen(true);
}

function setOpen(on: boolean) {
  if (open === on || !root) return;
  const had = root.contains(document.activeElement);
  if (on) pauseTop();
  open = on;
  if (!on) showAway = false;
  root.classList.toggle("open", on);
  render();
  if (on) {
    markNoticesSeen();
    body?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
  } else if (had) {
    // Quien venía de una sesión vuelve a ella.
    if (back?.isConnected) back.focus({ preventScroll: true });
    else isla.querySelector<HTMLElement>(".isl-c:not(.out) .rest")?.focus({ preventScroll: true });
  }
  // Las webs se apartan mientras está abierta (y vuelven).
  document.dispatchEvent(new Event("drakode-overlay"));
}
let back: HTMLElement | null = null;

// ---------- lo que ya se sabía contar ----------

function taskIcon(t: Task): string {
  if (t.id === "transfers") return /^Bajando/.test(t.label) ? I.download : I.upload;
  if (t.id === "bitwarden" || t.id === "bw-equipo") return I.key;
  if (t.id.startsWith("pcregen-")) return I.download;
  if (t.id.startsWith("sftp-cmd")) return I.terminal;
  return I.retry;
}

function syncTasks() {
  const now = new Set(allTasks().map((t) => `tarea:${t.id}`));
  for (const id of [...things.keys()]) if (id.startsWith("tarea:") && !now.has(id)) things.delete(id);
  for (const t of allTasks()) {
    const id = `tarea:${t.id}`;
    const old = things.get(id);
    const known = t.progress !== null;
    things.set(id, {
      since: old && old.t.title === t.label ? old.since : Date.now(),
      t: {
        id, icon: taskIcon(t), tone: t.id.startsWith("b") ? "warn" : "plain", title: t.label, rank: t.id === "bitwarden" ? 6 : 5,
        sub: known ? undefined : t.detail, bar: known ? t.progress! : undefined, ring: known ? undefined : null,
        actions: t.cancel ? [["Cancelar", () => t.cancel?.()]] : undefined,
      },
    });
  }
  render();
}

/** Bitwarden se ha cerrado solo (a los 30 min): se dice y se puede volver a abrir. */
function watchBw() {
  let was = false;
  onBwChange(() => {
    const now = bwState().unlocked;
    if (was && !now) noteAway({ key: "bw", icon: I.key, tone: "warn", title: "Bitwarden se ha bloqueado", sub: "", action: ["Desbloquear", () => unlock()] });
    const { pending, unlocked } = bwState();
    if (pending) pend({ id: "bw", icon: I.key, tone: "warn", title: plural(pending, "cambio sin guardar en Bitwarden", "cambios sin guardar en Bitwarden"), sub: unlocked ? "Esperan a que vuelva la red" : "Está bloqueado", label: unlocked ? "Reintentar" : "Desbloquear", run: () => void (unlocked ? sync() : unlock()) });
    else unpend("bw", "Cambios guardados en Bitwarden");
    if (was && !now) islaFlash({ icon: I.key, tone: "warn", title: "Bitwarden bloqueado", actions: [["Desbloquear", () => unlock(), true]] }, 8000);
    was = now;
  });
}

// ---------- montar ----------

/** Pone la isla y devuelve el hueco que se le guarda en la barra. */
export function mountIsla(): { gap: HTMLElement; sync: () => void } {
  gap = h("div.isl-gap", { "data-tauri-drag-region": "" });
  isla = h("div.isla.now");
  sat = h("button.isl-sat", { type: "button", tabindex: "-1", onclick: () => setOpen(true) });
  root = h("div.isl", null, isla, sat);
  document.body.append(root);
  isla.addEventListener("click", (e) => {
    // Los botones hacen lo suyo; en el resto, se abre (salvo si se está copiando el texto).
    if (open || (e.target as HTMLElement).closest("button") || String(getSelection())) return;
    const top = notes.length ? undefined : current()[0];
    if (top?.t.again && body?.classList.contains("low") && !flat()) {
      top.since = Date.now();
      return render();
    }
    setOpen(true);
  });
  root.addEventListener("pointerdown", () => {
    const a = document.activeElement as HTMLElement | null;
    if (!open && a && !root!.contains(a)) back = a;
  }, true);
  // Con el ratón encima, el aviso no se va.
  root.addEventListener("mouseenter", () => {
    const t = notes[notes.length - 1];
    if (!t?.from) return;
    clearTimeout(t.timer);
    t.from = 0;
    t.left = 2000;
  });
  root.addEventListener("mouseleave", () => runTop());
  document.addEventListener("pointerdown", (e) => {
    if (open && !root!.contains(e.target as Node)) setOpen(false);
  }, true);
  document.addEventListener("keydown", (e) => {
    if (!open || e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    setOpen(false);
  }, true);
  window.addEventListener("resize", place);
  requestAnimationFrame(() => {
    const ro = new ResizeObserver(place);
    [gap, ...document.querySelectorAll(".tb-tabs")].forEach((x) => ro.observe(x));
  });
  onTasks(syncTasks);
  onNotices(render);
  onTunnels(render);
  onPending(render);
  initAway(tellAway);
  watchBw();
  setToastView(pushNote);
  render();
  return { gap, sync: () => { ready = true; render(); } };
}
