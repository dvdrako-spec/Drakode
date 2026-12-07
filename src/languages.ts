// Lenguajes y resaltado de sintaxis.
import { Extension } from "@codemirror/state";
import { HighlightStyle, LanguageSupport, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { python } from "@codemirror/lang-python";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { javascript } from "@codemirror/lang-javascript";
import { php } from "@codemirror/lang-php";
import { html } from "@codemirror/lang-html";
import { json } from "@codemirror/lang-json";
import { xml } from "@codemirror/lang-xml";
import { yaml } from "@codemirror/lang-yaml";
import { powerShell } from "@codemirror/legacy-modes/mode/powershell";
import { properties } from "@codemirror/legacy-modes/mode/properties";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { nginx } from "@codemirror/legacy-modes/mode/nginx";
import { rust } from "@codemirror/legacy-modes/mode/rust";
import { EditorState } from "@codemirror/state";
import { basename, extname } from "./util";

// 1.5.3: en texto plano Ctrl+/ comenta con «#» (lo normal en archivos de configuración).
const plainComments = EditorState.languageData.of(() => [{ commentTokens: { line: "#" } }]);

export interface Lang {
  id: string;
  label: string;
  color: string;
  load: () => Extension;
}

// Modo propio para ssh config: palabra clave al inicio, "Host"/"Match" destacados.
const sshConfigMode = StreamLanguage.define<{ start: boolean }>({
  name: "sshconfig",
  // 1.5.3: Ctrl+/ comenta con «#».
  languageData: { commentTokens: { line: "#" } },
  startState: () => ({ start: true }),
  token(stream, state) {
    if (stream.sol()) state.start = true;
    if (stream.eatSpace()) return null;
    if (stream.peek() === "#") {
      stream.skipToEnd();
      return "comment";
    }
    if (state.start) {
      state.start = false;
      const w = stream.match(/^[A-Za-z][A-Za-z0-9]*/) as RegExpMatchArray | null;
      if (w) return /^(host|match)$/i.test(w[0]) ? "heading" : "keyword";
    }
    if (stream.match(/^"[^"]*"?/)) return "string";
    if (stream.match(/^[~\/\\][^\s]*/) || stream.match(/^[A-Za-z]:\\[^\s]*/)) return "string";
    if (stream.match(/^\d+(\.\d+)*(:\d+)?\b/)) return "number";
    if (stream.match(/^(yes|no|ask|auto|any)\b/i)) return "atom";
    stream.next();
    return null;
  },
});

const L: Lang[] = [
  { id: "python", label: "Python", color: "#3572a5", load: () => python() },
  { id: "markdown", label: "Markdown", color: "#0a5fcc", load: () => markdown({ base: markdownLanguage }) },
  { id: "text", label: "Texto", color: "#9a9aa0", load: () => plainComments },
  { id: "powershell", label: "PowerShell", color: "#2f6fc2", load: () => StreamLanguage.define(powerShell) },
  { id: "javascript", label: "JavaScript", color: "#d4a017", load: () => javascript() },
  // 1.7: PHP con colores (antes salía como texto).
  { id: "php", label: "PHP", color: "#777bb4", load: () => php() },
  { id: "typescript", label: "TypeScript", color: "#3178c6", load: () => javascript({ typescript: true }) },
  { id: "html", label: "HTML", color: "#e34c26", load: () => html() },
  { id: "json", label: "JSON", color: "#c2410c", load: () => json() },
  { id: "jsonc", label: "JSON con comentarios", color: "#c2410c", load: () => json() },
  { id: "ndjson", label: "JSON por líneas", color: "#c2410c", load: () => json() },
  { id: "xml", label: "XML", color: "#0e7c86", load: () => xml() },
  { id: "yaml", label: "YAML", color: "#8a4fd6", load: () => yaml() },
  { id: "sshconfig", label: "SSH config", color: "#2f6870", load: () => new LanguageSupport(sshConfigMode) },
  { id: "ini", label: "Config", color: "#6e6e73", load: () => StreamLanguage.define(properties) },
  { id: "shell", label: "Shell", color: "#3a8a3a", load: () => StreamLanguage.define(shell) },
  { id: "toml", label: "TOML", color: "#9c4221", load: () => StreamLanguage.define(toml) },
  { id: "rust", label: "Rust", color: "#b7410e", load: () => StreamLanguage.define(rust) },
  { id: "nginx", label: "Nginx", color: "#009639", load: () => StreamLanguage.define(nginx) },
  { id: "log", label: "Registro", color: "#6e6e73", load: () => [] },
];

export const LANGS = L;

const BY_EXT: Record<string, string> = {
  py: "python", pyw: "python",
  rs: "rust",
  md: "markdown", markdown: "markdown",
  txt: "text",
  ps1: "powershell", psm1: "powershell", psd1: "powershell",
  php: "php", phtml: "php", php3: "php", php4: "php", php5: "php", php7: "php", php8: "php", phps: "php", inc: "php",
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript",
  ts: "typescript", tsx: "typescript",
  html: "html", htm: "html",
  json: "json", jsonc: "jsonc", json5: "jsonc", ndjson: "ndjson", jsonl: "ndjson",
  xml: "xml", xsd: "xml", xsl: "xml", svg: "xml", config: "xml", csproj: "xml",
  yml: "yaml", yaml: "yaml",
  conf: "ini", cfg: "ini", ini: "ini", properties: "ini", env: "ini",
  sh: "shell", bash: "shell", zsh: "shell",
  toml: "toml",
  log: "log",
};

export function langFor(path: string): Lang {
  const name = basename(path).toLowerCase();
  if (name === "config" && /[\\/]\.ssh[\\/]/i.test(path)) return byId("sshconfig");
  if (name === "ssh_config" || name === "sshd_config") return byId("sshconfig");
  if (name === "nginx.conf" || /[\\/]nginx[\\/]/i.test(path)) return byId("nginx");
  if (name === ".bashrc" || name === ".profile") return byId("shell");
  if (name === ".gitignore" || name === "requirements.txt") return byId("text");
  const id = BY_EXT[extname(path)];
  return byId(id || "text");
}

export function byId(id: string): Lang {
  return L.find((l) => l.id === id) || L[2];
}

/** Colores de las maquetas (claro: estilo Xcode; oscuro: tonos suaves). */
export const highlight = syntaxHighlighting(
  HighlightStyle.define([
    { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword, t.definitionKeyword], color: "var(--syn-keyword)" },
    { tag: [t.string, t.special(t.string), t.regexp, t.character], color: "var(--syn-string)" },
    { tag: [t.number, t.bool, t.null, t.atom], color: "var(--syn-number)" },
    { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: "var(--syn-comment)", fontStyle: "italic" },
    { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], color: "var(--syn-func)" },
    { tag: [t.typeName, t.className, t.namespace, t.tagName, t.heading], color: "var(--syn-type)", fontWeight: "600" },
    { tag: [t.variableName, t.special(t.variableName), t.self], color: "inherit" },
    { tag: [t.propertyName, t.attributeName], color: "var(--syn-func)" },
    { tag: [t.definition(t.variableName)], color: "var(--syn-var)" },
    { tag: [t.heading1, t.heading2, t.heading3, t.heading4], color: "var(--syn-heading)", fontWeight: "700" },
    { tag: t.strong, fontWeight: "700" },
    { tag: t.emphasis, fontStyle: "italic" },
    { tag: t.link, color: "var(--accent)", textDecoration: "underline" },
    { tag: [t.url], color: "var(--accent)" },
    { tag: [t.processingInstruction, t.meta, t.annotation], color: "var(--syn-comment)" },
    { tag: t.invalid, color: "var(--danger)" },
  ]),
);
