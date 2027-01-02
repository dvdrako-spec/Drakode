// 2.5: vista general. Todas las sesiones abiertas a la vez, por cliente, con lo
// que se ve en cada una. Ctrl+Mayús+A la abre y la cierra; un clic va a la sesión.
import { app } from "./app";
import { hhmm } from "./connstate";
import { clientTone } from "./clientcolor";
import { autoColor, clientColor, stripClient } from "./group";
import { displayName } from "./names";
import { paintShot, shootWeb } from "./shots";
import { norm } from "./connsearch";
import type { Tab } from "./tabs";
import { toast } from "./ui";
import { clear, h } from "./util";

let shut: (() => void) | null = null;
export const toggleOverview = () => (shut ? shut() : openOverview());

const isSession = (t: Tab) => !!(t.tabConn() || t.sessionRef());
const KIND: Record<string, string> = { ssh: "SSH", rdp: "RDP", web: "Web" };

export async function openOverview() {
  const all = app.ws.allTabs().filter(isSession);
  if (!all.length) return toast("No hay ninguna sesión abierta");
  // Antes de taparla: la web que está delante.
  shut = () => {};
  await Promise.all(app.ws.groups.map((g) => shootWeb(g.active))).catch(() => {});
  const back = document.activeElement as HTMLElement | null;
  const now = app.ws.active;
  const find = h("input", { placeholder: "Escribe para filtrar", spellcheck: false, "aria-label": "Filtrar por equipo o cliente" }) as HTMLInputElement;
  const body = h("div.ov-body");
  const el = h("div.scrim.ov", { role: "dialog", "aria-modal": "true", "aria-label": "Sesiones abiertas" },
    h("header", null, h("h1", null, `${all.length} ${all.length === 1 ? "sesión abierta" : "sesiones abiertas"}`), find, h("span", null, "Esc para volver")), body);

  const shots: { t: Tab; box: HTMLElement }[] = [];
  const draw = ({ t, box }: { t: Tab; box: HTMLElement }) => paintShot(box, t);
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
      body.append(h("section", { style: { "--gc": client && c0 ? clientTone(clientColor(c0) || autoColor(client)) : "var(--muted)" } },
        h("h2", null, displayName(client) || "Sin cliente"),
        h("div.ov-list", null, ...list.map((t) => {
          const c = t.tabConn();
          const kind = t.sessionRef()?.type === "files" ? "Archivos" : c ? KIND[c.protocol || "ssh"] || "" : "PowerShell";
          const box = h("div.th");
          shots.push({ t, box });
          draw(shots[shots.length - 1]);
          const st = state(t);
          const off = st === "off" && (t.isCut() || !!t.downAt());
          const say = off ? `Cortada${t.downAt() ? ` a las ${hhmm(t.downAt())}` : ""}` : t === now ? "Estabas aquí" : st === "busy" ? "Conectando" : st === "off" ? "Sin conectar" : "";
          return h(`button.ov-card${t === now ? ".front" : ""}${off ? ".cut" : ""}`, { type: "button", onclick: () => go(t), "aria-label": `${t.title()}, ${kind}, ${st === "on" ? "conectada" : say.toLowerCase()}` },
            box,
            h("span.ov-cap", null, h("b", null, c ? stripClient(displayName(c.name), displayName(client)) : t.title()), h("small", null, say || kind)));
        }))));
    }
    body.classList.toggle("solo", by.size === 1);
    if (!open.length) body.append(h("p.ov-empty", null, "Ninguna sesión coincide."));
  };

  const cards = () => [...body.querySelectorAll<HTMLElement>(".ov-card")];
  /** Flechas: a la tarjeta de al lado o a la más cercana de la fila de arriba o abajo. */
  const move = (key: string) => {
    const l = cards();
    const i = l.indexOf(document.activeElement as HTMLElement);
    if (i < 0) return l[0]?.focus();
    const mid = (x: HTMLElement) => { const r = x.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };
    const o = mid(l[i]);
    const side = key === "ArrowRight" || key === "ArrowLeft";
    const sign = key === "ArrowRight" || key === "ArrowDown" ? 1 : -1;
    const down = sign > 0;
    const next = l.map((x) => ({ x, m: mid(x) })).map(({ x, m }) => ({ x, along: (side ? m.x - o.x : m.y - o.y) * sign, off: Math.abs(side ? m.y - o.y : m.x - o.x) }))
      .filter((k) => k.along > 20).sort((a, b) => a.along + a.off * 3 - (b.along + b.off * 3))[0];
    if (next) next.x.focus();
    else if (!down && !side) find.focus();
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
