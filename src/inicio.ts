// 2.3 (prototipo v9): pantalla de inicio. Buscador, los tres últimos equipos en
// bandejas de rack y los clientes por su color.
import type { Conn } from "./api";
import { app } from "./app";
import { commands } from "./commands";
import { lastUsed, whenText } from "./connstate";
import { connKind } from "./conntype";
import { clientTone, inkOn } from "./clientcolor";
import { autoColor, clientColor, stripClient } from "./group";
import { I } from "./icons";
import { leds } from "./leds";
import { logoSvg } from "./logo";
import { displayName } from "./names";
import { settings } from "./settings";
import { clear, h, svg } from "./util";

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

export async function renderHome() {
  const conns = app.remote.conns.filter((c) => !c.temporary);
  const last = conns.filter((c) => lastUsed(c.id)).sort((a, b) => lastUsed(b.id) - lastUsed(a.id)).slice(0, 3);
  const cards = last.map((c) => {
    const top = displayName(topOf(c));
    const k = connKind(c);
    return h("button.hm-card", { onclick: () => import("./connections").then((m) => m.openConn(c)), title: `Conectar con ${displayName(c.name)}` },
      h("span.hm-name", null, h("b", null, stripClient(displayName(c.name), top)), top ? h("small", null, top) : null),
      h(`i.cp-face.${k === "rdp" || k === "web" ? k : "ssh"}`, { "aria-hidden": "true" }),
      h("span.hm-when", null, whenText(lastUsed(c.id))));
  });
  clear(sessions);
  if (cards.length) sessions.append(h("h2", null, "Sigue donde lo dejaste"), h("div.hm-cards.rack", null, ...cards));

  const live = new Set(app.ws.allTabs().filter((t) => t.live()).map((t) => t.tabConn()?.id));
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
    return h("button.hm-client", { style: { "--gc": clientTone(color), "--gi": inkOn(color) }, onclick: () => import("./clientpage").then((m) => m.openClientPage(name)) },
      h("span.hm-mono", null, initials(name)),
      h("span.hm-name", null, h("b", null, displayName(name)), leds(l.length, l.filter((c) => live.has(c.id) || app.remote.connected.has(c.id)).length, "always")));
  })));
  if (list.length > MAX_CLIENTS) clients.append(h("button.btn.hm-all", { onclick: () => { allClients = !allClients; renderHome(); } }, allClients ? "Ver menos" : `Ver los ${list.length} clientes`));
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
