// 2.1: lo que faltaba frente a Notepad++ (auditoría de la 2.0): marcadores,
// marcar con colores, ver el fin de línea, macros, autocompletar palabras,
// hash y reemplazar en todas las pestañas.
import { completeAnyWord, autocompletion } from "@codemirror/autocomplete";
import { Compartment, EditorSelection, EditorState, Extension, Prec, RangeSet, RangeSetBuilder, StateEffect, StateField } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, gutter, GutterMarker, keymap, runScopeHandlers, ViewPlugin, ViewUpdate, WidgetType } from "@codemirror/view";
import { deleteLine, moveLineDown, moveLineUp, toggleComment } from "@codemirror/commands";
import { app } from "./app";
import { settings, update } from "./settings";
import { clear, h } from "./util";
import { modal, toast } from "./ui";
import { TextTab } from "./tabs";

export const nppC = new Compartment();

// ---------- marcadores (Ctrl+F2 / F2 / Mayús+F2) ----------

const toggleMark = StateEffect.define<number>();
const clearMarks = StateEffect.define<null>();

class BookmarkMarker extends GutterMarker {
  elementClass = "cm-bookmark-line";
  toDOM() {
    return h("span.cm-bookmark");
  }
}
const bookmarkMarker = new BookmarkMarker();

const bookmarks = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(set, tr) {
    set = set.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(clearMarks)) set = RangeSet.empty;
      if (e.is(toggleMark)) {
        let has = false;
        set.between(e.value, e.value, () => { has = true; });
        set = has ? set.update({ filter: (from) => from !== e.value }) : set.update({ add: [bookmarkMarker.range(e.value)], sort: true });
      }
    }
    return set;
  },
});

function marksList(v: EditorView): number[] {
  const out: number[] = [];
  v.state.field(bookmarks).between(0, v.state.doc.length, (from) => { out.push(from); });
  return out;
}

export function toggleBookmark(v: EditorView): boolean {
  const line = v.state.doc.lineAt(v.state.selection.main.head);
  v.dispatch({ effects: toggleMark.of(line.from) });
  return true;
}

export function nextBookmark(v: EditorView, dir: 1 | -1): boolean {
  const list = marksList(v);
  if (!list.length) {
    toast("No hay marcadores. Ctrl+F2 pone uno en la línea.");
    return true;
  }
  const here = v.state.doc.lineAt(v.state.selection.main.head).from;
  const target = dir > 0 ? list.find((p) => p > here) ?? list[0] : [...list].reverse().find((p) => p < here) ?? list[list.length - 1];
  v.dispatch({ selection: EditorSelection.cursor(target), scrollIntoView: true });
  return true;
}

export function clearBookmarks(v: EditorView): boolean {
  v.dispatch({ effects: clearMarks.of(null) });
  return true;
}

/** Copia o borra las líneas marcadas (como Buscar › Marcadores en Notepad++). */
export function bookmarkedLines(v: EditorView, action: "copy" | "delete") {
  const lines = marksList(v).map((p) => v.state.doc.lineAt(p));
  if (!lines.length) return toast("No hay marcadores");
  if (action === "copy") {
    import("./clip").then((m) => m.writeClip(lines.map((l) => l.text).join("\n")));
    toast(`${lines.length} líneas copiadas`);
  } else if (!v.state.readOnly) {
    v.dispatch({ changes: lines.map((l) => ({ from: l.from, to: Math.min(v.state.doc.length, l.to + 1) })), effects: clearMarks.of(null) });
  }
}

const bookmarkGutter = gutter({
  class: "cm-bookmark-gutter",
  markers: (v) => v.state.field(bookmarks),
  domEventHandlers: {
    mousedown(v, line) {
      v.dispatch({ effects: toggleMark.of(line.from) });
      return true;
    },
  },
});

// ---------- marcar con colores (8 estilos) ----------

export const MARK_COLORS: [string, string][] = [
  ["#ffd60a", "Amarillo"], ["#30d158", "Verde"], ["#64d2ff", "Azul claro"], ["#ff9f0a", "Naranja"],
  ["#ff6b9a", "Rosa"], ["#bf5af2", "Morado"], ["#ff453a", "Rojo"], ["#8e8e93", "Gris"],
];
const addStyle = StateEffect.define<{ style: number; text: string }>();
const clearStyle = StateEffect.define<number>(); // -1 = todos
const markDecos = MARK_COLORS.map((_, i) => Decoration.mark({ class: `cm-mk cm-mk-${i}`, mk: i }));

interface StyleState { words: { style: number; text: string }[]; decos: DecorationSet }

function buildDecos(doc: string, words: StyleState["words"]): DecorationSet {
  const found: { from: number; to: number; style: number }[] = [];
  for (const w of words) {
    if (!w.text) continue;
    let i = doc.indexOf(w.text);
    let n = 0;
    while (i >= 0 && n++ < 20000) {
      found.push({ from: i, to: i + w.text.length, style: w.style });
      i = doc.indexOf(w.text, i + w.text.length);
    }
  }
  found.sort((a, b) => a.from - b.from || a.to - b.to);
  const b = new RangeSetBuilder<Decoration>();
  for (const f of found) b.add(f.from, f.to, markDecos[f.style]);
  return b.finish();
}

const styles = StateField.define<StyleState>({
  create: () => ({ words: [], decos: Decoration.none }),
  update(st, tr) {
    let words = st.words;
    let changed = false;
    for (const e of tr.effects) {
      if (e.is(addStyle)) { words = [...words.filter((w) => w.text !== e.value.text), e.value]; changed = true; }
      if (e.is(clearStyle)) { words = e.value < 0 ? [] : words.filter((w) => w.style !== e.value); changed = true; }
    }
    if (!changed && !tr.docChanged) return st;
    return { words, decos: words.length ? buildDecos(tr.state.doc.toString(), words) : Decoration.none };
  },
  provide: (f) => EditorView.decorations.from(f, (s) => s.decos),
});

export function markWithStyle(v: EditorView, style: number) {
  const r = v.state.selection.main;
  let text = v.state.sliceDoc(r.from, r.to);
  if (!text) {
    const w = v.state.wordAt(r.head);
    if (w) text = v.state.sliceDoc(w.from, w.to);
  }
  if (!text || text.includes("\n")) return toast("Selecciona una palabra o un texto de una línea");
  v.dispatch({ effects: addStyle.of({ style, text }) });
}

export const styleWords = (st: EditorState) => st.field(styles, false)?.words || [];
export const addStyles = (words: { style: number; text: string }[]) => words.map((w) => addStyle.of(w));

/** Textos marcados de este documento (para ver solo sus líneas). */
export const stylesOf = (st: EditorState): DecorationSet => st.field(styles, false)?.decos || Decoration.none;
export function styledRanges(st: EditorState, fn: (from: number, style: number) => void) {
  stylesOf(st).between(0, st.doc.length, (from, _to, d) => { fn(from, d.spec.mk); });
}

export function clearStyles(v: EditorView, style = -1) {
  v.dispatch({ effects: clearStyle.of(style) });
}

// ---------- ver el fin de línea (CR LF / LF) ----------

class EolWidget extends WidgetType {
  constructor(readonly label: string) { super(); }
  eq(o: EolWidget) { return o.label === this.label; }
  toDOM() { return h("span.cm-eol", { "aria-hidden": "true" }, this.label); }
  ignoreEvent() { return true; }
}

function eolPlugin(t: TextTab): Extension {
  return ViewPlugin.fromClass(class {
    decorations: DecorationSet;
    constructor(v: EditorView) { this.decorations = this.build(v); }
    update(u: ViewUpdate) { if (u.docChanged || u.viewportChanged) this.decorations = this.build(u.view); }
    build(v: EditorView) {
      const label = t.eol === "CRLF" ? "CR LF" : "LF";
      const w = Decoration.widget({ widget: new EolWidget(label), side: 1 });
      const b = new RangeSetBuilder<Decoration>();
      for (const { from, to } of v.visibleRanges) {
        let pos = from;
        while (pos <= to) {
          const line = v.state.doc.lineAt(pos);
          if (line.number < v.state.doc.lines) b.add(line.to, line.to, w);
          pos = line.to + 1;
        }
      }
      return b.finish();
    }
  }, { decorations: (p) => p.decorations });
}

export function toggleEol() {
  update({ showEol: !settings.showEol });
  app.ws.applySettings();
}

// ---------- macros (Ctrl+Mayús+R graba / para, Ctrl+Mayús+P reproduce) ----------

interface Key { key: string; code: string; ctrl: boolean; shift: boolean; alt: boolean; meta: boolean }
let recording: Key[] | null = null;
let macro: Key[] = [];

export function isRecording() { return recording !== null; }
export function hasMacro() { return macro.length > 0; }

export function toggleRecording() {
  if (recording) {
    macro = recording;
    recording = null;
    document.body.classList.remove("macro-rec");
    toast(macro.length ? `Macro guardada (${macro.length} pulsaciones). Ctrl+Mayús+P la repite.` : "Macro vacía");
  } else {
    recording = [];
    document.body.classList.add("macro-rec");
    toast("Grabando macro… Ctrl+Mayús+R para parar.", "info", 2500);
  }
  app.toolbar?.render();
}

const recorder = EditorView.domEventHandlers({
  keydown(e) {
    if (!recording) return false;
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && e.shiftKey && (e.key === "R" || e.key === "r" || e.key === "P" || e.key === "p")) return false;
    if (["Shift", "Control", "Alt", "Meta"].includes(e.key)) return false;
    recording.push({ key: e.key, code: e.code, ctrl: e.ctrlKey, shift: e.shiftKey, alt: e.altKey, meta: e.metaKey });
    return false;
  },
});

export function playMacro(v: EditorView, times = 1): boolean {
  if (recording) return true;
  if (!macro.length) {
    toast("No hay macro. Ctrl+Mayús+R empieza a grabar.");
    return true;
  }
  if (v.state.readOnly) return true;
  for (let n = 0; n < times; n++) {
    for (const k of macro) {
      const ev = new KeyboardEvent("keydown", { key: k.key, code: k.code, ctrlKey: k.ctrl, shiftKey: k.shift, altKey: k.alt, metaKey: k.meta, bubbles: true, cancelable: true });
      if (runScopeHandlers(v, ev, "editor")) continue;
      if (k.key.length === 1 && !k.ctrl && !k.alt && !k.meta) v.dispatch(v.state.replaceSelection(k.key), { userEvent: "input.type", scrollIntoView: true });
    }
  }
  return true;
}

export async function playMacroTimes(v: EditorView) {
  const input = h("input.input", { type: "number", min: "1", value: "10", style: { width: "100px" } }) as HTMLInputElement;
  const d = h("div.dialog", null, h("h2", null, "Repetir la macro"), h("p", null, "¿Cuántas veces?"), input,
    h("div.buttons", null, h("button.btn", { onclick: () => close() }, "Cancelar"), h("button.btn.primary", { onclick: () => { close(); playMacro(v, Math.min(10000, parseInt(input.value, 10) || 1)); } }, "Repetir")));
  const close = modal(d);
  input.select();
}

// ---------- hash (MD5, SHA-1, SHA-256) ----------

function md5(bytes: Uint8Array): string {
  const K = new Uint32Array(64).map((_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32));
  const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  const len = bytes.length;
  const words = new Uint32Array((((len + 8) >> 6) + 1) * 16);
  for (let i = 0; i < len; i++) words[i >> 2] |= bytes[i] << ((i % 4) * 8);
  words[len >> 2] |= 0x80 << ((len % 4) * 8);
  words[words.length - 2] = (len * 8) >>> 0;
  words[words.length - 1] = Math.floor((len * 8) / 2 ** 32);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  for (let o = 0; o < words.length; o += 16) {
    let a = a0, b = b0, c = c0, d = d0;
    for (let i = 0; i < 64; i++) {
      let f: number, g: number;
      if (i < 16) { f = (b & c) | (~b & d); g = i; }
      else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; }
      else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) % 16; }
      else { f = c ^ (b | ~d); g = (7 * i) % 16; }
      const s = S[(i >> 4) * 4 + (i % 4)];
      const x = (a + f + K[i] + words[o + g]) >>> 0;
      a = d; d = c; c = b;
      b = (b + ((x << s) | (x >>> (32 - s)))) >>> 0;
    }
    a0 = (a0 + a) >>> 0; b0 = (b0 + b) >>> 0; c0 = (c0 + c) >>> 0; d0 = (d0 + d) >>> 0;
  }
  return [a0, b0, c0, d0].map((n) => [0, 8, 16, 24].map((s) => ((n >>> s) & 255).toString(16).padStart(2, "0")).join("")).join("");
}

async function sha(alg: "SHA-1" | "SHA-256", bytes: Uint8Array): Promise<string> {
  const buf = await crypto.subtle.digest(alg, bytes as BufferSource);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function hashDialog(v: EditorView) {
  const r = v.state.selection.main;
  const text = r.empty ? v.state.doc.toString() : v.state.sliceDoc(r.from, r.to);
  const bytes = new TextEncoder().encode(text);
  const rows: [string, string][] = [["MD5", md5(bytes)], ["SHA-1", await sha("SHA-1", bytes)], ["SHA-256", await sha("SHA-256", bytes)]];
  const list = h("div.hash-list");
  for (const [name, val] of rows) {
    list.append(h("div.hash-row", null, h("span.hash-name", null, name), h("code.hash-val", null, val),
      h("button.btn.small", { onclick: () => { import("./clip").then((m) => m.writeClip(val)); toast(`${name} copiado`); } }, "Copiar")));
  }
  const d = h("div.dialog", null, h("h2", null, "Hash"), h("p.desc", null, r.empty ? "Del documento entero (UTF-8)." : "De lo seleccionado (UTF-8)."), list,
    h("div.buttons", null, h("button.btn.primary", { onclick: () => close() }, "Cerrar")));
  const close = modal(d);
}

export { md5 as md5Hex };

// ---------- reemplazar en todas las pestañas abiertas ----------

export async function replaceInTabs() {
  const find = h("input.input", { placeholder: "Buscar" }) as HTMLInputElement;
  const repl = h("input.input", { placeholder: "Reemplazar por" }) as HTMLInputElement;
  const cs = h("input", { type: "checkbox" }) as HTMLInputElement;
  const out = h("div.side-note");
  const run = () => {
    const q = find.value;
    if (!q) return;
    let total = 0, files = 0;
    const flags = cs.checked ? "g" : "gi";
    const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
    for (const t of app.ws.allTabs()) {
      if (!(t instanceof TextTab) || t.readonly) continue;
      const tt = t;
      const g = tt.group;
      if (g && g.active === tt && g.view) tt.state = g.view.state;
      const doc = tt.state.doc.toString();
      const n = (doc.match(re) || []).length;
      if (!n) continue;
      app.ws.applyChanges(tt, { from: 0, to: doc.length, insert: doc.replace(re, () => repl.value) });
      total += n;
      files++;
    }
    clear(out);
    out.append(total ? `${total} cambios en ${files} ${files === 1 ? "pestaña" : "pestañas"}. Ctrl+Z en cada una para deshacer.` : "No se encontró en ninguna pestaña.");
    app.ws.changed();
  };
  const d = h("div.dialog", null, h("h2", null, "Reemplazar en todas las pestañas abiertas"), find, repl,
    h("label.check", null, cs, " Distinguir mayúsculas"), out,
    h("div.buttons", null, h("button.btn", { onclick: () => close() }, "Cerrar"), h("button.btn.primary", { onclick: run }, "Reemplazar en todas")));
  const close = modal(d);
  find.focus();
}

// ---------- extensión del editor ----------

export function nppKeys(): Extension {
  return Prec.high(keymap.of([
    { key: "Mod-F2", run: toggleBookmark },
    { key: "F2", run: (v) => nextBookmark(v, 1) },
    { key: "Shift-F2", run: (v) => nextBookmark(v, -1) },
    { key: "Mod-Shift-F2", run: clearBookmarks },
    { key: "Mod-Shift-r", run: () => { toggleRecording(); return true; } },
    { key: "Mod-Shift-p", run: (v) => playMacro(v) },
    // Atajos de Notepad++ que no chocan con los de Drakode (Dany: se quedan los demás).
    { key: "Mod-q", run: toggleComment },
    { key: "Mod-Shift-l", run: deleteLine },
    { key: "Mod-Shift-ArrowUp", run: moveLineUp },
    { key: "Mod-Shift-ArrowDown", run: moveLineDown },
  ]));
}

/** Por pestaña: marcadores, colores, fin de línea visible y autocompletar palabras. */
export function nppExt(t: TextTab, hasLsp: boolean): Extension {
  const ext: Extension[] = [bookmarks, bookmarkGutter, styles, recorder];
  if (settings.showEol) ext.push(eolPlugin(t));
  // Sin servidor de lenguaje: Ctrl+Espacio propone palabras del documento.
  if (!hasLsp) ext.push(autocompletion({ override: [completeAnyWord], activateOnTyping: false }));
  return ext;
}
