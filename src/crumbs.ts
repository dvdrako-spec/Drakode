// 2.5: la ruta en la barra de título: cliente / sede / equipo, en lugar de las
// pestañas. Cada parte abre un menú con lo que hay a su lado y su estado; el
// último, además, con lo que está abierto en otros clientes. En Ajustes ›
// General se puede volver a las pestañas.
import type { Conn } from "./api";
import { activeConn, newTabMenu } from "./toolbar";
import { app } from "./app";
import { connKind, kindSvg } from "./conntype";
import { landing } from "./effects";
import { autoColor, clientColor, stripClient } from "./group";
import { displayName } from "./names";
import { settings } from "./settings";
import type { Tab } from "./tabs";
import { transferFrac } from "./transferprog";
import { contextMenu, MenuItem } from "./ui";
import { clear, h, svg } from "./util";
import { I } from "./icons";

const parts = (group: string) => (group || "").split("/").map((x) => x.trim()).filter(Boolean);
const path = (p: string[]) => p.join("/").toLowerCase();
const byName = (a: string, b: string) => a.localeCompare(b, "es", { numeric: true });
const connsIn = (p: string[], deep = false) => app.remote.conns.filter((c) => {
  const g = path(parts(c.group));
  return g === path(p) || (deep && g.startsWith(`${path(p)}/`));
}).sort((a, b) => byName(a.name, b.name));
const short = (c: Conn) => stripClient(displayName(c.name), displayName(parts(c.group)[0] || ""));
const clientOf = (t: Tab) => parts(t.tabConn()?.group || "")[0] || ("client" in t ? String((t as { client: string }).client) : "");

type Dot = NonNullable<MenuItem["dot"]>;
const dotOf = (t: Tab): Dot | undefined => (t.isCut() || t.downAt() || t.activity === "error" ? "bad" : t.connecting() ? "busy" : t.live() ? "on" : undefined);

/** Cómo se llama una pestaña cuando ya se sabe de qué cliente es. */
function tabName(t: Tab): string {
  const c = t.tabConn();
  if (!c) return "client" in t ? t.title().replace(` · ${displayName(clientOf(t))}`, "") : t.title();
  const type = t.sessionRef()?.type;
  return type === "files" ? `${short(c)} · Archivos` : type === "term" ? stripClient(displayName(t.title()), displayName(clientOf(t))) : short(c);
}

const go = (t: Tab) => () => app.ws.activate(t);
const tabItem = (t: Tab, withClient = false): MenuItem => ({
  label: `${tabName(t)}${withClient && clientOf(t) ? ` · ${displayName(clientOf(t))}` : ""}${t.isDirty() ? " ●" : ""}`,
  icon: t.connKindOf() ? kindSvg(t.connKindOf()!) : t.icon() || I.openFile, dot: dotOf(t), current: t === app.ws.active, action: go(t),
});

/** Un equipo: si está abierto se va a su pestaña (o a sus pestañas); si no, se conecta. */
function connItems(c: Conn): MenuItem[] {
  const tabs = app.ws.allTabs().filter((t) => t.tabConn()?.id === c.id);
  if (tabs.length) return tabs.map((t) => ({ ...tabItem(t), key: c.host }));
  return [{ label: short(c), key: c.host, icon: kindSvg(connKind(c)), action: () => import("./connections").then((m) => m.openConn(c)) }];
}

function clientsMenu(cur: string): MenuItem[] {
  const names = [...new Map(app.remote.conns.map((c) => parts(c.group)[0]).filter(Boolean).map((n) => [n.toLowerCase(), n])).values()].sort(byName);
  const open = new Map<string, Tab[]>();
  for (const t of app.ws.allTabs()) open.set(clientOf(t).toLowerCase(), [...(open.get(clientOf(t).toLowerCase()) || []), t]);
  const item = (n: string): MenuItem => {
    const tabs = open.get(n.toLowerCase()) || [];
    const c = connsIn([n], true)[0];
    return {
      label: displayName(n), swatch: (c && clientColor(c)) || autoColor(n), current: n.toLowerCase() === cur.toLowerCase(),
      key: tabs.length ? `${tabs.length} ${tabs.length === 1 ? "abierta" : "abiertas"}` : "",
      action: () => (tabs.length && n.toLowerCase() !== cur.toLowerCase() ? app.ws.activate(tabs[tabs.length - 1]) : import("./clientpage").then((m) => m.openClientPage(n))),
    };
  };
  const has = names.filter((n) => open.has(n.toLowerCase()));
  const rest = names.filter((n) => !open.has(n.toLowerCase()));
  return [
    { label: `Página de ${displayName(cur)}`, action: () => import("./clientpage").then((m) => m.openClientPage(cur)) },
    { separator: true, label: "" },
    ...has.map(item),
    ...(has.length && rest.length ? [{ separator: true, label: "" }] : []),
    ...rest.map(item),
  ];
}

/** Las carpetas que hay al lado de esta (sedes), cada una con sus equipos. */
function foldersMenu(p: string[]): MenuItem[] {
  const up = p.slice(0, -1);
  const names = [...new Map(connsIn(up, true).map((c) => parts(c.group)[up.length]).filter(Boolean).map((n) => [n.toLowerCase(), n])).values()].sort(byName);
  const loose = connsIn(up).flatMap(connItems);
  return [
    ...names.map((n) => ({ label: displayName(n), current: n.toLowerCase() === p[p.length - 1].toLowerCase(), items: connsIn([...up, n], true).flatMap(connItems) })),
    ...(loose.length ? [{ separator: true, label: "" }, ...loose] : []),
  ];
}

function deviceMenu(t: Tab, el: HTMLElement): MenuItem[] {
  const conn = t.tabConn();
  const client = clientOf(t);
  const near = conn && client ? connsIn(parts(conn.group)) : [];
  const ids = new Set(near.map((c) => c.id));
  const all = app.ws.allTabs();
  const others = all.filter((x) => !ids.has(x.tabConn()?.id || ""));
  // Lo demás que hay abierto de este cliente (otra sede, su página), aquí mismo.
  const list = [...near.flatMap(connItems), ...others.filter((x) => clientOf(x) === client).map((x) => tabItem(x))];
  const far = others.filter((x) => clientOf(x) !== client);
  const strange = far.every((x) => clientOf(x));
  const more = far.map((x) => tabItem(x, true)).sort((a, b) => byName(a.label.split(" · ").pop()!, b.label.split(" · ").pop()!));
  return [
    ...list,
    { separator: true, label: "" },
    ...(more.length ? [{ label: strange ? "Abiertas en otros clientes" : "Otras abiertas", key: String(more.length), dot: far.some((x) => dotOf(x) === "bad") ? "bad" as const : undefined, items: more }, { separator: true, label: "" }] : []),
    { label: "Nueva pestaña…", action: () => under(el, newTabMenu) },
    { label: "Más de esta pestaña…", action: () => under(el, (x, y) => app.ws.tabMenu(t, x, y)) },
    { label: "Cerrar", key: "Ctrl+W", action: () => app.ws.closeTab(t) },
  ];
}

const under = (el: HTMLElement, open: (x: number, y: number) => void) => {
  const r = (el.isConnected ? el : document.querySelector(".tb-crumbs")!).getBoundingClientRect();
  open(r.left, r.bottom + 5);
};

/** ¿Se enseña la ruta en vez de las pestañas? */
export const crumbsOn = () => settings.tabsBar !== "tabs";

export function crumbs(): { el: HTMLElement; render: () => void } {
  const el = h("nav.tb-crumbs", { "aria-label": "Dónde estás" });
  let last = "";
  const render = () => {
    document.documentElement.classList.toggle("con-ruta", crumbsOn());
    const t = app.ws.active;
    if (!crumbsOn() || !t) {
      last = "";
      return clear(el);
    }
    const conn = t.tabConn() || activeConn();
    const path = conn ? parts(conn.group) : clientOf(t) ? [clientOf(t)] : [];
    const own = !("client" in t) || !t.key().startsWith("client:");
    const far = app.ws.allTabs().some((x) => x !== t && dotOf(x) === "bad");
    const name = own ? tabName(t) : "";
    const state = t.live() === null ? "" : dotOf(t) || "off";
    const sign = JSON.stringify([t.id, path, name, state, far, t.isDirty(), landing.has(t.id), t.showsTransfers() && transferFrac !== null, t.badge()?.text]);
    // Sin cambios no se repinta: se perdería un clic a medias.
    if (sign === last && el.firstChild) return;
    last = sign;
    clear(el);
    const crumb = (label: string, items: (b: HTMLElement) => MenuItem[]) => {
      const b: HTMLElement = h("button", { type: "button", "aria-haspopup": "menu", onclick: () => under(b, (x, y) => contextMenu(x, y, items(b))) }, h("span", null, displayName(label)));
      return b;
    };
    const all: HTMLElement[] = path.map((p, i) => crumb(p, () => (i ? foldersMenu(path.slice(0, i + 1)) : clientsMenu(p))));
    if (own) {
      const b: HTMLElement = h(`button.here${landing.has(t.id) ? ".fx-landing" : ""}`, {
        type: "button", "aria-haspopup": "menu", "data-tab": String(t.id), title: t.where() || t.title(), draggable: "true",
        onclick: () => under(b, (x, y) => contextMenu(x, y, deviceMenu(t, b))),
        oncontextmenu: (e: MouseEvent) => { e.preventDefault(); app.ws.tabMenu(t, e.clientX, e.clientY); },
        ondragstart: (e: DragEvent) => e.dataTransfer?.setData("text/drakode-tab", String(t.id)),
      }, h("span", null, name), t.badge() ? h("em", null, t.badge()!.text) : null,
        t.isDirty() ? h("span.dirty", { "aria-label": "Sin guardar" }) : null,
        state ? h(`span.tlive.${state}`, { "aria-label": state === "on" ? "Conectada" : state === "bad" ? "Cortada" : state === "busy" ? "Conectando" : "Sin conectar" }) : null,
        svg(I.chevronDown),
        far ? h("span.far", { "aria-label": "Hay una sesión con problemas en otra pestaña" }) : null,
        t.showsTransfers() ? h("span.tprog", { style: { "--prog": String(transferFrac ?? 0) }, hidden: transferFrac === null }) : null);
      all.push(b);
    }
    all.forEach((b, i) => el.append(...(i ? [h("i", { "aria-hidden": "true" }, "/")] : []), b));
  };
  let queued = false;
  document.addEventListener("drakode-tabs", () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; render(); });
  });
  return { el, render };
}
