// 2.3 (prototipo v9): pantalla de inicio. Buscador, las últimas sesiones con lo
// que había en pantalla y los clientes por su color.
import type { Conn } from "./api";
import { app } from "./app";
import { commands } from "./commands";
import { lastCommands } from "./cmdhistory";
import { lastUsed, whenText } from "./connstate";
import { connKind, connTile, kindSvg } from "./conntype";
import { autoColor, clientColor, inkOn, stripClient } from "./group";
import { I } from "./icons";
import { logoSvg } from "./logo";
import { displayName } from "./names";
import { settings } from "./settings";
import type { Tab } from "./tabs";
import { clear, h, svg } from "./util";

/**
 * Lo que había en pantalla al cerrar cada sesión. Solo en memoria: la salida de
 * una terminal puede llevar datos delicados y no se guarda en el disco.
 */
const shots = new Map<string, { el: HTMLElement; demo: boolean }>();

/** Se llama justo antes de cerrar la pestaña. */
export function keepShot(t: Tab) {
  const c = t.tabConn();
  // Una sesión que no llegó a abrirse no tiene nada que enseñar.
  if (!c?.id || c.temporary || !t.live() || (t as { type?: string }).type === "files") return;
  try {
    const el = t.preview();
    if (!el) return;
    shots.delete(c.id);
    shots.set(c.id, { el, demo: !!settings.demoMode });
    if (shots.size > 12) shots.delete(shots.keys().next().value!);
  } catch {}
}

const topOf = (c: Conn) => (c.group || "").split("/")[0].trim();
const MAX_CLIENTS = 12;
let allClients = false;

const sessions = h("section.hm-sec");
const clients = h("section.hm-sec");
const closed = h("section.hm-sec");

export function welcome(): HTMLElement {
  const action = (icon: string, label: string, key: string, fn: () => void) =>
    h("button.waction", { onclick: fn }, svg(icon), h("span", null, label), key ? h("kbd", null, key) : null);
  return h("main.welcome.home", null,
    h("div.hm-hero", null, svg(logoSvg(84)),
      h("button.wsearch", { onclick: () => import("./palette").then((m) => m.openPalette()) },
        svg(I.search), h("span.grow", null, "Busca un equipo, un cliente o una IP"), h("kbd", null, "Ctrl K"))),
    sessions,
    clients,
    h("div.wactions", null,
      action(I.powershell, "PowerShell", "Ctrl Alt T", async () => (await import("./terminal")).openLocalTerminal(app.sidebar.localRoot() || "")),
      action(I.folder, "Abrir carpeta", "Ctrl Mayús O", () => app.sidebar.pickFolder()),
      action(I.openFile, "Abrir archivo", "Ctrl O", () => commands.openFile()),
      action(I.keyboard, "Atajos", "F1", () => import("./shortcutsheet").then((m) => m.showShortcuts()))),
    closed);
}

/** Dentro de la miniatura: lo último que se vio, los últimos comandos o la dirección. */
async function shotOf(c: Conn): Promise<HTMLElement> {
  const k = connKind(c);
  const box = h(`div.hm-shot.k-${k}`);
  const s = shots.get(c.id);
  // Lo capturado con datos reales no sale mientras se enseñan datos ficticios.
  if (s && s.demo === !!settings.demoMode) {
    box.append(s.el);
    return box;
  }
  const cmds = k === "ssh" && !settings.demoMode ? await lastCommands(c, 5) : [];
  if (cmds.length) {
    box.append(h("pre", null, ...cmds.flatMap((x) => [h("i", null, "$ "), x, "\n"])));
    return box;
  }
  box.append(h("div.hm-addr", null, svg(kindSvg(k)), h("span", null, k === "web" ? (c.url || c.host).replace(/^https?:\/\//, "") : c.host)));
  return box;
}

export async function renderHome() {
  const conns = app.remote.conns.filter((c) => !c.temporary);
  const last = conns.filter((c) => lastUsed(c.id)).sort((a, b) => lastUsed(b.id) - lastUsed(a.id)).slice(0, 3);
  const cards = await Promise.all(last.map(async (c) => {
    const top = topOf(c);
    const color = clientColor(c) || autoColor(top || c.name);
    return h("button.hm-card", { style: { "--gc": color, "--gi": inkOn(color) }, onclick: () => import("./connections").then((m) => m.openConn(c)), title: `Conectar con ${displayName(c.name)}` },
      await shotOf(c),
      h("span.hm-cap", null, connTile(c, "lg"), h("span.hm-name", null, h("b", null, stripClient(displayName(c.name), displayName(top))), h("small", null, [displayName(top), whenText(lastUsed(c.id)).replace(/^[A-Z]/, (x) => x.toLowerCase())].filter(Boolean).join(", ")))));
  }));
  clear(sessions);
  if (cards.length) sessions.append(h("h2", null, "Sigue donde lo dejaste"), h("div.hm-cards", null, ...cards));

  const by = new Map<string, Conn[]>();
  for (const c of conns) if (topOf(c)) by.set(topOf(c), [...(by.get(topOf(c)) || []), c]);
  const used = (l: Conn[]) => Math.max(...l.map((c) => lastUsed(c.id)));
  const list = [...by].sort((a, b) => used(b[1]) - used(a[1]) || a[0].localeCompare(b[0], "es"));
  const shown = allClients ? list : list.slice(0, MAX_CLIENTS);
  clear(clients);
  if (!list.length) {
    if (!conns.length) clients.append(h("h2", null, "Aún no hay conexiones"), h("p.hm-empty", null, "Añade la primera o conéctalo a Bitwarden para traerlas."),
      h("div", null, h("button.btn.primary", { onclick: () => app.remote.editConnection() }, svg(I.plus), "Añadir conexión")));
    return;
  }
  clients.append(h("h2", null, "Clientes"), h("div.hm-clients", null, ...shown.map(([name, l]) => {
    const color = clientColor(l[0]) || autoColor(name);
    return h("button.hm-client", { style: { "--gc": color, "--gi": inkOn(color) }, onclick: () => import("./clientpage").then((m) => m.openClientPage(name)) },
      h("span.hm-mono", null, initials(name)),
      h("span.hm-name", null, h("b", null, displayName(name)), leds(l)));
  })));
  if (list.length > MAX_CLIENTS) clients.append(h("button.btn.hm-all", { onclick: () => { allClients = !allClients; renderHome(); } }, allClients ? "Ver menos" : `Ver los ${list.length} clientes`));
}

/** Un hueco por equipo (hasta 8), encendido si está conectado, y cuántos son. */
function leds(l: Conn[]): HTMLElement {
  const live = new Set(app.ws.allTabs().filter((t) => t.live()).map((t) => t.tabConn()?.id));
  const on = l.filter((c) => live.has(c.id) || app.remote.connected.has(c.id)).length;
  const text = `${l.length} ${l.length === 1 ? "equipo" : "equipos"}${on ? `, ${on} ${on === 1 ? "conectado" : "conectados"}` : ""}`;
  return h("span.hm-leds", { role: "img", "aria-label": text, title: text }, ...Array.from({ length: Math.min(8, l.length) }, (_, i) => h(`i${i < on ? ".on" : ""}`)), h("small", null, String(l.length)));
}

export function initials(name: string): string {
  return name.split(/\s+/).filter((w) => /^[A-Za-zÁÉÍÓÚÑáéíóúñ0-9]/.test(w)).slice(0, 2).map((w) => w[0].toUpperCase()).join("") || "?";
}

export function renderClosed() {
  clear(closed);
  renderHome().catch(() => {});
  const list = app.ws.closed.slice(0, 5);
  if (!list.length || settings.demoMode) return;
  closed.append(h("h2", null, "Archivos cerrados hace poco"), h("div.hm-closed", null,
    ...list.map((r) => h("button.recent", { onclick: () => app.ws.reopen(r), title: r.path },
      h("span.rname", null, r.title), h("span.rpath", null, r.connName ? `${r.connName}, ${r.path}` : r.path)))));
}
