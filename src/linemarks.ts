// 2.3.1: marcar líneas con un color y ver solo las marcadas (o solo las que
// tienen lo buscado), como en Notepad++. Las demás se esconden, no se borran.
import { EditorState, Extension, Prec, StateEffect, StateField, Text, Transaction } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, keymap, Panel, showPanel } from "@codemirror/view";
import { unfoldAll } from "@codemirror/language";
import { SearchQuery } from "@codemirror/search";
import { app } from "./app";
import { writeClip } from "./clip";
import { keepColors, lineHash, placeLines, SavedColors, SavedLine } from "./colorstore";
import { addStyles, clearStyles, MARK_COLORS, markWithStyle, styledRanges, stylesOf, styleWords } from "./npp";
import { MenuItem, toast } from "./ui";
import { clear, fmtNum, h } from "./util";

// ---------- líneas marcadas ----------

/** style < 0 quita el color. */
const setMarks = StateEffect.define<{ from: number[]; style: number }>();
const lineDecos = MARK_COLORS.map((_, i) => Decoration.line({ class: `cm-lmk cm-lmk-${i}`, mk: i }));

/** Al recargar se sustituye el texto entero: el color sigue en las líneas que no han cambiado. */
function remap(set: DecorationSet, before: Text, after: Text): DecorationSet {
  const out: ReturnType<Decoration["range"]>[] = [];
  set.between(0, before.length, (from, _to, d) => {
    const old = before.lineAt(from);
    if (old.number > after.lines) return;
    const now = after.line(old.number);
    if (now.text === old.text) out.push(d.range(now.from));
  });
  return Decoration.set(out);
}

const lineMarks = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(set, tr) {
    if (tr.docChanged && set.size) {
      let whole = false;
      tr.changes.iterChangedRanges((a, b) => { whole = a === 0 && b === tr.startState.doc.length; });
      set = whole ? remap(set, tr.startState.doc, tr.state.doc) : set.map(tr.changes);
    }
    for (const e of tr.effects) {
      if (!e.is(setMarks)) continue;
      const at = new Set(e.value.from);
      set = set.update({ filter: (from) => !at.has(from), add: e.value.style < 0 ? [] : e.value.from.map((p) => lineDecos[e.value.style].range(p)), sort: true });
    }
    return set;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** Principios de las líneas que toca la selección (o la del cursor). */
function selectedLines(st: EditorState): number[] {
  const out = new Set<number>();
  for (const r of st.selection.ranges) {
    const a = st.doc.lineAt(r.from).number;
    let b = st.doc.lineAt(r.to).number;
    // La selección que acaba al principio de una línea no la incluye.
    if (b > a && st.doc.line(b).from === r.to) b--;
    const hidden = st.field(filterField, false)?.decos;
    for (let n = a; n <= b; n++) {
      const from = st.doc.line(n).from;
      if (!hidden || !isHidden(hidden, from)) out.add(from);
    }
  }
  return [...out].sort((x, y) => x - y);
}

let hinted = false;
function hint(n: number) {
  if (hinted) return;
  hinted = true;
  toast(`${n === 1 ? "Línea marcada" : `${fmtNum(n)} líneas marcadas`}. Ctrl+9 enseña solo las marcadas.`, "info", 5000);
}

/** Marca las líneas de la selección; si ya eran todas de ese color, lo quita. */
export function markLines(v: EditorView, style: number): boolean {
  const from = selectedLines(v.state);
  const have = new Map<number, number>();
  v.state.field(lineMarks).between(from[0], from[from.length - 1], (p, _t, d) => { have.set(p, d.spec.mk); });
  const off = style >= 0 && from.every((p) => have.get(p) === style);
  v.dispatch({ effects: setMarks.of({ from, style: off ? -1 : style }) });
  if (style >= 0 && !off) hint(from.length);
  return true;
}

/** Marca con un color todas las líneas que tienen lo buscado. */
export function markMatches(v: EditorView, q: SearchQuery, style: number) {
  const lines = matchLines(v.state, q);
  if (!lines.length) return toast("Sin resultados que marcar");
  v.dispatch({ effects: setMarks.of({ from: lines.map((n) => v.state.doc.line(n).from), style }) });
  hint(lines.length);
}

export function clearAllColors(v: EditorView) {
  const from: number[] = [];
  v.state.field(lineMarks).between(0, v.state.doc.length, (p) => { from.push(p); });
  v.dispatch({ effects: setMarks.of({ from, style: -1 }) });
  clearStyles(v);
}

/** Números de línea por color: la línea entera marcada o un texto suyo marcado. */
type ByColor = Set<number>[];
const cache = new WeakMap<DecorationSet, WeakMap<DecorationSet, ByColor>>();
function byColor(st: EditorState): ByColor {
  const a = st.field(lineMarks, false), b = stylesOf(st);
  if (!a) return MARK_COLORS.map(() => new Set());
  let m = cache.get(a);
  if (!m) cache.set(a, (m = new WeakMap()));
  let out = m.get(b);
  if (!out) {
    const res: ByColor = MARK_COLORS.map(() => new Set<number>());
    a.between(0, st.doc.length, (p, _t, d) => { res[d.spec.mk].add(st.doc.lineAt(p).number); });
    styledRanges(st, (p, style) => res[style].add(st.doc.lineAt(p).number));
    m.set(b, (out = res));
  }
  return out;
}

function colorLines(st: EditorState, style: number): number[] {
  const c = byColor(st);
  const s = style >= 0 ? c[style] : new Set(c.flatMap((x) => [...x]));
  return [...s].sort((a, b) => a - b);
}

export const markedCount = (st: EditorState) => colorLines(st, -1).length;

export function matchLines(st: EditorState, q: SearchQuery): number[] {
  const out: number[] = [];
  if (!q.search || !q.valid) return out;
  let last = 0;
  const cur = q.getCursor(st);
  for (let r = cur.next(); !r.done; r = cur.next()) {
    if (last && r.value.to <= st.doc.line(last).to) continue;
    const a = Math.max(last + 1, st.doc.lineAt(r.value.from).number);
    const b = st.doc.lineAt(r.value.to).number;
    for (let n = a; n <= b; n++) out.push(n);
    last = Math.max(last, b);
  }
  return out;
}

// ---------- ver solo unas líneas ----------

export type LineFilter = { kind: "color"; style: number } | { kind: "query"; q: SearchQuery };
interface FilterState { f: LineFilter; lines: number[]; decos: DecorationSet }
const setFilter = StateEffect.define<LineFilter | null>();
const hide = Decoration.replace({ block: true });

function isHidden(decos: DecorationSet, pos: number): boolean {
  let hit = false;
  decos.between(pos, pos, () => { hit = true; return false; });
  return hit;
}

function compute(st: EditorState, f: LineFilter): FilterState | null {
  const lines = f.kind === "color" ? colorLines(st, f.style) : matchLines(st, f.q);
  if (!lines.length) return null;
  const doc = st.doc;
  const out: ReturnType<Decoration["range"]>[] = [];
  let prev = 0;
  for (const n of [...lines, doc.lines + 1]) {
    if (n > prev + 1) out.push(hide.range(doc.line(prev + 1).from, doc.line(n - 1).to));
    prev = n;
  }
  return { f, lines, decos: Decoration.set(out) };
}

const filterField = StateField.define<FilterState | null>({
  create: () => null,
  update(cur, tr) {
    for (const e of tr.effects) if (e.is(setFilter)) return e.value && compute(tr.state, e.value);
    if (!cur) return cur;
    const marks = cur.f.kind === "color" && (tr.state.field(lineMarks) !== tr.startState.field(lineMarks) || stylesOf(tr.state) !== stylesOf(tr.startState));
    if (tr.docChanged || marks) return compute(tr.state, cur.f);
    // Ir a una línea escondida (ir a la línea, F3, marcadores…): se vuelve a ver todo.
    if (tr.selection && (tr.isUserEvent("select.search") || !tr.annotation(Transaction.userEvent)) && isHidden(cur.decos, tr.state.selection.main.head)) return null;
    return cur;
  },
  provide: (f) => [
    EditorView.decorations.from(f, (s) => s?.decos || Decoration.none),
    EditorView.atomicRanges.of((v) => v.state.field(f)?.decos || Decoration.none),
    // Con líneas escondidas no se escribe: se podría borrar algo sin verlo.
    Prec.highest(EditorState.readOnly.computeN([f], (st) => (st.field(f) ? [true] : []))),
    showPanel.from(f, (s) => (s ? filterBar : null)),
  ],
});

export const activeFilter = (st: EditorState) => st.field(filterField, false)?.f || null;

/** Enseña solo unas líneas. Devuelve false si no hay ninguna. */
export function showOnly(v: EditorView, f: LineFilter): boolean {
  unfoldAll(v);
  const next = compute(v.state, f);
  if (!next) {
    clearFilter(v);
    return false;
  }
  // El cursor va a la primera línea visible desde donde estaba.
  const here = v.state.doc.lineAt(v.state.selection.main.head).number;
  const n = next.lines.find((x) => x >= here) ?? next.lines[next.lines.length - 1];
  const keep = n === here;
  const pos = keep ? v.state.selection.main.head : v.state.doc.line(n).from;
  v.dispatch({ effects: [setFilter.of(f), EditorView.scrollIntoView(pos, { y: "center" })], selection: keep ? undefined : { anchor: pos }, userEvent: "select" });
  return true;
}

export function clearFilter(v: EditorView): boolean {
  if (!v.state.field(filterField, false)) return false;
  v.dispatch({ effects: setFilter.of(null) });
  // Ya con todas las líneas puestas: se queda en la que se estaba mirando.
  v.dispatch({ effects: EditorView.scrollIntoView(v.state.selection.main.head, { y: "center" }) });
  return true;
}

export function toggleMarkedOnly(v: EditorView): boolean {
  if (clearFilter(v)) return true;
  if (!showOnly(v, { kind: "color", style: -1 })) toast("No hay líneas marcadas. Selecciona unas líneas y pulsa Ctrl+1 a Ctrl+8 (cada número es un color).", "info", 5000);
  return true;
}

/** Texto entre dos posiciones sin las líneas escondidas. */
export function visibleText(st: EditorState, from: number, to: number): string {
  const f = st.field(filterField, false);
  if (!f) return st.sliceDoc(from, to);
  const a = st.doc.lineAt(from).number, b = st.doc.lineAt(to).number;
  return f.lines.filter((n) => n >= a && n <= b).map((n) => {
    const l = st.doc.line(n);
    return st.sliceDoc(Math.max(from, l.from), Math.min(to, l.to));
  }).join("\n");
}

function filterBar(v: EditorView): Panel {
  const dom = h("div.cm-colorbar");
  const render = () => {
    const s = v.state.field(filterField, false);
    clear(dom);
    if (!s) return;
    const { f } = s;
    const text = () => visibleText(v.state, 0, v.state.doc.length);
    dom.append(h("b", null, `${fmtNum(s.lines.length)} de ${fmtNum(v.state.doc.lines)} líneas`));
    if (f.kind === "color") {
      const btn = (style: number, label: string, el: Node | string) =>
        h("button.chip", { "aria-pressed": String(f.style === style), "aria-label": label, "data-tip": label, onclick: () => showOnly(v, { kind: "color", style }) }, el);
      dom.append(btn(-1, "Todas las marcadas", "Todas"));
      byColor(v.state).forEach((set, i) => {
        if (set.size) dom.append(btn(i, `Solo ${MARK_COLORS[i][1].toLowerCase()} (${fmtNum(set.size)})`, h("i.cdot", { style: { background: MARK_COLORS[i][0] } })));
      });
    } else dom.append(h("span", null, "con lo buscado"));
    dom.append(h("span.grow"),
      h("button.chip", { onclick: async () => toast((await writeClip(text())) ? "Líneas copiadas" : "No se pudo copiar") }, "Copiar"),
      h("button.chip", { "data-tip": "Abrir estas líneas en un documento nuevo", onclick: () => {
        const t = text();
        app.ws.newFile();
        const w = app.ws.view;
        if (w) w.dispatch({ changes: { from: 0, insert: t } });
      } }, "A un documento nuevo"),
      h("button.chip", { "data-tip": "Volver a ver todas las líneas (Esc)", onclick: () => { clearFilter(v); v.focus(); } }, "Ver todo"));
  };
  render();
  return { dom, top: true, update: (u) => { if (u.startState.field(filterField, false) !== u.state.field(filterField, false)) render(); } };
}

// ---------- menús y atajos ----------

/** «Marcar líneas», «Marcar texto» y «Ver solo»: clic derecho y menú Editar. */
export function colorMenus(v: EditorView): MenuItem[] {
  const c = byColor(v.state);
  const total = markedCount(v.state);
  const on = !!activeFilter(v.state);
  const done = (fn: () => unknown) => () => { fn(); v.focus(); };
  return [
    { label: "Marcar líneas con color", items: [
      ...MARK_COLORS.map(([sw, name], i) => ({ label: name, key: `Ctrl+${i + 1}`, swatch: sw, action: done(() => markLines(v, i)) })),
      { separator: true, label: "" },
      { label: "Quitar el color de estas líneas", action: done(() => markLines(v, -1)) },
      { label: "Quitar todos los colores", disabled: !total, action: done(() => clearAllColors(v)) },
    ] },
    { label: "Marcar este texto con color", items: [
      ...MARK_COLORS.map(([sw, name], i) => ({ label: name, swatch: sw, action: done(() => markWithStyle(v, i)) })),
      { separator: true, label: "" },
      { label: "Quitar todos los colores", disabled: !total, action: done(() => clearAllColors(v)) },
    ] },
    { label: "Ver solo las líneas marcadas", disabled: !total && !on, items: [
      { label: `Todas las marcadas (${fmtNum(total)})`, key: "Ctrl+9", action: done(() => showOnly(v, { kind: "color", style: -1 })) },
      ...MARK_COLORS.flatMap(([sw, name], i) => (c[i].size ? [{ label: `${name} (${fmtNum(c[i].size)})`, swatch: sw, action: done(() => showOnly(v, { kind: "color", style: i })) }] : [])),
      { separator: true, label: "" },
      { label: "Ver todo", key: "Esc", disabled: !on, action: done(() => clearFilter(v)) },
    ] },
  ];
}

/** 2.5: los colores de este archivo se guardan al cambiar. `key`: "" = no se guardan. */
function remember(key: () => string): Extension {
  return EditorView.updateListener.of((u) => {
    const a = u.startState.field(lineMarks, false), b = u.state.field(lineMarks, false);
    if (a === b && styleWords(u.startState) === styleWords(u.state)) return;
    const k = key();
    if (!k) return;
    const st = u.state;
    keepColors(k, () => {
      const lines: SavedLine[] = [];
      st.field(lineMarks).between(0, st.doc.length, (p, _t, d) => {
        const l = st.doc.lineAt(p);
        lines.push([l.number, d.spec.mk, lineHash(l.text)]);
      });
      return { lines, words: styleWords(st).map((w): [number, string] => [w.style, w.text]) };
    });
  });
}

/** 2.5: los colores guardados de un archivo, como cambios para su estado. */
export function colorEffects(st: EditorState, s: SavedColors): StateEffect<unknown>[] {
  const seen = new Map<number, string>();
  const at = (n: number) => {
    let x = seen.get(n);
    if (x === undefined) seen.set(n, (x = lineHash(st.doc.line(n).text)));
    return x;
  };
  const ok = (c: number) => Number.isInteger(c) && c >= 0 && c < MARK_COLORS.length;
  const put = placeLines(s.lines.filter((l) => ok(l[1])), st.doc.lines, at);
  return [
    ...MARK_COLORS.map((_, c) => ({ c, from: [...new Set(put.filter((x) => x[1] === c).map(([n]) => st.doc.line(n).from))] })).filter((x) => x.from.length).map((x) => setMarks.of({ from: x.from, style: x.c })),
    ...addStyles(s.words.filter((w) => ok(w[0]) && typeof w[1] === "string" && w[1]).map(([style, text]) => ({ style, text }))),
  ];
}

export function lineMarksExt(key: () => string = () => ""): Extension {
  return [
    remember(key),
    lineMarks,
    filterField,
    Prec.high(keymap.of([
      ...MARK_COLORS.map((_, i) => ({ key: `Mod-${i + 1}`, run: (v: EditorView) => markLines(v, i) })),
      { key: "Mod-9", run: toggleMarkedOnly },
      { key: "Escape", run: (v) => v.state.selection.ranges.length === 1 && clearFilter(v) },
    ])),
  ];
}
