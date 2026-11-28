// JSON, YAML y XML: errores en vivo con arreglo en un clic, formatear y
// vista de estructura (maqueta 16).
import { Diagnostic, linter, lintGutter, forEachDiagnostic } from "@codemirror/lint";
import { EditorState, Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ensureSyntaxTree, indentUnit } from "@codemirror/language";
import { isMap, isScalar, isSeq, parseDocument, Node as YNode, Pair } from "yaml";
import { app } from "./app";
import { contextMenu, MenuItem, toast } from "./ui";
import { clear, h } from "./util";
import type { TextTab } from "./workspace";

export const STRUCTURED = new Set(["json", "jsonc", "ndjson", "yaml", "xml"]);

// ---------- JSON ----------

type JErr = { pos: number; kind: "comma" | "trailing" | "quote" | "string" | "eof" | "control" | "unexpected" | "colon" | "key" | "zero" | "comment"; prev?: number };

/** Analizador JSON propio: da la misma posición y el mismo mensaje en cualquier WebView.
 *  Con `comments` acepta // y /* *\/ y la coma final (JSON con comentarios, .jsonc). */
export function checkJson(text: string, opts: { comments?: boolean } = {}): JErr | null {
  let i = 0;
  const n = text.length;
  const ws = () => {
    for (;;) {
      while (i < n && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++;
      if (text[i] === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
        if (!opts.comments) fail("comment");
        if (text[i + 1] === "/") { while (i < n && text[i] !== "\n") i++; }
        else { const e = text.indexOf("*/", i + 2); i = e < 0 ? n : e + 2; }
        continue;
      }
      return;
    }
  };
  const lastNonWs = (from: number) => {
    let k = from - 1;
    for (;;) {
      while (k >= 0 && /\s/.test(text[k])) k--;
      // Salta un comentario de línea o de bloque hacia atrás (solo en .jsonc).
      if (opts.comments && k > 0 && text[k] === "/" && text[k - 1] === "*") { const b = text.lastIndexOf("/*", k - 2); if (b >= 0) { k = b - 1; continue; } }
      if (opts.comments && k >= 0) { const ls = text.lastIndexOf("\n", k) + 1; const c = lineCommentStart(text, ls, k); if (c >= 0) { k = c - 1; continue; } }
      return k;
    }
  };
  class E { constructor(public e: JErr) {} }
  const fail = (kind: JErr["kind"], pos = i, prev?: number): never => { throw new E({ kind, pos, prev }); };
  const str = () => {
    if (text[i] === "'") fail("quote");
    i++;
    while (i < n) {
      const c = text[i];
      if (c === '"') { i++; return; }
      if (c === "\\") { i += 2; continue; }
      if (c === "\n") fail("string", i - 1);
      if (c < " ") fail("control");
      i++;
    }
    fail("string", n - 1);
  };
  const value = (): void => {
    ws();
    if (i >= n) fail("eof", n);
    const c = text[i];
    if (c === "{") {
      i++; ws();
      if (text[i] === "}") { i++; return; }
      for (;;) {
        ws();
        if (i >= n) fail("eof", n);
        if (text[i] === "}") { if (opts.comments && text[lastNonWs(i)] === ",") { i++; return; } fail("trailing", lastNonWs(i), lastNonWs(i)); }
        if (text[i] === "'") fail("quote");
        if (text[i] !== '"') fail("key");
        str(); ws();
        if (text[i] !== ":") fail("colon");
        i++;
        value(); ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "}") { i++; return; }
        if (i >= n) fail("eof", n);
        fail("comma", i, lastNonWs(i));
      }
    }
    if (c === "[") {
      i++; ws();
      if (text[i] === "]") { i++; return; }
      for (;;) {
        ws();
        if (text[i] === "]") { if (opts.comments && text[lastNonWs(i)] === ",") { i++; return; } fail("trailing", lastNonWs(i), lastNonWs(i)); }
        value(); ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "]") { i++; return; }
        if (i >= n) fail("eof", n);
        fail("comma", i, lastNonWs(i));
      }
    }
    if (c === '"' || c === "'") return str();
    if (/^-?0\d/.test(text.slice(i, i + 3))) fail("zero");
    const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?|^(true|false|null)\b/.exec(text.slice(i, i + 400));
    if (m) { i += m[0].length; return; }
    fail("unexpected");
  };
  try {
    value(); ws();
    if (i < n) fail("unexpected");
    return null;
  } catch (e) {
    if (e instanceof E) return e.e;
    throw e;
  }
}

/** Inicio de un comentario // en la línea [ls, k] que no esté dentro de una cadena, o -1. */
function lineCommentStart(text: string, ls: number, k: number): number {
  let q = false;
  for (let j = ls; j < k; j++) {
    const c = text[j];
    if (q) { if (c === "\\") j++; else if (c === '"') q = false; }
    else if (c === '"') q = true;
    else if (c === "/" && text[j + 1] === "/") return j;
  }
  return -1;
}

/** Un arreglo de un clic solo se ofrece si de verdad deja el JSON mejor:
 *  o queda correcto, o el siguiente error aparece más adelante. */
function fixHelps(text: string, err: JErr, fixed: string, comments: boolean): boolean {
  const after = checkJson(fixed, { comments });
  return !after || after.pos > err.pos + 1;
}

function jsonDiagnostics(view: EditorView, mode: "json" | "jsonc" | "ndjson" = "json"): Diagnostic[] {
  const text = view.state.doc.toString();
  if (!text.trim()) return [];
  if (mode === "ndjson") {
    // Un JSON por línea (.ndjson / .jsonl): se revisa cada línea por separado.
    const out: Diagnostic[] = [];
    const doc = view.state.doc;
    for (let ln = 1; ln <= doc.lines && out.length < 50; ln++) {
      const l = doc.line(ln);
      if (!l.text.trim()) continue;
      const e = checkJson(l.text);
      if (e) {
        const from = l.from + Math.max(0, Math.min(e.pos, l.text.length - 1));
        out.push({ from, to: Math.min(from + 1, l.to), severity: "error", message: `Línea ${ln}: ${jsonMessage(e, l.text)}` });
      }
    }
    return out;
  }
  const comments = mode === "jsonc";
  const err = checkJson(text, { comments });
  if (!err) return [];
  const doc = view.state.doc;
  const pos = Math.max(0, Math.min(err.pos, text.length - 1));
  const d: Diagnostic = { from: pos, to: Math.min(pos + 1, text.length), severity: "error", message: "Error de sintaxis en el JSON." };
  const ln = (p: number) => doc.lineAt(Math.max(0, Math.min(p, text.length))).number;
  switch (err.kind) {
    case "comma": {
      const prev = err.prev!;
      const fixed = text.slice(0, prev + 1) + "," + text.slice(prev + 1);
      // Solo es «falta una coma» si lo que sigue empieza un valor nuevo y la coma lo arregla.
      if (/["{[\-\dtfn]/.test(text[err.pos] || "") && fixHelps(text, err, fixed, comments)) {
        d.from = prev; d.to = prev + 1;
        d.message = `Falta una coma al final de la línea ${ln(prev)}.`;
        d.actions = [{ name: "Añadirla", apply: (v) => v.dispatch({ changes: { from: prev + 1, insert: "," } }) }];
      } else {
        d.message = `Carácter inesperado «${text[pos] ?? ""}» en la línea ${ln(pos)}.`;
      }
      break;
    }
    case "trailing": {
      const prev = err.prev!;
      if (text[prev] === "," && fixHelps(text, err, text.slice(0, prev) + text.slice(prev + 1), comments)) {
        d.from = prev; d.to = prev + 1;
        d.message = `Sobra la coma de la línea ${ln(prev)} (antes de cerrar).`;
        d.actions = [{ name: "Quitarla", apply: (v) => v.dispatch({ changes: { from: prev, to: prev + 1 } }) }];
      } else d.message = "Falta un valor antes de cerrar.";
      break;
    }
    case "zero":
      d.message = "Un número no puede empezar por 0 (p. ej. 01). Quita el cero o ponlo entre comillas si es un texto.";
      break;
    case "comment":
      d.message = "El JSON no admite comentarios. Si el archivo los necesita, guárdalo como .jsonc (o cambia el lenguaje a «JSON con comentarios»).";
      break;
    case "quote":
      d.message = "En JSON los textos van entre comillas dobles (\"), no simples.";
      break;
    case "string":
      d.message = `Hay un texto sin cerrar en la línea ${ln(pos)} (falta una comilla).`;
      break;
    case "eof":
      d.from = Math.max(0, text.length - 1); d.to = text.length;
      d.message = "El JSON termina antes de tiempo: falta cerrar } o ].";
      break;
    case "control":
      d.message = "Carácter no permitido dentro de un texto (p. ej. un tabulador sin escapar).";
      break;
    case "colon":
      d.message = "Faltan los dos puntos (:) después del nombre.";
      break;
    case "key":
      d.message = "Aquí va un nombre entre comillas dobles.";
      break;
    default:
      d.message = `Carácter inesperado «${text[pos] ?? ""}».`;
  }
  return [d];
}

/** Formatea JSON conservando el texto exacto de números y cadenas. */
export function formatJson(text: string, unit: string, comments = false): string {
  if (comments) {
    if (checkJson(text, { comments: true })) throw new Error("El JSON tiene errores; corrígelos antes de formatear.");
  } else JSON.parse(text); // valida primero
  const re = /"(?:[^"\\]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\/|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}[\],:]/g;
  const toks = text.match(re) || [];
  let out = "";
  let depth = 0;
  let needBreak = false;
  const nl = () => "\n" + unit.repeat(depth);
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.startsWith("//") || t.startsWith("/*")) {
      // Comentario: en su propia línea (o detrás del valor, si iba en la misma).
      if (needBreak) out += nl();
      out += (/\n[ \t]*$/.test(out) || !out ? "" : " ") + t;
      needBreak = t.startsWith("//");
      continue;
    }
    if (needBreak) {
      needBreak = false;
      if (t !== "}" && t !== "]") out += nl();
    }
    // Coma final antes de cerrar (permitida en .jsonc): se quita al formatear.
    if (t === "," && (toks[i + 1] === "}" || toks[i + 1] === "]")) continue;
    if (t === "{" || t === "[") {
      const close = t === "{" ? "}" : "]";
      if (toks[i + 1] === close) {
        out += t + close;
        i++;
        continue;
      }
      depth++;
      out += t + nl();
    } else if (t === "}" || t === "]") {
      depth--;
      out += nl() + t;
    } else if (t === ",") out += "," + nl();
    else if (t === ":") out += ": ";
    else out += t;
  }
  return out + "\n";
}

// ---------- YAML ----------

const YAML_MSG: Record<string, string> = {
  TAB_AS_INDENT: "Hay un tabulador; YAML solo admite espacios.",
  BAD_INDENT: "Sangría incorrecta.",
  DUPLICATE_KEY: "Clave repetida en el mismo nivel.",
  MISSING_CHAR: "Falta un carácter (p. ej. «:» o comillas de cierre).",
  MULTILINE_IMPLICIT_KEY: "Una clave no puede ocupar varias líneas; ¿falta «:»?",
  BLOCK_AS_IMPLICIT_KEY: "Estructura no válida como clave; revisa la sangría.",
  UNEXPECTED_TOKEN: "Carácter inesperado.",
  BAD_SCALAR_START: "Valor que empieza con un carácter reservado; ponlo entre comillas.",
};

function yamlDiagnostics(view: EditorView): Diagnostic[] {
  const text = view.state.doc.toString();
  const doc = parseDocument(text, { prettyErrors: false, uniqueKeys: true });
  const out: Diagnostic[] = [];
  const tab = view.state.facet(EditorState.tabSize);
  for (const [list, severity] of [[doc.errors, "error"], [doc.warnings, "warning"]] as const) {
    for (const e of list) {
      const from = Math.min(e.pos[0], text.length);
      const to = Math.min(Math.max(e.pos[1], from + 1), text.length);
      const d: Diagnostic = { from, to, severity, message: YAML_MSG[e.code] || e.message.split("\n")[0] };
      if (e.code === "TAB_AS_INDENT" || /tab/i.test(e.message)) {
        const line = view.state.doc.lineAt(from);
        d.message = YAML_MSG.TAB_AS_INDENT;
        d.actions = [{ name: "Cambiar por espacios", apply: (v) => {
          const changes = [];
          for (let n = 1; n <= v.state.doc.lines; n++) {
            const l = v.state.doc.line(n);
            const m = /^[ \t]*/.exec(l.text)![0];
            if (m.includes("\t")) changes.push({ from: l.from, to: l.from + m.length, insert: m.replace(/\t/g, " ".repeat(tab)) });
          }
          v.dispatch({ changes });
        } }];
        void line;
      }
      out.push(d);
    }
  }
  return out;
}

// ---------- XML ----------

function xmlDiagnostics(view: EditorView): Diagnostic[] {
  const text = view.state.doc.toString();
  if (!text.trim()) return [];
  const dom = new DOMParser().parseFromString(text, "application/xml");
  const err = dom.getElementsByTagName("parsererror")[0];
  if (!err) return [];
  const raw = (err.textContent || "").replace(/\s+/g, " ").trim();
  const m = /line (\d+) at column (\d+):\s*(.*)/i.exec(raw) || /(\d+):(\d+):\s*(.*)/.exec(raw);
  let from = 0;
  let msg = raw;
  if (m) {
    const l = view.state.doc.line(Math.min(+m[1], view.state.doc.lines));
    from = Math.min(l.from + Math.max(0, +m[2] - 1), l.to);
    msg = m[3].replace(/Below is a rendering.*$/i, "").trim();
  }
  const es = msg
    .replace(/Opening and ending tag mismatch: (\S+) line \d+ and (\S+)/i, "La etiqueta <$1> se cierra con </$2>.")
    .replace(/Premature end of data in tag (\S+).*/i, "Falta cerrar la etiqueta <$1>.")
    .replace(/Extra content at the end of the document/i, "Hay contenido después del elemento raíz.")
    .replace(/attributes construct error/i, "Atributo mal escrito (¿faltan comillas?).");
  const l = view.state.doc.lineAt(from);
  return [{ from, to: Math.max(from + 1, Math.min(l.to, from + 1)), severity: "error", message: es }];
}

export function formatXml(text: string, unit: string): string {
  const dom = new DOMParser().parseFromString(text, "application/xml");
  if (dom.getElementsByTagName("parsererror").length) throw new Error("El XML tiene errores; corrígelos antes de formatear.");
  const toks = text.match(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<![^>]*>|<\/?[^>]+>|[^<]+/g) || [];
  let out = "";
  let depth = 0;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (/^\s+$/.test(t)) continue;
    const pad = unit.repeat(depth);
    if (t.startsWith("</")) {
      depth = Math.max(0, depth - 1);
      out += unit.repeat(depth) + t + "\n";
    } else if (t.startsWith("<") && !t.startsWith("<!") && !t.startsWith("<?") && !t.endsWith("/>")) {
      // <a>texto</a> en una línea
      const next = toks[i + 1];
      const after = toks[i + 2];
      if (next && !next.startsWith("<") && after && after.startsWith("</")) {
        out += pad + t + next.trim() + after + "\n";
        i += 2;
      } else {
        out += pad + t + "\n";
        depth++;
      }
    } else out += pad + t.trim() + "\n";
  }
  return out;
}

// ---------- extensiones ----------

/** Mensaje corto de un error JSON (para .ndjson, línea a línea). */
function jsonMessage(e: JErr, text: string): string {
  switch (e.kind) {
    case "comma": return "falta una coma o sobra un carácter.";
    case "trailing": return "sobra una coma antes de cerrar.";
    case "quote": return "los textos van entre comillas dobles.";
    case "string": return "texto sin cerrar.";
    case "eof": return "falta cerrar } o ].";
    case "zero": return "un número no puede empezar por 0.";
    case "comment": return "no se admiten comentarios.";
    case "colon": return "faltan los dos puntos.";
    case "key": return "aquí va un nombre entre comillas dobles.";
    default: return `carácter inesperado «${text[e.pos] ?? ""}».`;
  }
}

export function lintFor(langId: string): Extension {
  const src = langId === "json" ? (v: EditorView) => jsonDiagnostics(v, "json")
    : langId === "jsonc" ? (v: EditorView) => jsonDiagnostics(v, "jsonc")
    : langId === "ndjson" ? (v: EditorView) => jsonDiagnostics(v, "ndjson")
    : langId === "yaml" ? yamlDiagnostics : langId === "xml" ? xmlDiagnostics : null;
  if (!src) return [];
  return [linter(src, { delay: 400 }), lintGutter()];
}

export function countProblems(state: EditorState): { errors: number; warnings: number } {
  let errors = 0;
  let warnings = 0;
  forEachDiagnostic(state, (d) => (d.severity === "error" ? errors++ : warnings++));
  return { errors, warnings };
}

/** Mayús+Alt+F */
export function formatDocument(t: TextTab) {
  const v = app.ws.view;
  if (!v || t.readonly) return;
  const text = v.state.doc.toString();
  const unit = v.state.facet(indentUnit) || "  ";
  let out: string;
  try {
    if (t.lang.id === "json" || t.lang.id === "jsonc") out = formatJson(text, unit === "\t" ? "\t" : unit, t.lang.id === "jsonc");
    else if (t.lang.id === "ndjson") {
      // Cada línea, compacta y válida.
      out = text.split("\n").map((l) => (l.trim() ? JSON.stringify(JSON.parse(l)) : l)).join("\n");
    }
    else if (t.lang.id === "xml" || t.lang.id === "html") out = formatXml(text, unit);
    else if (t.lang.id === "yaml") {
      const doc = parseDocument(text);
      if (doc.errors.length) throw new Error("El YAML tiene errores; corrígelos antes de formatear.");
      out = doc.toString({ indent: unit === "\t" ? 2 : unit.length, lineWidth: 0 });
    } else {
      toast("Formatear funciona con JSON, YAML y XML");
      return;
    }
  } catch (e) {
    const m = String((e as Error).message || e);
    toast(/JSON/.test(m) ? "El JSON tiene errores; corrígelos antes de formatear." : m, "error");
    return;
  }
  if (out !== text) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: out } });
  toast("Documento formateado (Ctrl+Z para deshacer)");
}

// ---------- estructura ----------

interface SNode { label: string; type: string; from: number; children: SNode[]; error?: boolean }

function yamlTree(text: string): SNode[] {
  const doc = parseDocument(text, { keepSourceTokens: false });
  const typeOf = (n: unknown): string => {
    if (isMap(n)) return `objeto · ${n.items.length}`;
    if (isSeq(n)) return `lista · ${n.items.length}`;
    if (isScalar(n)) {
      const v = n.value;
      return typeof v === "number" ? "número" : typeof v === "boolean" ? "sí/no" : v === null ? "vacío" : "texto";
    }
    return "";
  };
  const walk = (n: unknown): SNode[] => {
    if (isMap(n)) {
      return n.items.map((p: Pair) => {
        const k = isScalar(p.key) ? String(p.key.value) : String(p.key);
        const start = (p.key as YNode)?.range?.[0] ?? 0;
        return { label: k, type: typeOf(p.value), from: start, children: walk(p.value) };
      });
    }
    if (isSeq(n)) {
      return n.items.map((it, i) => ({ label: `[${i}]`, type: typeOf(it), from: (it as YNode)?.range?.[0] ?? 0, children: walk(it) }));
    }
    return [];
  };
  return [{ label: "raíz", type: typeOf(doc.contents), from: 0, children: walk(doc.contents) }];
}

function xmlTree(state: EditorState): SNode[] {
  const tree = ensureSyntaxTree(state, state.doc.length, 300);
  if (!tree) return [];
  const out: SNode[] = [];
  const stack: SNode[] = [];
  tree.iterate({
    enter: (n) => {
      if (n.name === "Element") {
        const node: SNode = { label: "", type: "", from: n.from, children: [] };
        (stack.length ? stack[stack.length - 1].children : out).push(node);
        stack.push(node);
      } else if (n.name === "TagName" && stack.length && !stack[stack.length - 1].label) {
        stack[stack.length - 1].label = state.sliceDoc(n.from, n.to);
      }
    },
    leave: (n) => {
      if (n.name === "Element") {
        const node = stack.pop()!;
        node.type = node.children.length ? `elemento · ${node.children.length}` : "elemento";
      }
    },
  });
  return out;
}

export function structureOf(t: TextTab): SNode[] {
  const text = t.state.doc.toString();
  if (t.lang.id === "xml") return xmlTree(t.state);
  return yamlTree(text);
}

/** Panel lateral «Estructura» dentro de la pestaña. */
export function renderStructure(t: TextTab, host: HTMLElement) {
  clear(host);
  host.appendChild(h("div.side-section", null, "Estructura"));
  let nodes: SNode[] = [];
  try {
    nodes = structureOf(t);
  } catch {
    host.appendChild(h("div.side-note", null, "No se puede leer la estructura hasta corregir los errores."));
    return;
  }
  const errLines = new Set<number>();
  forEachDiagnostic(t.state, (d) => errLines.add(t.state.doc.lineAt(d.from).number));
  const add = (n: SNode, depth: number) => {
    const line = t.state.doc.lineAt(Math.min(n.from, t.state.doc.length)).number;
    const bad = errLines.has(line);
    host.appendChild(h(`button.tr${bad ? ".bad" : ""}`, {
      style: { paddingLeft: `${8 + depth * 14}px` },
      onclick: () => app.ws.goToLine(line),
    }, h("span.trl", null, n.label), h("span.ty", null, bad ? "error" : n.type)));
    if (depth < 8) n.children.slice(0, 500).forEach((c) => add(c, depth + 1));
  };
  nodes.forEach((n) => add(n, 0));
  if (!nodes.length) host.appendChild(h("div.side-note", null, "Vacío"));
}

/** Menú con los problemas del archivo: clic para ir a la línea, o aplicar el arreglo. */
export function problemsMenu(view: EditorView, x: number, y: number) {
  const items: MenuItem[] = [{ title: true, label: "Problemas" }];
  forEachDiagnostic(view.state, (d, from) => {
    const line = view.state.doc.lineAt(from).number;
    items.push({ label: /l[ií]nea \d/i.test(d.message) ? d.message : `Línea ${line}: ${d.message}`, action: () => app.ws.goToLine(line, from - view.state.doc.line(line).from + 1) });
    for (const a of d.actions || []) {
      items.push({ label: `      Arreglar: ${a.name}`, action: () => { a.apply(view, from, from); view.focus(); } });
    }
  });
  contextMenu(x, Math.max(8, y - 12 - items.length * 30), items);
}
