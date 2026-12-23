// Panel flotante de buscar y reemplazar (como en la maqueta 5).
import { EditorView, Decoration, DecorationSet, ViewPlugin, ViewUpdate } from "@codemirror/view";
import { RangeSetBuilder, StateEffect, StateField, Text } from "@codemirror/state";
import { SearchQuery, setSearchQuery, getSearchQuery, findNext, findPrevious, replaceNext, replaceAll } from "@codemirror/search";
import { clear, h, svg } from "./util";
import { I } from "./icons";
import { fmtNum } from "./util";
import { foldPattern } from "./foldtext";
import { activeFilter, clearFilter, markMatches, matchLines, showOnly } from "./linemarks";
import { MARK_COLORS } from "./npp";
import { contextMenu } from "./ui";

// Se recuerdan mientras Drakode está abierto (el panel se crea de nuevo cada vez).
const opts = { caseSensitive: false, wholeWord: false, regexp: false };
/** Distinguir tildes: al buscar, no; al reemplazar, sí (para no cambiar «cómo» al reemplazar «como»). */
const accents = { find: false, replace: true };
let listOpen = false;
const past: string[] = [];
const LIST_MAX = 500;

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
  private accBtn: HTMLButtonElement;
  private onlyBtn: HTMLButtonElement;
  private list: HTMLElement;
  private replacing = false;
  /** Solo las líneas con lo buscado (sigue puesto aunque a medio escribir no haya ninguna). */
  private only = false;
  private busy = false;
  private pastAt = -1;
  /** Desde dónde se busca mientras se escribe. */
  private origin = 0;
  private getView: () => EditorView | null;

  constructor(getView: () => EditorView | null, onClose: () => void) {
    this.getView = getView;
    this.find = h("input", { "aria-label": "Buscar", placeholder: "Buscar", spellcheck: false }) as HTMLInputElement;
    this.repl = h("input", { "aria-label": "Reemplazar por", placeholder: "Reemplazar por", spellcheck: false }) as HTMLInputElement;
    this.count = h("span.count");
    const toggle = (label: string, key: keyof typeof opts, text: string, mono = false) => {
      const b = h(`button.chip${mono ? ".mono" : ""}`, { "aria-pressed": String(opts[key]), "data-tip": label, onclick: () => {
        opts[key] = !opts[key];
        b.setAttribute("aria-pressed", String(opts[key]));
        this.accBtn.disabled = opts.regexp;
        this.apply();
      } }, text) as HTMLButtonElement;
      return b;
    };
    this.caseBtn = toggle("Distinguir mayúsculas", "caseSensitive", "Aa");
    this.wordBtn = toggle("Palabra completa", "wholeWord", "Palabra");
    this.reBtn = toggle("Expresión regular", "regexp", ".*", true);
    this.accBtn = h("button.chip", { "data-tip": "Distinguir tildes (como ≠ cómo)", onclick: () => {
      const k = this.replacing ? "replace" : "find";
      accents[k] = !accents[k];
      this.accBtn.setAttribute("aria-pressed", String(accents[k]));
      this.apply();
    } }, "Tildes") as HTMLButtonElement;
    this.accBtn.disabled = opts.regexp;
    this.onlyBtn = h("button.chip", { "aria-pressed": "false", "data-tip": "Ver solo las líneas con lo buscado", onclick: () => {
      this.only = !this.only;
      this.applyOnly();
    } }, "Filtrar") as HTMLButtonElement;
    const listBtn = h("button.chip", { "aria-pressed": String(listOpen), "data-tip": "Lista de todas las líneas encontradas", onclick: () => {
      listOpen = !listOpen;
      listBtn.setAttribute("aria-pressed", String(listOpen));
      this.updateCount();
    } }, "Lista");
    const markBtn = h("button.chip", { "data-tip": "Marcar con un color las líneas encontradas", onclick: () => {
      const v = this.getView();
      const r = markBtn.getBoundingClientRect();
      if (v) contextMenu(r.left, r.bottom + 4, MARK_COLORS.map(([sw, name], i) => ({ label: name, swatch: sw, action: () => markMatches(v, this.query(), i) })));
    } }, "Marcar");
    this.list = h("div.find-list");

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
      h("div.row", { style: { gap: "6px" } }, this.caseBtn, this.wordBtn, this.reBtn, this.accBtn, h("span.grow"), listBtn, this.onlyBtn, markBtn),
      this.list,
    );

    this.find.addEventListener("input", () => {
      this.pastAt = -1;
      this.apply();
      this.jump();
    });
    this.repl.addEventListener("input", () => this.apply());
    this.find.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        this.remember();
        e.shiftKey ? this.prev() : this.next();
      } else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && past.length) {
        e.preventDefault();
        this.pastAt = Math.max(-1, Math.min(past.length - 1, this.pastAt + (e.key === "ArrowUp" ? 1 : -1)));
        this.find.value = this.pastAt < 0 ? "" : past[this.pastAt];
        this.apply();
        this.jump();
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
    this.replacing = replace;
    this.accBtn.setAttribute("aria-pressed", String(accents[replace ? "replace" : "find"]));
    const v = this.getView();
    if (v) {
      const sel = v.state.sliceDoc(v.state.selection.main.from, v.state.selection.main.to);
      if (sel && !sel.includes("\n") && sel.length < 200) this.find.value = sel;
      this.origin = v.state.selection.main.from;
      this.only = activeFilter(v.state)?.kind === "query";
    }
    this.apply();
    setTimeout(() => {
      this.find.focus();
      this.find.select();
    }, 0);
  }

  query(): SearchQuery {
    // Sin expresión regular se busca tal cual (C:\nuevo no es un salto de línea).
    if (opts.regexp) return new SearchQuery({ search: this.find.value, replace: this.repl.value, ...opts });
    if (accents[this.replacing ? "replace" : "find"]) return new SearchQuery({ search: this.find.value, replace: this.repl.value, ...opts, literal: true });
    return new SearchQuery({ search: foldPattern(this.find.value), replace: this.repl.value.replace(/\$/g, "$$$$"), ...opts, regexp: true, literal: true });
  }

  private remember() {
    const q = this.find.value;
    if (!q) return;
    const i = past.indexOf(q);
    if (i >= 0) past.splice(i, 1);
    past.unshift(q);
    past.length = Math.min(past.length, 30);
    this.pastAt = 0;
  }

  /** Mientras se escribe, va a la primera coincidencia desde donde estaba el cursor. */
  private jump() {
    const v = this.getView();
    const q = this.query();
    if (!v || !q.search || !q.valid) return;
    const from = Math.min(this.origin, v.state.doc.length);
    let r = q.getCursor(v.state, from).next();
    if (r.done && from) r = q.getCursor(v.state).next();
    if (r.done) return;
    v.dispatch({ selection: { anchor: r.value.from, head: r.value.to }, effects: EditorView.scrollIntoView(r.value.from, { y: "center" }), userEvent: "select.search" });
    this.updateCount();
  }

  private applyOnly() {
    const v = this.getView();
    if (!v) return;
    this.busy = true;
    const cur = activeFilter(v.state);
    const q = this.query();
    if (this.only) {
      if (!(cur?.kind === "query" && cur.q.eq(q))) showOnly(v, { kind: "query", q });
    }
    else if (cur?.kind === "query") clearFilter(v);
    this.busy = false;
    this.onlyBtn.setAttribute("aria-pressed", String(this.only));
  }

  /** El filtro se ha quitado desde otro sitio (Esc, «Ver todo»…). */
  syncFilter() {
    if (this.busy) return;
    const v = this.getView();
    this.only = !!v && activeFilter(v.state)?.kind === "query";
    this.onlyBtn.setAttribute("aria-pressed", String(this.only));
  }

  private listed: { doc: Text; q: SearchQuery } | null = null;
  private renderList(v: EditorView, q: SearchQuery) {
    if (listOpen && this.listed?.doc === v.state.doc && this.listed.q.eq(q)) return;
    this.listed = listOpen ? { doc: v.state.doc, q } : null;
    clear(this.list);
    if (!listOpen || !q.search || !q.valid) return;
    const lines = matchLines(v.state, q);
    for (const n of lines.slice(0, LIST_MAX)) {
      const l = v.state.doc.line(n);
      const m = q.getCursor(v.state, l.from, l.to).next();
      const [a, b] = m.done ? [0, 0] : [m.value.from - l.from, m.value.to - l.from];
      const cut = Math.max(0, a - 24);
      this.list.append(h("button", { title: l.text.slice(0, 500), onclick: () => {
        v.dispatch({ selection: { anchor: l.from + a, head: l.from + b }, effects: EditorView.scrollIntoView(l.from + a, { y: "center" }), userEvent: "select.search" });
        this.origin = l.from + a;
        this.updateCount();
      } }, h("span.n", null, fmtNum(n)), h("span.t", null, (cut ? "…" : "") + l.text.slice(cut, a), h("mark", null, l.text.slice(a, b)), l.text.slice(b, b + 200))));
    }
    if (lines.length > LIST_MAX) this.list.append(h("div.side-note", null, `Se enseñan ${LIST_MAX} de ${fmtNum(lines.length)} líneas. «Filtrar» las enseña todas.`));
  }

  apply() {
    const v = this.getView();
    if (!v) return;
    v.dispatch({ effects: [setSearchQuery.of(this.query()), setFindVisible.of(true)] });
    if (this.only) this.applyOnly();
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
    this.renderList(v, q);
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
      this.origin = v.state.selection.main.from;
      this.updateCount();
    }
  }
  prev() {
    const v = this.getView();
    if (v) {
      this.apply();
      findPrevious(v);
      this.origin = v.state.selection.main.from;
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
