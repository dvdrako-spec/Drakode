// Panel flotante de buscar y reemplazar (como en la maqueta 5).
import { EditorView, Decoration, DecorationSet, ViewPlugin, ViewUpdate } from "@codemirror/view";
import { RangeSetBuilder, StateEffect, StateField } from "@codemirror/state";
import { SearchQuery, setSearchQuery, getSearchQuery, findNext, findPrevious, replaceNext, replaceAll } from "@codemirror/search";
import { h, svg } from "./util";
import { I } from "./icons";
import { fmtNum } from "./util";

/** Si el panel de buscar está visible en esta vista (resalta las coincidencias). */
export const setFindVisible = StateEffect.define<boolean>();
const findVisible = StateField.define<boolean>({
  create: () => false,
  update: (v, tr) => {
    for (const e of tr.effects) if (e.is(setFindVisible)) v = e.value;
    return v;
  },
});

const matchMark = Decoration.mark({ class: "cm-searchMatch" });
const currentMark = Decoration.mark({ class: "cm-searchMatch cm-searchMatch-selected" });

const matchPlugin = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) {
    this.decorations = this.build(view);
  }
  update(u: ViewUpdate) {
    if (u.docChanged || u.viewportChanged || u.selectionSet || u.transactions.some((t) => t.effects.length)) this.decorations = this.build(u.view);
  }
  build(view: EditorView): DecorationSet {
    const b = new RangeSetBuilder<Decoration>();
    if (!view.state.field(findVisible, false)) return b.finish();
    const q = getSearchQuery(view.state);
    if (!q.search || !q.valid) return b.finish();
    const sel = view.state.selection.main;
    let n = 0;
    for (const { from, to } of view.visibleRanges) {
      const cur = q.getCursor(view.state, Math.max(0, from - 500), Math.min(view.state.doc.length, to + 500));
      let last = -1;
      for (let r = cur.next(); !r.done && n < 2000; r = cur.next()) {
        if (r.value.from < last) continue;
        last = r.value.to;
        n++;
        b.add(r.value.from, r.value.to, r.value.from === sel.from && r.value.to === sel.to ? currentMark : matchMark);
      }
    }
    return b.finish();
  }
}, { decorations: (v) => v.decorations });

export const findHighlight = [findVisible, matchPlugin];

export class FindPanel {
  el: HTMLElement;
  private find: HTMLInputElement;
  private repl: HTMLInputElement;
  private count: HTMLElement;
  private replRow: HTMLElement;
  private caseBtn: HTMLButtonElement;
  private wordBtn: HTMLButtonElement;
  private reBtn: HTMLButtonElement;
  private opts = { caseSensitive: false, wholeWord: false, regexp: false };
  private getView: () => EditorView | null;

  constructor(getView: () => EditorView | null, onClose: () => void) {
    this.getView = getView;
    this.find = h("input", { "aria-label": "Buscar", placeholder: "Buscar", spellcheck: false }) as HTMLInputElement;
    this.repl = h("input", { "aria-label": "Reemplazar por", placeholder: "Reemplazar por", spellcheck: false }) as HTMLInputElement;
    this.count = h("span.count");
    const toggle = (label: string, key: keyof typeof this.opts, text: string, mono = false) => {
      const b = h(`button.chip${mono ? ".mono" : ""}`, { "aria-pressed": "false", "data-tip": label, onclick: () => {
        this.opts[key] = !this.opts[key];
        b.setAttribute("aria-pressed", String(this.opts[key]));
        this.apply();
      } }, text) as HTMLButtonElement;
      return b;
    };
    this.caseBtn = toggle("Distinguir mayúsculas", "caseSensitive", "Aa");
    this.wordBtn = toggle("Palabra completa", "wholeWord", "Palabra");
    this.reBtn = toggle("Expresión regular", "regexp", ".*", true);

    const sq = (icon: string, label: string, fn: () => void, plain = false) =>
      h(`button.btn-sq${plain ? ".plain" : ""}`, { "aria-label": label, "data-tip": label, tabindex: "-1", onclick: fn }, svg(icon));

    this.replRow = h("div.row", null,
      h("label.field", null, this.repl),
      h("button.chip", { style: { height: "28px", border: "0", background: "var(--bg-input)", color: "var(--text)" }, onclick: () => this.replaceOne() }, "Reemplazar"),
      h("button.btn.primary.small", { onclick: () => this.replaceAllNow() }, "Todo"),
    );

    this.el = h("div.find", { role: "search", "aria-label": "Buscar y reemplazar" },
      h("div.row", null,
        h("label.field", null, svg(`<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true" style="color:var(--muted)"><circle cx="11" cy="11" r="7"></circle><path d="M20 20l-4-4"></path></svg>`), this.find, this.count),
        sq(I.up(12), "Anterior (Mayús+Intro)", () => this.prev()),
        sq(I.down(12), "Siguiente (Intro)", () => this.next()),
        sq(I.x, "Cerrar búsqueda (Esc)", onClose, true),
      ),
      this.replRow,
      h("div.row", { style: { gap: "6px" } }, this.caseBtn, this.wordBtn, this.reBtn),
    );

    this.find.addEventListener("input", () => this.apply());
    this.repl.addEventListener("input", () => this.apply());
    this.find.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.shiftKey ? this.prev() : this.next();
      } else if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    });
    this.repl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        if (e.ctrlKey && e.altKey) this.replaceAllNow();
        else this.replaceOne();
      } else if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    });
    this.el.addEventListener("keydown", (e) => {
      if (e.altKey && !e.ctrlKey) {
        const k = e.key.toLowerCase();
        if (k === "c") this.caseBtn.click();
        else if (k === "w") this.wordBtn.click();
        else if (k === "r") this.reBtn.click();
        else return;
        e.preventDefault();
      }
    });
  }

  open(replace: boolean) {
    this.replRow.style.display = replace ? "" : "none";
    const v = this.getView();
    if (v) {
      const sel = v.state.sliceDoc(v.state.selection.main.from, v.state.selection.main.to);
      if (sel && !sel.includes("\n") && sel.length < 200) this.find.value = sel;
    }
    this.apply();
    setTimeout(() => {
      this.find.focus();
      this.find.select();
    }, 0);
  }

  query(): SearchQuery {
    return new SearchQuery({ search: this.find.value, replace: this.repl.value, ...this.opts });
  }

  apply() {
    const v = this.getView();
    if (!v) return;
    v.dispatch({ effects: [setSearchQuery.of(this.query()), setFindVisible.of(true)] });
    this.updateCount();
  }

  private countTimer = 0;
  /** 1.5.3: al escribir con el buscador abierto se cuenta con retardo (no en cada tecla). */
  scheduleCount() {
    clearTimeout(this.countTimer);
    const v = this.getView();
    const big = (v?.state.doc.length || 0) > 1_000_000;
    this.countTimer = window.setTimeout(() => this.updateCount(), big ? 800 : 250);
  }

  updateCount() {
    const v = this.getView();
    if (!v) return;
    const q = this.query();
    this.count.classList.remove("none");
    if (!q.search) {
      this.count.textContent = "";
      return;
    }
    if (!q.valid) {
      this.count.textContent = "no válida";
      this.count.classList.add("none");
      return;
    }
    const cur = q.getCursor(v.state);
    const sel = v.state.selection.main;
    let n = 0;
    let idx = 0;
    for (let r = cur.next(); !r.done; r = cur.next()) {
      n++;
      if (r.value.from === sel.from && r.value.to === sel.to) idx = n;
      if (n >= 99999) break;
    }
    if (n === 0) {
      this.count.textContent = "Sin resultados";
      this.count.classList.add("none");
    } else {
      this.count.textContent = idx ? `${fmtNum(idx)} de ${fmtNum(n)}` : `${fmtNum(n)}`;
    }
  }

  next() {
    const v = this.getView();
    if (v) {
      this.apply();
      findNext(v);
      this.updateCount();
    }
  }
  prev() {
    const v = this.getView();
    if (v) {
      this.apply();
      findPrevious(v);
      this.updateCount();
    }
  }
  replaceOne() {
    const v = this.getView();
    if (v && !v.state.readOnly) {
      this.apply();
      replaceNext(v);
      this.updateCount();
    }
  }
  replaceAllNow() {
    const v = this.getView();
    if (v && !v.state.readOnly) {
      this.apply();
      replaceAll(v);
      this.updateCount();
    }
  }
}
