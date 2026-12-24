// 2.5: vista general. Todas las sesiones abiertas a la vez, por cliente, con lo
// que se ve en cada una. Ctrl+Mayús+A la abre y la cierra; un clic va a la sesión.
import { api } from "./api";
import { app } from "./app";
import { connTile } from "./conntype";
import { autoColor, clientColor, stripClient } from "./group";
import { displayName } from "./names";
import { norm } from "./connsearch";
import type { Tab } from "./tabs";
import { toast } from "./ui";
import { clear, h, svg } from "./util";
import { I } from "./icons";

let shut: (() => void) | null = null;
export const toggleOverview = () => (shut ? shut() : openOverview());

const isSession = (t: Tab) => !!(t.tabConn() || t.sessionRef());
const KIND: Record<string, string> = { ssh: "SSH", rdp: "RDP", web: "Web" };

/** Lo último que se vio de cada web: las que no están delante no se pueden retratar. */
const webShots = new WeakMap<Tab, string>();

async function shootWeb(t: Tab | null) {
  const label = (t as { label?: string } | null)?.label;
  if (!t || !label || t.connKindOf() !== "web" || !t.live()) return;
  const late = new Promise<string>((r) => setTimeout(() => r(""), 1200));
  const png = await Promise.race([api.sessionCapture(label, null).catch(() => ""), late]);
  if (png) webShots.set(t, png);
}

export async function openOverview() {
  const all = app.ws.allTabs().filter(isSession);
  if (!all.length) return toast("No hay ninguna sesión abierta");
  // Antes de taparla: la web que está delante.
  shut = () => {};
  await Promise.all(app.ws.groups.map((g) => shootWeb(g.active))).catch(() => {});
  const back = document.activeElement as HTMLElement | null;
  const now = app.ws.active;
  const find = h("input", { placeholder: "Filtrar por equipo o cliente", spellcheck: false, "aria-label": "Filtrar por equipo o cliente" }) as HTMLInputElement;
  const body = h("div.ov-body");
  const el = h("div.scrim.ov", { role: "dialog", "aria-modal": "true", "aria-label": "Sesiones abiertas" },
    h("header", null, h("h1", null, "Sesiones abiertas"), h("label", null, svg(I.search), find)), body);

  const shots: { t: Tab; box: HTMLElement }[] = [];
  const draw = ({ t, box }: { t: Tab; box: HTMLElement }) => {
    const png = webShots.get(t);
    const p = png ? h("img", { src: `data:image/png;base64,${png}`, alt: "" }) : t.preview();
    box.replaceChildren(p || h("span.ov-none", null, t.live() ? "" : "Sin imagen"));
  };
  const state = (t: Tab) => (t.connecting() ? "busy" : t.live() ? "on" : "off");
  const go = (t: Tab) => {
    close(false);
    app.ws.activate(t);
  };
  const clientOf = (t: Tab) => (t.tabConn()?.group || "").split("/")[0].trim();

  const render = () => {
    clear(body);
    shots.length = 0;
    const q = norm(find.value).split(/\s+/).filter(Boolean);
    const open = app.ws.allTabs().filter(isSession).filter((t) => {
      const c = t.tabConn();
      const text = norm(`${t.title()} ${displayName(clientOf(t))} ${c?.host || ""}`);
      return q.every((w) => text.includes(w));
    });
    const by = new Map<string, Tab[]>();
    for (const t of open) by.set(clientOf(t), [...(by.get(clientOf(t)) || []), t]);
    for (const [client, list] of [...by].sort((a, b) => Number(!a[0]) - Number(!b[0]))) {
      const c0 = list[0].tabConn();
      body.append(h("section", { style: { "--gc": client && c0 ? clientColor(c0) || autoColor(client) : "var(--muted)" } },
        h("h2", null, h("i"), displayName(client) || "Sin cliente", h("small", null, `${list.length} ${list.length === 1 ? "sesión" : "sesiones"}`)),
        h("div.ov-grid", null, ...list.map((t) => {
          const c = t.tabConn();
          const kind = t.sessionRef()?.type === "files" ? "Archivos" : c ? KIND[c.protocol || "ssh"] || "" : "PowerShell";
          const box = h(`div.ov-shot${webShots.has(t) || t.connKindOf() === "rdp" ? ".img" : ""}`);
          shots.push({ t, box });
          draw(shots[shots.length - 1]);
          const st = state(t);
          return h(`button.ov-card${t === now ? ".front" : ""}`, { onclick: () => go(t), "aria-label": `${t.title()}, ${kind}, ${st === "on" ? "conectada" : st === "busy" ? "conectando" : "cortada"}` },
            box,
            h("span.ov-cap", null, h(`i.ov-dot.${st}`), c ? connTile(c) : null, h("b", null, stripClient(t.title(), displayName(client))), h("small", null, kind)));
        }))));
    }
    if (!open.length) body.append(h("p.ov-empty", null, "Ninguna sesión coincide."));
  };

  const cards = () => [...body.querySelectorAll<HTMLElement>(".ov-card")];
  /** Flechas: a la tarjeta de al lado o a la más cercana de la fila de arriba o abajo. */
  const move = (key: string) => {
    const l = cards();
    const i = l.indexOf(document.activeElement as HTMLElement);
    if (i < 0) return l[0]?.focus();
    if (key === "ArrowRight" || key === "ArrowLeft") return l[i + (key === "ArrowRight" ? 1 : -1)]?.focus();
    const r = l[i].getBoundingClientRect();
    const down = key === "ArrowDown";
    const next = l.map((x) => ({ x, r: x.getBoundingClientRect() })).filter((o) => (down ? o.r.top > r.bottom - 4 : o.r.bottom < r.top + 4))
      .sort((a, b) => Math.abs(a.r.top - r.top) - Math.abs(b.r.top - r.top) || Math.abs(a.r.left - r.left) - Math.abs(b.r.left - r.left))[0];
    if (next) next.x.focus();
    else if (!down) find.focus();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" || (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "a")) close();
    else if (/^Arrow(Up|Down)$/.test(e.key) || (/^Arrow/.test(e.key) && document.activeElement !== find)) move(e.key);
    else if (e.key === "Enter" && document.activeElement === find) cards()[0]?.click();
    else {
      // Escribir filtra, esté donde esté el cursor.
      if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey && e.key !== " ") find.focus();
      e.stopPropagation();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  };
  const timer = window.setInterval(() => shots.forEach((s) => (s.t.connKindOf() === "web" ? 0 : draw(s))), 1500);
  const close = (restore = true) => {
    clearInterval(timer);
    window.removeEventListener("keydown", onKey, true);
    el.remove();
    shut = null;
    if (restore) back?.focus?.();
  };
  shut = close;
  find.addEventListener("input", render);
  el.addEventListener("mousedown", (e) => { if (e.target === el || e.target === body) close(); });
  window.addEventListener("keydown", onKey, true);
  render();
  document.body.append(el);
  (body.querySelector<HTMLElement>(".ov-card.front") || cards()[0])?.focus();
}
