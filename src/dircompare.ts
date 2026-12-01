// Comparar dos carpetas (1.5): de este equipo o de cualquier servidor
// conectado. Doble clic en un archivo distinto abre la comparación de texto.
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api, CmpItem, Side } from "./api";
import { app } from "./app";
import { modal, toast } from "./ui";
import { basename, clear, errMsg, fmtDate, fmtSize, h } from "./util";
import { CustomTab, StatusItem } from "./workspace";
import { settings } from "./settings";

const STATE_LABEL: Record<CmpItem["state"], string> = { left: "Solo a la izquierda", right: "Solo a la derecha", diff: "Distinto", same: "Igual" };

function sideName(s: Side): string {
  if (!s.conn) return `Este equipo · ${s.path}`;
  const c = app.remote.conns.find((x) => x.id === s.conn);
  return `${c?.name || "Servidor"} · ${s.path}`;
}

export class DirCompareTab extends CustomTab {
  type = "dircompare" as const;
  el: HTMLElement;
  private list: HTMLElement;
  private summary: HTMLElement;
  private items: CmpItem[] = [];
  private filter: "all" | "changes" = "changes";
  private content = false;

  constructor(public left: Side, public right: Side) {
    super();
    this.list = h("div.dc-list");
    this.summary = h("span.dc-summary");
    const chip = (label: string, on: () => boolean, fn: () => void) => {
      const b = h("button.chip", { onclick: () => { fn(); sync(); } }, label);
      const sync = () => b.setAttribute("aria-pressed", String(on()));
      sync();
      return b;
    };
    this.el = h("div.dc-tab", null,
      h("div.term-bar", null,
        h("span.term-where", null, `${sideName(this.left)}  ↔  ${sideName(this.right)}`),
        h("span.grow"),
        this.summary,
        chip("Solo diferencias", () => this.filter === "changes", () => { this.filter = this.filter === "changes" ? "all" : "changes"; this.render(); }),
        chip("Mirar contenido", () => this.content, () => { this.content = !this.content; this.run(); }),
        h("button.btn.small", { onclick: () => this.run() }, "Volver a comparar")),
      h("div.dc-head", null, h("span", null, "Archivo"), h("span", null, "Estado"), h("span", null, "Izquierda"), h("span", null, "Derecha")),
      this.list);
    this.run();
  }

  title() {
    return `Carpetas — ${basename(this.left.path)} ↔ ${basename(this.right.path)}`;
  }
  color() {
    return "#0a5fcc";
  }
  key() {
    return `dircmp:${this.left.conn}:${this.left.path}|${this.right.conn}:${this.right.path}`;
  }
  status(): StatusItem[] {
    const n = (s: string) => this.items.filter((i) => i.state === s).length;
    return [{ text: `${n("diff")} distintos` }, { text: `${n("left")} solo izq.` }, { text: `${n("right")} solo der.` }, { text: `${n("same")} iguales` }];
  }

  async run() {
    clear(this.list);
    this.list.appendChild(h("div.side-note", null, "Comparando…"));
    try {
      const exclude = settings.syncExclude.split(/[,;\n]/).map((x) => x.trim()).filter(Boolean);
      const r = await api.dirCompare(this.left, this.right, exclude, this.content);
      this.items = r.items;
      if (r.truncated) toast("Hay demasiados archivos: se compararon los primeros 20 000", "error");
    } catch (e) {
      clear(this.list);
      this.list.appendChild(h("div.side-note", null, errMsg(e)));
      return;
    }
    this.render();
    app.ws.renderStatus();
  }

  private render() {
    clear(this.list);
    const show = this.items.filter((i) => this.filter === "all" || i.state !== "same");
    this.summary.textContent = `${this.items.length} archivos`;
    if (!show.length) {
      this.list.appendChild(h("div.side-note", null, this.items.length ? "Las dos carpetas son iguales." : "Las carpetas están vacías."));
      return;
    }
    for (const i of show.slice(0, 5000)) {
      const cell = (size: number, mtime: number, present: boolean) => h("span.dc-cell", null, present ? `${fmtSize(size)} · ${fmtDate(mtime)}` : "—");
      const row = h(`div.dc-row.dc-${i.state}`, { tabindex: "0", title: i.state === "diff" ? "Doble clic para comparar el contenido" : "" },
        h("span.dc-name", null, i.rel),
        h("span.dc-state", null, STATE_LABEL[i.state]),
        cell(i.leftSize, i.leftMtime, i.state !== "right"),
        cell(i.rightSize, i.rightMtime, i.state !== "left"));
      row.addEventListener("dblclick", () => this.openDiff(i));
      this.list.appendChild(row);
    }
  }

  private async openDiff(i: CmpItem) {
    if (i.state === "left" || i.state === "right") return;
    try {
      const [a, b] = await Promise.all([api.dirCompareRead(this.left, i.rel), api.dirCompareRead(this.right, i.rel)]);
      const { openCompare } = await import("./compare");
      openCompare({ title: sideName(this.left), sub: i.rel, text: a }, { title: sideName(this.right), sub: i.rel, text: b }, basename(i.rel));
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }
}

export function openDirCompare(left: Side, right: Side) {
  const t = new DirCompareTab(left, right);
  const existing = app.ws.find(t.key());
  if (existing) {
    app.ws.activate(existing);
    (existing as DirCompareTab).run();
    return;
  }
  app.ws.addTab(t);
}

/** Pide la otra carpeta (de este equipo o de un servidor) y compara. */
export async function compareFolderWith(left: Side) {
  const conns = app.remote.sshConns();
  const sel = h("select.input", null,
    h("option", { value: "" }, "Este equipo"),
    ...conns.map((c) => h("option", { value: c.id, selected: c.id === left.conn }, `${c.group ? c.group.split("/").pop() + " › " : ""}${c.name}${app.remote.connected.has(c.id) ? " (conectada)" : ""}`))) as HTMLSelectElement;
  const inp = h("input.input", { value: left.path, spellcheck: false }) as HTMLInputElement;
  const browse = h("button.btn", { onclick: async () => {
    const p = await openDialog({ directory: true, title: "Carpeta para comparar" });
    if (typeof p === "string") {
      sel.value = "";
      inp.value = p;
    }
  } }, "Examinar…");
  const res = await new Promise<Side | null>((resolve) => {
    const fin = (v: Side | null) => {
      close();
      resolve(v);
    };
    const ok = () => (inp.value.trim() ? fin({ conn: sel.value, path: inp.value.trim() }) : inp.focus());
    inp.addEventListener("keydown", (e) => e.key === "Enter" && ok());
    const d = h("div.dialog", null,
      h("h2", null, `Comparar «${basename(left.path)}» con…`),
      h("label.field-label", null, "Dónde", sel),
      h("label.field-label", null, "Carpeta", h("div.row", { style: { display: "flex", gap: "8px" } }, inp, browse)),
      h("div.buttons", null, h("span.grow"),
        h("button.btn", { onclick: () => fin(null) }, "Cancelar"),
        h("button.btn.primary", { onclick: ok }, "Comparar")));
    const close = modal(d, () => fin(null));
    setTimeout(() => inp.focus(), 0);
  });
  if (!res) return;
  if (res.conn && !(await app.remote.ensureConnected(res.conn))) return;
  if (left.conn && !(await app.remote.ensureConnected(left.conn))) return;
  openDirCompare(left, res);
}
