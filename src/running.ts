// 2.4: un solo texto en la barra de título para lo que está en marcha: subidas
// y tareas, túneles y avisos. Si no pasa nada, no hay nada.
import { I } from "./icons";
import { allTasks, onTasks, renderTaskList } from "./tasks";
import { onTunnels, openTunnels, tunnelCount } from "./tunnelspanel";
import { closePopover, noticeBadge, noticesPanel, onNotices, popover } from "./ui";
import { h, svg } from "./util";

const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;

export function runningButton(): HTMLElement {
  const text = h("span.now-text");
  const bar = h("i");
  const btn = h("button.now", { type: "button", "aria-live": "polite", onclick: () => open() }, text, bar);
  const parts = (): string[] => {
    const t = allTasks();
    const tun = tunnelCount();
    const b = noticeBadge();
    const out: string[] = [];
    if (t.length) {
      const p = t[0].progress;
      out.push(`${t[0].label}${p === null ? "" : `, ${Math.round(p * 100)} %`}${t.length > 1 ? ` y ${t.length - 1} más` : ""}`);
    }
    if (tun.bad) out.push(n(tun.bad, "túnel no llega", "túneles no llegan"));
    else if (tun.on && !t.length) out.push(n(tun.on, "túnel", "túneles"));
    if (b.n && !t.length) out.push(n(b.n, "aviso", "avisos"));
    return out;
  };
  const render = () => {
    const p = parts();
    btn.classList.toggle("show", p.length > 0);
    btn.classList.toggle("bad", tunnelCount().bad > 0 || (noticeBadge().error && !allTasks().length));
    text.textContent = p.join(", ");
    btn.title = p.join("\n");
    const known = allTasks().filter((t) => t.progress !== null);
    btn.classList.toggle("bar", known.length > 0);
    bar.style.width = known.length ? `${Math.round((known.reduce((a, t) => a + (t.progress || 0), 0) / known.length) * 100)}%` : "0";
  };
  const open = () => {
    const list = h("div.pop-list");
    const rest = h("div.now-rest");
    const box = h("div.now-pop", null, list, rest);
    const paint = () => {
      list.hidden = !allTasks().length;
      if (allTasks().length) renderTaskList(list);
      const tun = tunnelCount();
      const b = noticeBadge();
      rest.replaceChildren(
        ...(tun.on || tun.bad ? [h("button.now-row", { onclick: () => { closePopover(); openTunnels(); } }, svg(I.tunnel), h("span", null, `${n(tun.on, "túnel encendido", "túneles encendidos")}${tun.bad ? `, ${n(tun.bad, "no llega", "no llegan")}` : ""}`))] : []),
        h("button.now-row", { onclick: () => noticesPanel(btn) }, svg(I.bell), h("span", null, b.n ? n(b.n, "aviso sin leer", "avisos sin leer") : "Avisos anteriores")));
    };
    // Si solo hay avisos, directamente ellos.
    if (!allTasks().length && !tunnelCount().on && !tunnelCount().bad) return noticesPanel(btn);
    paint();
    popover(btn, box, 340);
    const off = onTasks(() => (box.isConnected ? paint() : off()));
  };
  onTasks(render);
  onNotices(render);
  onTunnels(render);
  render();
  return btn;
}
