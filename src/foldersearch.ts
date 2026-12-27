// Buscar y reemplazar en toda la carpeta (maqueta 14, Ctrl+Mayús+F).
import { EditorView } from "@codemirror/view";
import { api, SearchQuery, SearchResult } from "./api";
import { app } from "./app";
import { chip } from "./sidehead";
import { modal, toast } from "./ui";
import { basename, clear, debounce, dirname, errMsg, fmtNum, fmtSize, h, isWin } from "./util";
import { TextTab } from "./workspace";
import { fileIcon } from "./fileicon";

/** Lo de «Contenido» en Archivos: busca con el campo de arriba, que le pasa la barra lateral. */
export class FolderSearchPanel {
  el: HTMLElement;
  private repl: HTMLInputElement;
  private include: HTMLInputElement;
  private summary: HTMLElement;
  private results: HTMLElement;
  private title: HTMLElement;
  private opts = { caseSensitive: false, wholeWord: false, isRegex: false };
  private seq = 0;
  private undoBar: HTMLElement;

  /** Lo que solo se ve si se pide: opciones y reemplazar. */
  readonly show = { opts: false, repl: false };
  private rows: { opts: HTMLElement; repl: HTMLElement };

  constructor(private find: HTMLInputElement) {
    const inp = (label: string, ph: string) => h("input.input", { "aria-label": label, placeholder: ph, spellcheck: false }) as HTMLInputElement;
    this.repl = inp("Reemplazar por", "Reemplazar por");
    this.include = inp("Incluir solo", "Incluir solo: *.conf, *.py, config");
    this.include.classList.add("small");
    this.summary = h("div.fs-summary");
    this.results = h("div.fs-results");
    this.title = h("div.side-title");
    this.undoBar = h("div.fs-undo");
    const opt = (label: string, key: keyof typeof this.opts, text: string) => {
      const b = chip(text, false, () => {
        this.opts[key] = !this.opts[key];
        b.setAttribute("aria-pressed", String(this.opts[key]));
        this.search();
      }, label);
      return b;
    };
    const run = debounce(() => this.search(), 450);
    this.repl.addEventListener("input", run);
    this.include.addEventListener("input", run);
    this.rows = {
      opts: h("div.fs-row", null, opt("Distinguir mayúsculas", "caseSensitive", "Aa"), opt("Palabra completa", "wholeWord", "Palabra"), opt("Expresión regular", "isRegex", ".*"), this.include),
      repl: h("div.fs-row", null, this.repl, h("button.btn.small", { onclick: () => this.replaceAll(), "data-tip": "Reemplazar en todos los archivos (con vista previa)" }, "Reemplazar…")),
    };
    this.el = h("div.fs", null,
      h("div.fs-form", null, this.rows.opts, this.rows.repl, this.title, this.summary, this.undoBar),
      this.results);
    this.sync();
  }

  private sync() {
    this.rows.opts.hidden = !this.show.opts;
    this.rows.repl.hidden = !this.show.repl;
  }
  toggle(k: "opts" | "repl") {
    this.show[k] = !this.show[k];
    // Escondido no puede seguir contando: lo de reemplazar se vacía.
    if (k === "repl" && !this.show.repl) this.repl.value = "";
    this.sync();
    if (this.show[k]) (k === "repl" ? this.repl : this.include).focus();
    else this.find.focus();
    this.search();
  }
  /** Hay alguna opción puesta (para que se note aunque estén escondidas). */
  tuned = () => Object.values(this.opts).some(Boolean) || !!this.include.value.trim();

  private root(): string | null {
    return app.sidebar.localRoot();
  }

  onShow() {
    const r = this.root();
    this.title.textContent = r ? `En «${basename(r)}», de este PC` : "";
    const t = app.ws.active;
    if (t instanceof TextTab && app.ws.view) {
      const st = app.ws.view.state;
      const sel = st.sliceDoc(st.selection.main.from, st.selection.main.to);
      if (sel && !sel.includes("\n") && sel.length < 200) this.find.value = sel;
    }
    if (!r) {
      clear(this.results);
      this.summary.textContent = "";
      this.results.appendChild(h("div.side-note", null, "El contenido se busca en las carpetas de este PC. Abre una (Ctrl+Mayús+O)."));
      this.results.appendChild(h("button.btn.small", { style: { margin: "0 14px" }, onclick: async () => { await app.sidebar.pickFolder(); app.sidebar.setView("search"); } }, "Abrir carpeta…"));
    }
    if (this.find.value) this.search();
  }

  private query(withReplace: boolean): SearchQuery {
    return { search: this.find.value, replace: withReplace && this.repl.value !== "" ? this.repl.value : withReplace ? "" : null, ...this.opts, include: this.include.value };
  }

  search = async () => {
    const root = this.root();
    if (!root) return;
    const n = ++this.seq;
    if (!this.find.value) {
      clear(this.results);
      this.summary.textContent = "";
      return;
    }
    this.summary.textContent = "Buscando…";
    try {
      const r = await api.folderSearch(root, this.query(this.repl.value !== ""));
      if (n !== this.seq) return;
      this.render(r);
    } catch (e) {
      if (n !== this.seq) return;
      this.summary.textContent = errMsg(e);
      clear(this.results);
    }
  }

  private render(r: SearchResult) {
    clear(this.results);
    this.summary.textContent = r.total
      ? `${fmtNum(r.total)} ${r.total === 1 ? "coincidencia" : "coincidencias"} en ${fmtNum(r.files.length)} ${r.files.length === 1 ? "archivo" : "archivos"}${r.truncated ? " (se muestran las primeras)" : ""}`
      : `Sin resultados en ${fmtNum(r.scanned)} archivos`;
    if (r.skipped?.length) {
      const big = r.skipped;
      const note = h("details.fs-skipped", null,
        h("summary", null, `${big.length} ${big.length === 1 ? "archivo grande no se ha mirado" : "archivos grandes no se han mirado"} (más de 5 MB)`),
        ...big.slice(0, 50).map(([p, size]) => h("button.hit", { title: p, onclick: () => app.ws.openLocal(p) },
          h("span.htext", null, basename(p)), h("span.meta", null, fmtSize(size)))));
      this.results.appendChild(note);
    }
    for (const f of r.files) {
      const dir = dirname(f.rel);
      this.results.appendChild(h("div.fh", { title: f.path },
        fileIcon(basename(f.path)),
        h("span.fname", null, basename(f.path)),
        f.gz ? h("span.badge", { "data-tip": "Dentro del .gz (solo lectura: no se reemplaza)" }, "gz") : null,
        dir && dir !== f.rel ? h("span.fdir", null, basename(dir)) : null,
        h("span.cnt", null, String(f.count))));
      for (const hit of f.hits) {
        const before = hit.text.slice(Math.max(0, hit.col - 30), hit.col);
        const match = hit.text.slice(hit.col, hit.col + hit.len);
        const after = hit.text.slice(hit.col + hit.len, hit.col + hit.len + 80);
        this.results.appendChild(h("button.hit", {
          title: hit.after != null ? `Quedará: ${hit.after.trim()}` : hit.text.trim(),
          onclick: () => this.open(f.path, hit.line, hit.col, hit.len),
        },
          h("span.ln2", null, String(hit.line)),
          h("span.htext", null, (hit.col > 30 ? "…" : "") + before.trimStart(), h("mark", null, match), after)));
      }
    }
  }

  /** Deja a mano «Deshacer reemplazo» hasta la siguiente vez. */
  private showUndo(backupDir: string, files: number) {
    clear(this.undoBar);
    if (!files) return;
    const btn = h("button.btn.small", { onclick: async () => {
      btn.setAttribute("disabled", "true");
      try {
        const u = await api.folderReplaceUndo(backupDir);
        for (const p of u.restored) {
          const t = app.ws.allTabs().find((x) => x instanceof TextTab && x.source.kind === "local" && same(x.source.path, p)) as TextTab | undefined;
          if (t && !t.isDirty()) await app.ws.reload(t);
        }
        toast(`Deshecho: ${u.restored.length} ${u.restored.length === 1 ? "archivo vuelve" : "archivos vuelven"} a como estaban.`, "info");
        if (u.errors.length) toast(u.errors.join("\n"), "error", 8000);
        clear(this.undoBar);
        this.search();
      } catch (e) {
        btn.removeAttribute("disabled");
        toast(errMsg(e), "error");
      }
    } }, "Deshacer reemplazo");
    this.undoBar.append(h("span", null, `Reemplazo hecho en ${files} ${files === 1 ? "archivo" : "archivos"}.`), btn);
  }

  private async open(path: string, line: number, col: number, len: number) {
    const t = await app.ws.openLocal(path, { asText: !/\.gz$/i.test(path) });
    if (!(t instanceof TextTab)) return;
    const v = app.ws.view;
    if (!v) return;
    const l = v.state.doc.line(Math.min(line, v.state.doc.lines));
    const from = Math.min(l.from + col, l.to);
    v.dispatch({ selection: { anchor: from, head: Math.min(from + len, l.to) }, effects: EditorView.scrollIntoView(from, { y: "center" }) });
    v.focus();
  }

  /** Enseña primero todos los cambios y guarda una copia de cada archivo antes de tocarlo. */
  private async replaceAll() {
    const root = this.root();
    if (!root || !this.find.value) return;
    let r: SearchResult;
    try {
      r = await api.folderSearch(root, this.query(true));
    } catch (e) {
      toast(errMsg(e), "error");
      return;
    }
    // Lo que está dentro de un .gz se puede buscar, pero no reemplazar.
    r = { ...r, files: r.files.filter((f) => !f.gz) };
    r.total = r.files.reduce((a, f) => a + f.count, 0);
    if (!r.total) return toast("No hay nada que reemplazar");
    const dirty = app.ws.allTabs().filter((t) => t instanceof TextTab && t.isDirty() && t.source.kind === "local") as TextTab[];
    const checks = new Map<string, HTMLInputElement>();
    const list = h("div.preview-list");
    for (const f of r.files) {
      const isDirty = dirty.some((t) => t.source.kind === "local" && same(t.source.path, f.path));
      // Con cambios sin guardar no se marca: al guardar la pestaña se perdería el reemplazo.
      const cb = h("input", { type: "checkbox", checked: !isDirty }) as HTMLInputElement;
      checks.set(f.path, cb);
      list.appendChild(h("label.pv-file", null, cb, h("b", null, f.rel), h("span.meta", null, ` · ${f.count}`), isDirty ? h("span.warn", null, " · tiene cambios sin guardar en Drakode") : null));
      for (const hit of f.hits.slice(0, 50)) {
        list.appendChild(h("div.pv-line", null, h("span.ln2", null, String(hit.line)),
          h("div", null, h("div.pv-old", null, hit.text.trim()), h("div.pv-new", null, (hit.after || "").trim()))));
      }
    }
    const ok = await new Promise<boolean>((resolve) => {
      let done = false;
      const fin = (v: boolean) => {
        if (done) return;
        done = true;
        close();
        resolve(v);
      };
      const d = h("div.dialog.wide", null,
        h("h2", null, `Reemplazar ${fmtNum(r.total)} ${r.total === 1 ? "coincidencia" : "coincidencias"} en ${r.files.length} ${r.files.length === 1 ? "archivo" : "archivos"}`),
        h("p", null, "Revisa los cambios. Antes de tocar cada archivo se guarda una copia, por si quieres deshacerlo. Se respeta su codificación y sus finales de línea."),
        r.truncated ? h("p", null, h("b", null, "Hay más coincidencias de las que se enseñan: "), "solo se tocan los archivos de esta lista. Repite el reemplazo para seguir con el resto.") : null,
        list,
        h("div.buttons", null, h("span.grow"),
          h("button.btn", { onclick: () => fin(false) }, "Cancelar"),
          h("button.btn.primary", { onclick: () => fin(true) }, "Reemplazar")));
      const close = modal(d, () => fin(false));
    });
    if (!ok) return;
    const paths = r.files.map((f) => f.path).filter((p) => checks.get(p)?.checked);
    if (!paths.length) return toast("No has marcado ningún archivo");
    try {
      const res = await api.folderReplace(root, this.query(true), paths);
      // Recarga las pestañas abiertas de esos archivos (si no tienen cambios propios).
      for (const [p] of res.changed) {
        const t = app.ws.allTabs().find((x) => x instanceof TextTab && x.source.kind === "local" && same(x.source.path, p)) as TextTab | undefined;
        if (t && !t.isDirty()) await app.ws.reload(t);
      }
      const n = res.changed.reduce((a, [, c]) => a + c, 0);
      toast(`Reemplazadas ${fmtNum(n)} en ${res.changed.length} archivos. Copias en ${res.backupDir}`, "info", 7000);
      this.showUndo(res.backupDir, res.changed.length);
      if (res.errors.length) toast(res.errors.join("\n"), "error", 8000);
      this.search();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }
}

function same(a: string, b: string) {
  return isWin ? a.toLowerCase() === b.toLowerCase() : a === b;
}
