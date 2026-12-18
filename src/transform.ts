// Convertir texto con un clic: ordenar, quitar duplicados, mayúsculas y CSV a tabla.
import { app } from "./app";
import { contextMenu, toast } from "./ui";
import { TextTab } from "./workspace";
import { settings } from "./settings";

type Fn = (lines: string[], text: string) => string;
/** 1.5.3: estas conversiones cambian solo lo seleccionado (no la línea entera). */
const EXACT = new Set(["MAYÚSCULAS", "minúsculas", "Primera Letra En Mayúscula", "Codificar en Base64", "Decodificar Base64", "Codificar para URL", "Decodificar URL"]);

const coll = new Intl.Collator("es", { numeric: true, sensitivity: "base" });

const ops: { label: string; fn: Fn }[] = [
  { label: "Ordenar líneas (A → Z)", fn: (l) => [...l].sort(coll.compare).join("\n") },
  { label: "Ordenar líneas (Z → A)", fn: (l) => [...l].sort((a, b) => coll.compare(b, a)).join("\n") },
  { label: "Quitar líneas duplicadas", fn: (l) => [...new Set(l)].join("\n") },
  { label: "Quitar líneas vacías", fn: (l) => l.filter((x) => x.trim()).join("\n") },
  { label: "Quitar espacios al final", fn: (l) => l.map((x) => x.replace(/[ \t]+$/, "")).join("\n") },
  { label: "Unir líneas", fn: (l) => l.map((x, i) => (i ? x.trim() : x.replace(/\s+$/, ""))).filter((x, i) => i === 0 || x).join(" ") },
  { label: "MAYÚSCULAS", fn: (_l, t) => t.toLocaleUpperCase("es") },
  { label: "minúsculas", fn: (_l, t) => t.toLocaleLowerCase("es") },
  { label: "Primera Letra En Mayúscula", fn: (_l, t) => titleCase(t) },
  { label: "CSV a tabla (Markdown)", fn: (_l, t) => csvToTable(t) },
  // 2.1: como Notepad++ (Editar › Operaciones en blanco y Herramientas).
  { label: "Tabulaciones a espacios", fn: (l) => l.map((x) => tabsToSpaces(x, settings.tabSize)).join("\n") },
  { label: "Espacios iniciales a tabulaciones", fn: (l) => l.map((x) => x.replace(/^ +/, (m) => "\t".repeat(Math.floor(m.length / settings.tabSize)) + " ".repeat(m.length % settings.tabSize))).join("\n") },
  { label: "Codificar en Base64", fn: (_l, t) => b64encode(t) },
  { label: "Decodificar Base64", fn: (_l, t) => b64decode(t) },
  { label: "Codificar para URL", fn: (_l, t) => encodeURIComponent(t) },
  { label: "Decodificar URL", fn: (_l, t) => { try { return decodeURIComponent(t.replace(/\+/g, " ")); } catch { return t; } } },
];

/** Tabulaciones a espacios respetando las columnas (como Notepad++). */
export function tabsToSpaces(line: string, size: number): string {
  let out = "";
  for (const ch of line) {
    if (ch === "\t") out += " ".repeat(size - (out.length % size));
    else out += ch;
  }
  return out;
}

export function b64encode(t: string): string {
  const bytes = new TextEncoder().encode(t);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function b64decode(t: string): string {
  try {
    const bin = atob(t.replace(/\s+/g, ""));
    return new TextDecoder("utf-8", { fatal: false }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    toast("No es Base64 válido");
    return t;
  }
}

/** Primera letra en mayúscula respetando siglas (SSH, IP, MX-ONE se quedan igual).
 *  Si todo el texto está en mayúsculas, se convierte entero. */
export function titleCase(t: string): string {
  const allCaps = !/\p{Ll}/u.test(t);
  return t.replace(/\p{L}[\p{L}\p{N}]*/gu, (w, off: number) => {
    const isAcronym = !allCaps && w.length >= 2 && w === w.toLocaleUpperCase("es") && /\p{Lu}/u.test(w);
    if (isAcronym) return w;
    // Solo al principio de palabra (no tras un apóstrofo o una letra).
    const prev = off > 0 ? t[off - 1] : "";
    const lower = w.toLocaleLowerCase("es");
    if (prev && /[\p{L}\p{N}'’]/u.test(prev)) return lower;
    return lower.charAt(0).toLocaleUpperCase("es") + lower.slice(1);
  });
}

export function detectDelimiter(text: string): string {
  const sample = text.split("\n").slice(0, 20);
  let best = ",", score = -1;
  for (const d of [";", ",", "\t", "|"]) {
    const counts = sample.map((l) => splitCsv(l, d).length).filter((n) => n > 1);
    if (!counts.length) continue;
    const same = counts.filter((n) => n === counts[0]).length;
    const s = same * 10 + counts[0];
    if (s > score) { score = s; best = d; }
  }
  return best;
}

export function splitCsv(line: string, d: string): string[] {
  const out: string[] = [];
  let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"' && cur === "") q = true;
    else if (c === d) { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim());
}

export function csvToTable(text: string): string {
  const rows = text.split(/\r?\n/).filter((l) => l.trim());
  if (!rows.length) return text;
  const d = detectDelimiter(text);
  const cells = rows.map((r) => splitCsv(r, d).map((c) => c.replace(/\|/g, "\\|")));
  const n = Math.max(...cells.map((r) => r.length));
  cells.forEach((r) => { while (r.length < n) r.push(""); });
  const w = Array.from({ length: n }, (_, i) => Math.max(3, ...cells.map((r) => r[i].length)));
  const fmt = (r: string[]) => "| " + r.map((c, i) => c.padEnd(w[i])).join(" | ") + " |";
  return [fmt(cells[0]), "| " + w.map((x) => "-".repeat(x)).join(" | ") + " |", ...cells.slice(1).map(fmt)].join("\n");
}

/** Aplica la conversión a la selección (líneas completas) o a todo el documento. */
function apply(fn: Fn, exact = false) {
  const t = app.ws.active;
  const v = app.ws.view;
  if (!(t instanceof TextTab) || !v) return;
  if (t.readonly) return toast("Este archivo es de solo lectura");
  const st = v.state;
  const sel = st.selection.main;
  let from = 0, to = st.doc.length;
  if (!sel.empty && exact) {
    from = sel.from;
    to = sel.to;
  } else if (!sel.empty) {
    from = st.doc.lineAt(sel.from).from;
    const end = st.doc.lineAt(sel.to);
    to = sel.to === end.from && sel.to > sel.from ? end.from - 1 : end.to;
  }
  const text = st.sliceDoc(from, to);
  const out = fn(text.split("\n"), text);
  if (out === text) return toast("No hay nada que cambiar");
  v.dispatch({ changes: { from, to, insert: out }, selection: { anchor: from, head: from + out.length }, userEvent: "input.transform" });
  v.focus();
}

export function transformMenu(x: number, y: number) {
  const v = app.ws.view;
  const hasSel = !!v && !v.state.selection.main.empty;
  contextMenu(x, y, [
    { title: true, label: hasSel ? "Convertir la selección" : "Convertir todo el documento" },
    ...ops.map((o) => ({ label: o.label, action: () => apply(o.fn, EXACT.has(o.label)) })),
  ]);
}
