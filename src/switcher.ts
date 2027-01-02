// 2.5: Ctrl+Tab con miniaturas. Con un toque rápido se cambia sin enseñar nada;
// si se mantiene Ctrl, se ven las pestañas del cliente y se entra al soltar.
// Con las flechas arriba y abajo se pasa a otro cliente.
import { app } from "./app";
import { clientTone } from "./clientcolor";
import { autoColor, clientColor, stripClient } from "./group";
import { displayName } from "./names";
import { settings } from "./settings";
import { paintShot, shootWeb } from "./shots";
import type { Tab } from "./tabs";
import { h } from "./util";

/** Lo que se tarda en enseñar las miniaturas con Ctrl pulsado. */
const HOLD = 140;

interface Row { client: string; tabs: Tab[] }
let rows: Row[] = [];
let r = 0;
let i = 0;
let on = false;
let el: HTMLElement | null = null;
let timer = 0;

function build(): boolean {
  const cur = app.ws.active;
  if (!cur) return false;
  const by = new Map<string, Tab[]>();
  for (const t of app.ws.allTabs()) {
    const c = app.ws.clientOf(t);
    by.set(c, [...(by.get(c) || []), t]);
  }
  const client = settings.tabCycleClient !== false ? app.ws.clientOf(cur) : "";
  const mine = client ? by.get(client)! : [];
  if (mine.length > 1) {
    rows = [...by].map(([c, tabs]) => ({ client: c, tabs }));
    r = rows.findIndex((x) => x.client === client);
  } else {
    // Sin cliente, o es su única pestaña: las de su lado, como siempre.
    rows = [{ client: "", tabs: [...app.ws.focused.tabs] }, ...[...by].filter(([c]) => c).map(([c, tabs]) => ({ client: c, tabs }))];
    r = 0;
  }
  i = rows[r].tabs.indexOf(cur);
  return rows[r].tabs.length > 1 || rows.length > 1;
}

const wrap = (n: number, len: number) => ((n % len) + len) % len;

/** Un paso con Ctrl+Tab (dir 1) o Ctrl+Mayús+Tab (dir -1). */
export function step(dir: 1 | -1) {
  if (!on) {
    if (!build() || rows[r].tabs.length < 2) return;
    on = true;
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onUp, true);
    window.addEventListener("mousemove", onMove, true);
    window.addEventListener("blur", cancel);
    timer = window.setTimeout(show, HOLD);
  }
  i = wrap(i + dir, rows[r].tabs.length);
  if (el) paint();
}

async function show() {
  await shootWeb(app.ws.active, 350);
  if (!on) return;
  // Una pestaña puede haberse cerrado mientras tanto.
  el = h("div.scrim.sw", { role: "dialog", "aria-label": "Cambiar de pestaña" });
  paint();
  document.body.append(el);
}

function paint() {
  if (!el) return;
  const { client, tabs } = rows[r];
  const n = tabs.length;
  // La elegida en medio y las de al lado, sin repetir ninguna.
  const side = innerWidth >= 1700 ? 2 : 1;
  const seen = new Set<number>([i]);
  const left: number[] = [];
  const right: number[] = [];
  for (let k = 1; k <= side; k++) {
    for (const [list, at] of [[right, wrap(i + k, n)], [left, wrap(i - k, n)]] as [number[], number][]) {
      if (seen.has(at)) continue;
      seen.add(at);
      list.push(at);
    }
  }
  const name = (t: Tab) => (t.tabConn() ? stripClient(displayName(t.title()), displayName(app.ws.clientOf(t))) : t.title());
  const c0 = tabs[0]?.tabConn();
  const gc = client && c0 ? clientTone(clientColor(c0) || autoColor(client)) : "var(--ok)";
  const card = (k: number) => {
    const t = tabs[k];
    const box = h("div.th");
    paintShot(box, t);
    return h(`button.sw-card${k === i ? ".on" : ""}${t.isCut() ? ".cut" : ""}`, { type: "button", tabindex: "-1", style: { "--gc": gc }, onclick: () => { i = k; commit(); } }, box, h("b", null, name(t)));
  };
  const next = rows.length > 1 ? rows[wrap(r + 1, rows.length)] : null;
  el.replaceChildren(
    h("div.sw-row", null, ...left.reverse().map(card), card(i), ...right.map(card)),
    h("p", { "aria-live": "polite" }, h("b", null, displayName(client) || (rows[0].client ? "Sin cliente" : "Pestañas abiertas")), n > 3 ? h("span", null, `${i + 1} de ${n}`) : null,
      h("span", null, `Suelta Ctrl para entrar.${next ? ` Con flecha abajo pasas a ${displayName(next.client) || "las demás"}.` : ""}`)));
}

function end(): Tab | null {
  clearTimeout(timer);
  window.removeEventListener("keydown", onKey, true);
  window.removeEventListener("keyup", onUp, true);
  window.removeEventListener("mousemove", onMove, true);
  window.removeEventListener("blur", cancel);
  const t = rows[r]?.tabs[i] || null;
  on = false;
  el?.remove();
  el = null;
  return t;
}

function commit() {
  const t = end();
  if (t && app.ws.allTabs().includes(t)) app.ws.activate(t);
}
const cancel = () => void end();

function onUp(e: KeyboardEvent) {
  // Sigue hasta la sesión: el equipo remoto también tiene que saber que se ha soltado.
  if (e.key === "Control" || e.key === "Meta") commit();
}
/** Se soltó Ctrl con el foco en otro sitio (una web) y no se ha sabido. */
function onMove(e: MouseEvent) {
  if (el && !e.ctrlKey && !e.metaKey) commit();
}
function onKey(e: KeyboardEvent) {
  // Aún sin miniaturas, de Ctrl+Tab se encarga commands.ts.
  if (!el) return;
  if (e.key === "Tab" || e.key === "ArrowRight" || e.key === "ArrowLeft") {
    step((e.key === "Tab" ? e.shiftKey : e.key === "ArrowLeft") ? -1 : 1);
  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    r = wrap(r + (e.key === "ArrowDown" ? 1 : -1), rows.length);
    i = Math.max(0, rows[r].tabs.indexOf(app.ws.active!));
    paint();
  } else if (e.key === "Enter") commit();
  else if (e.key === "Escape") cancel();
  else if (e.key === "Control" || e.key === "Shift") return;
  e.preventDefault();
  e.stopPropagation();
}
