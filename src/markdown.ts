// Markdown sin interfaz: del texto al HTML limpio y a qué línea sale cada trozo.
// Lo que se pinta en pantalla (colores, imágenes, enlaces) está en mdview.ts.
import { marked } from "marked";
import DOMPurify from "dompurify";

marked.setOptions({ gfm: true, breaks: false });

// Notas al pie: «texto[^1]» y «[^1]: la nota». El identificador solo lleva letras y números.
marked.use({
  extensions: [
    {
      name: "footdef",
      level: "block",
      start: (src: string) => src.match(/^\[\^[\w-]+\]:/m)?.index,
      tokenizer(src: string) {
        const m = /^\[\^([\w-]+)\]:[ \t]*([^\n]*(?:\n(?!\[\^|[ \t]*(?:\n|$))[^\n]+)*)(?:\n+|$)/.exec(src);
        if (m) return { type: "footdef", raw: m[0], id: m[1], tokens: this.lexer.inline(m[2], []) };
      },
      renderer(t) {
        return `<p data-foot="${t.id}"><sup>${t.id}</sup> ${this.parser.parseInline(t.tokens || [])}</p>\n`;
      },
    },
    {
      name: "footref",
      level: "inline",
      start: (src: string) => src.match(/\[\^[\w-]+\](?!:)/)?.index,
      tokenizer(src: string) {
        const m = /^\[\^([\w-]+)\](?!:)/.exec(src);
        if (m) return { type: "footref", raw: m[0], id: m[1] };
      },
      renderer: (t) => `<sup><a href="#fn-${t.id}">${t.id}</a></sup>`,
    },
  ],
});

/** Datos del principio del archivo entre «---»: no son Markdown, se enseñan aparte. */
export function splitFrontMatter(src: string): { meta: string; body: string; lines: number } {
  const m = /^\uFEFF?---[ \t]*\n([\s\S]*?)\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(src);
  // Solo si parece «clave: valor»; si no, es una raya normal.
  if (!m || !/^[\w-]+[ \t]*:/.test(m[1])) return { meta: "", body: src, lines: 0 };
  return { meta: m[1], body: src.slice(m[0].length), lines: m[0].split("\n").length - 1 };
}

// Sin estilos ni formularios del documento: podrían cambiar el aspecto de Drakode.
const CLEAN = { ADD_ATTR: ["data-task", "data-line", "data-foot", "data-lang", "data-meta"], FORBID_TAGS: ["style", "form", "button", "textarea", "select", "dialog"], FORBID_ATTR: ["style", "class"] };

/** HTML limpio. Con `lines`, delante de cada bloque va una marca vacía con su línea (desde 0). */
export function renderMarkdown(src: string, lines = false): string {
  const { meta, body, lines: skip } = splitFrontMatter(src.replace(/\r\n?/g, "\n"));
  let raw = "";
  if (meta) raw += `<pre data-lang="yaml" data-meta${lines ? ` data-line="0"` : ""}><code>${escapeHtml(meta)}</code></pre>`;
  const tokens = marked.lexer(body);
  if (lines) {
    let n = skip;
    for (const t of tokens) {
      if (t.type !== "space" && t.type !== "def") raw += `<i data-line="${n}"></i>`;
      raw += marked.parser([t]);
      n += t.raw.split("\n").length - 1;
    }
  } else raw += marked.parser(tokens);
  raw = raw
    // Las casillas de tareas se pueden marcar desde la vista previa.
    .replace(/<input (checked="" )?disabled="" type="checkbox">/g, (_m, c) => `<input type="checkbox" ${c ? "checked" : ""} data-task>`)
    .replace(/<pre><code class="language-([^"\s]+)[^"]*">/g, (_m, l) => `<pre data-lang="${l}"><code>`);
  return DOMPurify.sanitize(raw, CLEAN);
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Ancla de un título, como en GitHub: «Vuelta atrás» → «vuelta-atrás». */
export function slug(text: string): string {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "").replace(/\s/g, "-");
}

/**
 * Ruta de un enlace o imagen del documento, a partir de su carpeta. Solo valen
 * las relativas: con «\\servidor\…» Windows mandaría tus credenciales a otro equipo.
 */
export function relativePath(dir: string, href: string, sep: "/" | "\\"): string | null {
  let p = href.replace(/[?#].*$/, "");
  try {
    p = decodeURIComponent(p);
  } catch { /* «100%.md» no es una dirección codificada: se deja como está */ }
  if (!p || /^[\\/]/.test(p) || /^[a-z][a-z\d+.-]*:/i.test(p)) return null;
  const root = /^(?:[A-Za-z]:|\\\\[^\\/]+[\\/][^\\/]+)?/.exec(dir)![0];
  const parts = dir.slice(root.length).split(/[\\/]/).filter(Boolean);
  for (const s of p.split(sep === "\\" ? /[\\/]/ : "/")) {
    if (s === "..") parts.pop();
    else if (s && s !== ".") parts.push(s);
  }
  return root + sep + parts.join(sep);
}

/** Posición (línea, 0-based) de la n-ésima casilla de tarea en el texto. */
export function taskLine(src: string, n: number): number {
  const lines = src.split("\n");
  let k = 0;
  let fence = "";
  for (let i = 0; i < lines.length; i++) {
    const f = /^[\s>]*(`{3,}|~{3,})/.exec(lines[i])?.[1];
    if (f && !fence) fence = f;
    else if (f && f[0] === fence[0] && f.length >= fence.length) fence = "";
    if (f || fence) continue;
    if (/^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)+\[[ xX]\]\s+\S/.test(lines[i])) {
      if (k === n) return i;
      k++;
    }
  }
  return -1;
}

export function wordCount(src: string): number {
  const m = src.match(/[\p{L}\p{N}]+/gu);
  return m ? m.length : 0;
}
