// Comparar dos textos (maqueta 9): copia local, servidor, otro archivo o versión del historial.
import { EditorState } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { MergeView, goToNextChunk, goToPreviousChunk, diff, Change } from "@codemirror/merge";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api } from "./api";
import { app } from "./app";
import { I } from "./icons";
import { highlight, langFor } from "./languages";
import { contextMenu, iconButton, MenuItem, modal, prompt, toast } from "./ui";
import { basename, clear, errMsg, h, fmtWhen } from "./util";
import { CustomTab, StatusItem, TextTab } from "./workspace";

export interface Side {
  title: string;
  sub: string;
  text: string;
  /** Si se da, «Traer todo a la izquierda» y la edición escriben en esta pestaña. */
  tab?: TextTab;
}

function ignoreWsDiff(a: string, b: string): readonly Change[] {
  return diff(a, b).filter((c) => !(a.slice(c.fromA, c.toA).trim() === "" && b.slice(c.fromB, c.toB).trim() === ""));
}

export class CompareTab extends CustomTab {
  type = "compare" as const;
  el: HTMLElement;
  private mv: MergeView | null = null;
  private host: HTMLElement;
  private countEl: HTMLElement;
  private ignoreWs = false;
  private onlyChanges = false;
  path: string;

  constructor(private left: Side, private right: Side, private name: string) {
    super();
    this.path = `${left.title} ↔ ${right.title}`;
    this.countEl = h("span.count");
    this.host = h("div", { style: { flexGrow: "1", minHeight: "0", display: "flex" } });
    this.el = h("div", { style: { flexGrow: "1", display: "flex", flexDirection: "column", minHeight: "0" } });
    this.build();
  }

  title() {
    return `Comparar — ${this.name}`;
  }
  color() {
    return "#0a5fcc";
  }
  status(): StatusItem[] {
    return [{ text: "Quitado", tip: "Rojo: solo en la izquierda" }, { text: "Añadido", tip: "Verde: solo en la derecha" }, { text: "UTF-8" }];
  }

  private chip(label: string, pressed: boolean, fn: () => void) {
    return h("button.chip", { "aria-pressed": String(pressed), onclick: fn }, label);
  }

  private build() {
    clear(this.el);
    const bar = h("div.cmp-bar", null,
      this.countEl,
      iconButton(I.up(12), "Diferencia anterior", "Mayús+F7", () => this.step(-1), "btn-sq"),
      iconButton(I.down(12), "Diferencia siguiente", "F7", () => this.step(1), "btn-sq"),
      h("span.sep"),
      this.chip("Ignorar espacios", this.ignoreWs, () => { this.ignoreWs = !this.ignoreWs; this.build(); }),
      this.chip("Solo cambios", this.onlyChanges, () => { this.onlyChanges = !this.onlyChanges; this.build(); }),
      h("button.chip", { onclick: () => this.swap() }, "Intercambiar lados"),
      h("span.grow"),
      h("button.btn.small", { onclick: () => this.takeAllLeft(), title: "La izquierda queda igual que la derecha" }, "Traer todo a la izquierda"),
    );
    const heads = h("div.cmp-heads", null,
      h("div", null, h("b", null, this.left.title), h("span", null, this.left.sub)),
      h("div", null, h("b", null, this.right.title), h("span", null, this.right.sub)),
    );
    this.el.append(bar, heads, this.host);
    this.mount();
  }

  /** Texto de un lado: si es una pestaña abierta, el que tiene AHORA. */
  private textOf(s: Side): string {
    const t = s.tab;
    if (!t || !t.group) return s.text;
    return (t.group.active === t && t.group.view ? t.group.view.state : t.state).doc.toString();
  }

  private swap() {
    // Lo editado en la izquierda se va con ella a la derecha.
    if (this.mv) this.left.text = this.mv.a.state.doc.toString();
    [this.left, this.right] = [this.right, this.left];
    this.build();
  }

  private mount() {
    this.mv?.destroy();
    this.mv = null;
    clear(this.host);
    const lang = langFor(this.name).load();
    const ext = (editable: boolean) => [
      lineNumbers(),
      highlight,
      lang,
      EditorView.editable.of(editable),
      EditorState.readOnly.of(!editable),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) {
          this.updateCount();
          if (editable && this.left.tab?.group) {
            this.left.text = u.state.doc.toString();
            app.ws.replaceContent(this.left.tab, this.left.text);
          }
        }
      }),
    ];
    this.mv = new MergeView({
      a: { doc: this.textOf(this.left), extensions: ext(!!this.left.tab) },
      b: { doc: this.textOf(this.right), extensions: ext(false) },
      parent: this.host,
      highlightChanges: true,
      gutter: true,
      revertControls: this.left.tab ? "b-to-a" : undefined,
      collapseUnchanged: this.onlyChanges ? { margin: 2, minSize: 4 } : undefined,
      diffConfig: this.ignoreWs ? { override: ignoreWsDiff, timeout: 2000 } : { timeout: 2000 },
    });
    this.mv.dom.style.flexGrow = "1";
    this.updateCount();
  }

  private updateCount() {
    const n = this.mv?.chunks.length ?? 0;
    this.countEl.textContent = n === 0 ? "Sin diferencias" : n === 1 ? "1 diferencia" : `${n} diferencias`;
  }

  private step(d: 1 | -1) {
    if (!this.mv) return;
    const v = this.mv.b;
    (d > 0 ? goToNextChunk : goToPreviousChunk)({ state: v.state, dispatch: (tr) => v.dispatch(tr) });
    v.focus();
  }

  private takeAllLeft() {
    if (!this.mv) return;
    if (!this.left.tab) {
      toast("La izquierda no es un archivo abierto: no se puede modificar.");
      return;
    }
    const a = this.mv.a;
    a.dispatch({ changes: { from: 0, to: a.state.doc.length, insert: this.mv.b.state.doc.toString() } });
    toast("Copiado. Guarda la pestaña para conservar el cambio.");
  }

  onShow() {
    // La pestaña comparada puede haber cambiado mientras no se veía esta.
    if (this.mv && (this.mv.a.state.doc.toString() !== this.textOf(this.left) || this.mv.b.state.doc.toString() !== this.textOf(this.right))) this.mount();
    requestAnimationFrame(() => {
      this.mv?.a.requestMeasure();
      this.mv?.b.requestMeasure();
    });
  }

  dispose() {
    this.mv?.destroy();
  }
}

export function openCompare(left: Side, right: Side, name: string) {
  const t = new CompareTab(left, right, name);
  app.ws.addTab(t);
}

async function readSide(s: { path: string; remote: boolean; connId?: string }): Promise<Side> {
  if (s.remote && s.connId) {
    const d = await api.sftpReadText(s.connId, s.path);
    const c = app.remote.conns.find((x) => x.id === s.connId);
    return { title: c?.name || "Servidor", sub: s.path, text: d.text };
  }
  return { title: basename(s.path), sub: s.path, text: await api.readForCompare(s.path) };
}

export async function compareEntries(a: { path: string; remote: boolean; connId?: string }, b: { path: string; remote: boolean; connId?: string }) {
  try {
    const [l, r] = await Promise.all([readSide(a), readSide(b)]);
    openCompare(l, r, basename(a.path));
  } catch (e) {
    toast(errMsg(e), "error");
  }
}

function current(t: TextTab): Side {
  const sub = t.source.kind === "remote" ? `${t.source.connName} · ${t.isDirty() ? "sin guardar" : "abierto"}` : t.isDirty() ? "sin guardar" : "abierto";
  return { title: t.title(), sub, text: t.state.doc.toString(), tab: t };
}

/** Menú «Comparar con…» (maqueta 9). */
export function compareMenu(t: TextTab, x: number, y: number) {
  const items: MenuItem[] = [
    { title: true, label: "Comparar con…" },
    { label: "Otro archivo…", action: async () => {
      const p = await openDialog({ title: "Comparar con" });
      if (typeof p !== "string") return;
      try {
        openCompare(current(t), { title: basename(p), sub: p, text: await api.readForCompare(p) }, t.title());
      } catch (e) {
        toast(errMsg(e), "error");
      }
    } },
  ];
  // El mismo archivo en otra conexión (p. ej. el mismo .conf en dos clientes).
  items.push({ label: "El mismo archivo en otra conexión…", action: async () => {
    const src = t.source;
    const def = src.kind === "remote" ? src.path : basename(src.kind === "local" ? src.path : t.title());
    const pick = await pickRemoteFile(`Comparar «${t.title()}» con…`, def, src.kind === "remote" ? src.connId : "");
    if (!pick) return;
    try {
      if (!(await app.remote.ensureConnected(pick.connId))) return;
      const d = await api.sftpReadText(pick.connId, pick.path);
      const c = app.remote.conns.find((x) => x.id === pick.connId);
      const leftTitle = src.kind === "remote" ? src.connName : "Copia local";
      openCompare({ ...current(t), title: leftTitle }, { title: c?.name || "Servidor", sub: `en el servidor · ahora · ${pick.path}`, text: d.text }, t.title());
    } catch (e) {
      toast(errMsg(e), "error");
    }
  } });
  if (t.source.kind === "remote") {
    const s = t.source;
    items.push({ label: "La versión del servidor ahora", action: async () => {
      try {
        const d = await api.sftpReadText(s.connId, s.path);
        openCompare(current(t), { title: s.connName, sub: "en el servidor · ahora", text: d.text }, t.title());
      } catch (e) {
        toast(errMsg(e), "error");
      }
    } });
  } else if (t.source.kind === "local") {
    const local = t.source.path;
    const connected = app.remote.conns.filter((c) => app.remote.connected.has(c.id));
    for (const c of connected) {
      items.push({ label: `El mismo en ${c.name}…`, action: async () => {
        const rp = await prompt(`Comparar con ${c.name}`, "Ruta en el servidor", (c.remoteDir || "") + "/" + basename(local));
        if (!rp) return;
        try {
          const d = await api.sftpReadText(c.id, rp);
          openCompare({ ...current(t), title: "Copia local" }, { title: c.name, sub: `en el servidor · ahora · ${rp}`, text: d.text }, t.title());
        } catch (e) {
          toast(errMsg(e), "error");
        }
      } });
    }
  }
  items.push({ label: "Una versión del historial local", action: () => app.ws.toggleHistory(t) });
  items.push({ label: "La última versión guardada", action: () => {
    openCompare(current(t), { title: "Guardado", sub: "en disco", text: t.saved.toString() }, t.title());
  } });
  contextMenu(x, y, items);
}

/** Elige conexión SSH y ruta en el servidor. */
export function pickRemoteFile(title: string, path: string, notConn = ""): Promise<{ connId: string; path: string } | null> {
  const conns = app.remote.sshConns().filter((c) => c.id !== notConn);
  if (!conns.length) {
    toast("No hay otras conexiones SSH guardadas", "error");
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let done = false;
    const sel = h("select.input", null, ...conns.map((c) => h("option", { value: c.id, selected: app.remote.connected.has(c.id) && !done },
      `${c.group ? c.group.split("/").pop() + " › " : ""}${c.name}${app.remote.connected.has(c.id) ? " (conectada)" : ""}`))) as HTMLSelectElement;
    const inp = h("input.input", { value: path, spellcheck: false }) as HTMLInputElement;
    const fin = (v: { connId: string; path: string } | null) => {
      if (done) return;
      done = true;
      close();
      resolve(v);
    };
    const ok = () => (inp.value.trim() ? fin({ connId: sel.value, path: inp.value.trim() }) : inp.focus());
    inp.addEventListener("keydown", (e) => { if (e.key === "Enter") ok(); });
    const d = h("div.dialog", null,
      h("h2", null, title),
      h("label.field-label", null, "Conexión", sel),
      h("label.field-label", null, "Ruta en el servidor", inp),
      h("div.buttons", null, h("span.grow"),
        h("button.btn", { onclick: () => fin(null) }, "Cancelar"),
        h("button.btn.primary", { onclick: ok }, "Comparar")));
    const close = modal(d, () => fin(null));
    setTimeout(() => inp.focus(), 0);
  });
}

export function compareWithVersion(t: TextTab, text: string, when: number, kind: string) {
  openCompare(current(t), { title: `${kind[0].toUpperCase()}${kind.slice(1)} · ${fmtWhen(when)}`, sub: "historial local", text }, t.title());
}
