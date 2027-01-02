// 2.7: la lista de pestañas (el número junto al «+»): buscar, ir a una, cerrar
// una o un grupo entero, cerrar las demás y reabrir la última cerrada.
import { app } from "./app";
import { tirasAbiertas } from "./clientes";
import { esCliente, nombreTira } from "./delante";
import { stripClient } from "./group";
import { tonoCliente } from "./ficha";
import { norm } from "./connsearch";
import { I } from "./icons";
import { displayName } from "./names";
import { type Tab, TextTab } from "./tabs";
import { closePopover, iconButton, popover } from "./ui";
import { clear, dirname, h, svg } from "./util";

interface Section { name: string; client: string; file: boolean; tabs: Tab[] }

/** Un apartado por cliente, en el orden de la cabecera, y al final lo que no es de ninguno. */
function sections(): Section[] {
  const out: Section[] = tirasAbiertas().map((x) => ({ name: nombreTira(x), client: esCliente(x) ? x : "", file: !esCliente(x), tabs: app.ws.ofLane(x) }));
  const rest = app.ws.ofLane("");
  if (rest.length) out.push({ name: "Drakode", client: "", file: true, tabs: rest });
  return out;
}

const nameOf = (t: Tab, client: string) => (t.tabConn() ? stripClient(displayName(t.title()), displayName(client)) : t.title());
const sideOf = (t: Tab) => (t instanceof TextTab ? (t.source.kind === "untitled" ? "sin guardar" : dirname(t.source.path)) : t.tabConn()?.host || t.subtitle() || "");

export function openTabsList(anchor: HTMLElement) {
  if (document.querySelector(".popover .tl")) return closePopover();
  const input = h("input", { type: "text", "aria-label": "Buscar entre las pestañas", spellcheck: "false", autocomplete: "off" }) as HTMLInputElement;
  const list = h("div.tl-list");
  const foot = h("div.tl-foot");
  const pop = popover(anchor, h("div.tl", { role: "dialog", "aria-label": "Pestañas abiertas" }, input, list, foot), 430);
  anchor.setAttribute("aria-expanded", "true");
  let picked: Tab | null = app.ws.active;

  const go = (t: Tab) => {
    closePopover();
    app.ws.activate(t);
  };
  /**
   * Cierra y sigue con la lista abierta. Si puede preguntar (una sesión viva o un
   * archivo sin guardar), la lista se quita para no tapar la pregunta y luego vuelve.
   */
  const close = async (tabs: Tab[]) => {
    const asks = tabs.some((t) => t.live() || t.isDirty());
    if (asks) closePopover();
    const all = await app.ws.closeMany(tabs);
    if (!app.ws.allTabs().length) return closePopover();
    if (asks) {
      if (all && app.ws.allTabs().length > 1) openTabsList(anchor);
    } else if (pop.isConnected) {
      draw();
      input.focus();
    }
  };
  const rows = () => [...list.querySelectorAll<HTMLElement>(".tl-row")];
  const mark = () => rows().forEach((r) => {
    const on = r.dataset.id === String(picked?.id);
    r.classList.toggle("on", on);
    if (on) r.scrollIntoView({ block: "nearest" });
  });

  const draw = () => {
    const total = app.ws.allTabs().length;
    input.placeholder = `Buscar entre ${total} ${total === 1 ? "pestaña" : "pestañas"}`;
    const words = norm(input.value).split(/\s+/).filter(Boolean);
    const shown: Tab[] = [];
    clear(list);
    for (const s of sections()) {
      const tabs = s.tabs.filter((t) => {
        const text = norm(`${t.title()} ${displayName(t.title())} ${sideOf(t)} ${app.ws.clientOf(t)}`);
        return words.every((w) => text.includes(w));
      });
      if (!tabs.length) continue;
      shown.push(...tabs);
      const can = tabs.filter((t) => !t.pinned);
      const color = s.client ? tonoCliente(s.client) : "";
      list.append(h("div.tl-head", null, color ? h("i", { style: { background: color } }) : null, h("b", null, s.name),
        can.length > 1 ? h("button", { type: "button", onclick: () => close(can) }, `Cerrar ${s.file ? "los" : "las"} ${can.length}`) : null));
      for (const t of tabs) {
        list.append(h("div.tl-row", { "data-id": String(t.id) },
          h("button.tl-go", { type: "button", tabindex: "-1", title: t.title(), "aria-current": t === app.ws.active ? "true" : null, onclick: () => go(t) },
            h(`i.tl-dot${t.isCut() ? ".bad" : t.live() ? ".on" : ""}`),
            h("span", null, nameOf(t, s.client)),
            t.isDirty() ? h("em", null, "sin guardar") : null,
            h("small", null, sideOf(t))),
          t.pinned ? h("span.tl-pin", { title: "Fijada" }, svg(I.pin)) : iconButton(I.x, `Cerrar ${nameOf(t, s.client)}`, null, () => close([t]), "tl-x")));
      }
    }
    if (!shown.length) list.append(h("p.tl-none", null, "Ninguna pestaña con ese texto"));
    if (!picked || !shown.includes(picked)) picked = shown[0] || null;
    mark();

    const act = app.ws.active;
    const others = app.ws.allTabs().filter((t) => t !== act && !t.pinned);
    const b = (label: string, on: boolean, run: () => void, key = "") => h("button.btn.small", { type: "button", disabled: !on, "data-tip": key ? label : null, "data-key": key || null, onclick: run }, label);
    clear(foot);
    foot.append(
      b("Cerrar las demás", others.length > 0, () => close(others)),
      b("Reabrir la cerrada", app.ws.closed.length > 0, () => { closePopover(); app.ws.reopenLast(); }, "Ctrl+Mayús+T"),
    );
  };

  input.addEventListener("input", draw);
  input.addEventListener("keydown", (e) => {
    const ids = rows().map((r) => r.dataset.id);
    const i = ids.indexOf(String(picked?.id));
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const id = ids[(i + (e.key === "ArrowDown" ? 1 : -1) + ids.length) % ids.length];
      picked = app.ws.allTabs().find((t) => String(t.id) === id) || null;
      mark();
    } else if (e.key === "Enter" && picked) go(picked);
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  // Al cerrarse, el botón deja de estar pulsado (se cierra por muchos sitios).
  const gone = new MutationObserver(() => {
    if (pop.isConnected) return;
    gone.disconnect();
    if (!document.querySelector(".popover .tl")) anchor.setAttribute("aria-expanded", "false");
  });
  gone.observe(document.body, { childList: true });
  draw();
  input.focus();
}
