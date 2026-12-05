// Seguir un número o extensión en todos los logs abiertos (se resalta y se
// listan sus apariciones en una pestaña).
import { api } from "./api";
import { app } from "./app";
import { follow, levelOf, setFollowState } from "./logshared";
import type { LogTab } from "./logview";
import { prompt } from "./ui";
import { clear, errMsg, fmtNum, h } from "./util";
import { CustomTab } from "./workspace";

// ----- seguir un número o extensión en todos los logs abiertos -----

export class FollowTab extends CustomTab {
  type = "follow" as const;
  el = h("div.follow-tab");
  constructor(public term: string) {
    super();
  }
  title() {
    return `Seguir «${this.term}»`;
  }
  color() {
    return "#e8710a";
  }
  key() {
    return "follow";
  }
  async render() {
    clear(this.el);
    const logs = app.ws.allTabs().filter((t) => t instanceof CustomTab && t.type === "log" && (t as LogTab).info) as LogTab[];
    const isNum = /^[\d+#*]+$/.test(this.term);
    const pattern = isNum ? `(?<![0-9])${this.term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![0-9])` : this.term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    this.el.appendChild(h("div.follow-head", null, h("h2", null, `«${this.term}» en ${logs.length} ${logs.length === 1 ? "log abierto" : "logs abiertos"}`),
      h("p", null, isNum ? "Se buscan apariciones exactas del número (no dentro de otros números). Doble clic en una línea para ir a ella en su log." : "Doble clic en una línea para ir a ella en su log."),
      h("div", null, h("button.btn.small", { onclick: () => followNumber() }, "Seguir otro…"), " ", h("button.btn.small", { onclick: () => { setFollowTerm(""); app.ws.closeTab(this); } }, "Dejar de seguir"))));
    if (!logs.length) {
      this.el.appendChild(h("div.side-note", null, "Abre uno o más logs primero."));
      return;
    }
    for (const lt of logs) {
      const sec = h("section.follow-sec", null, h("div.side-section", null, `${lt.title()}${lt.subtitle() ? " · " + lt.subtitle() : ""} · buscando…`));
      this.el.appendChild(sec);
      try {
        const r = await api.logSearch(lt.info!.id, pattern, true, 300);
        clear(sec);
        sec.appendChild(h("div.side-section", null, `${lt.title()}${lt.subtitle() ? " · " + lt.subtitle() : ""} · ${fmtNum(r.count)} ${r.count === 1 ? "vez" : "veces"}${r.count > r.lines.length ? ` (se muestran ${r.lines.length})` : ""}`));
        for (const l of r.lines) {
          const t = h("span.lt");
          const re = new RegExp(pattern, "g");
          let last = 0;
          let m: RegExpExecArray | null;
          while ((m = re.exec(l.text))) {
            t.append(l.text.slice(last, m.index), h("mark", null, m[0]));
            last = m.index + m[0].length;
            if (!m[0]) re.lastIndex++;
          }
          t.append(l.text.slice(last));
          sec.appendChild(h(`div.lrow.${levelOf(l.text) || "x"}`, { ondblclick: () => { app.ws.activate(lt); lt.jumpToLine(l.n); } }, h("span.ln", null, fmtNum(l.n)), t));
        }
      } catch (e) {
        sec.appendChild(h("div.side-note", null, errMsg(e)));
      }
    }
  }
  onShow() {}
}

export function setFollowTerm(term: string) {
  setFollowState(term);
  for (const t of app.ws.allTabs()) if (t instanceof CustomTab && t.type === "log") (t as LogTab).refreshFollow();
}

export async function followNumber() {
  const term = await prompt("Seguir un número o extensión", "Se resalta en todos los logs abiertos y se listan sus apariciones", follow().term, { okLabel: "Seguir" });
  if (!term?.trim()) return;
  setFollowTerm(term.trim());
  let t = app.ws.find("follow") as FollowTab | undefined;
  if (t) {
    t.term = term.trim();
    app.ws.activate(t);
    t.group?.renderTabs();
  } else {
    t = new FollowTab(term.trim());
    app.ws.addTab(t);
  }
  await t.render();
}
