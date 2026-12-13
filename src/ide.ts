// IDE (1.5): plegar bloques, ShellCheck, servidores de lenguaje (LSP) y
// formatear al guardar.
import { Compartment, EditorState, Extension, RangeSetBuilder, StateEffect, StateField } from "@codemirror/state";
import { EditorView, gutter, GutterMarker, hoverTooltip, ViewPlugin, ViewUpdate } from "@codemirror/view";
import { codeFolding, foldGutter, foldService, indentUnit } from "@codemirror/language";
import { Diagnostic, linter, lintGutter, forceLinting } from "@codemirror/lint";
import { autocompletion, Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { listen } from "@tauri-apps/api/event";
import { parseDocument } from "yaml";
import { api } from "./api";
import { app } from "./app";
import { formatJson, formatXml } from "./lint";
import { settings } from "./settings";
import { ask, toast } from "./ui";
import { dirname, errCode, errMsg, h, isWin } from "./util";
import type { TextTab } from "./tabs";

/** 2.0: LSP disponible directamente cuando está activado en Ajustes (sin flag oculto). */
const lspOn = () => !!settings.lsp;

export const ideC = new Compartment();

// ---------- plegar bloques ----------

/** Plegado por sangría para los lenguajes sin árbol de sintaxis (shell, config…). */
const indentFold = foldService.of((state: EditorState, from: number) => {
  const line = state.doc.lineAt(from);
  const ind = (s: string) => (s.trim() ? s.length - s.trimStart().length : -1);
  const base = ind(line.text);
  if (base < 0 || line.number >= state.doc.lines) return null;
  // Bloques { … } en una línea que termina en «{» o «then»/«do».
  let end = line.number;
  for (let n = line.number + 1; n <= state.doc.lines; n++) {
    const l = state.doc.line(n);
    const i = ind(l.text);
    if (i === -1) continue;
    if (i <= base) {
      // La línea de cierre («}», «fi», «done») se queda visible.
      break;
    }
    end = n;
  }
  if (end === line.number) return null;
  return { from: line.to, to: state.doc.line(end).to };
});

export function foldExt(): Extension {
  return [
    codeFolding({ placeholderText: "…" }),
    foldGutter({ openText: "⌄", closedText: "›" }),
    indentFold,
  ];
}

// ---------- herramientas que faltan ----------

const missing = new Set<string>();
const offered = new Set<string>();

const INSTALL_HINT: Record<string, string> = {
  shellcheck: "ShellCheck",
  shfmt: "shfmt (formatear scripts)",
  ruff: "ruff (formatear Python: pip install ruff)",
  shell: "bash-language-server (npm install -g bash-language-server)",
  python: "python-lsp-server (pip install python-lsp-server) o pyright (npm install -g pyright)",
  rust: "rust-analyzer",
};

/** Ofrece (una vez por sesión) descargar o instalar lo que falta. */
async function offerTool(tool: string) {
  if (offered.has(tool)) return;
  offered.add(tool);
  const dl: Record<string, string> = { shellcheck: "shellcheck", shfmt: "shfmt", rust: "rust-analyzer" };
  const name = INSTALL_HINT[tool] || tool;
  if (!dl[tool]) {
    toast(`Para esto hace falta ${name}. Instálalo y vuelve a abrir el archivo.`, "info", 7000);
    return;
  }
  const r = await ask("Falta una herramienta", `Para esto Drakode usa ${name}, que no está instalado. ¿Lo descargo de su página oficial de GitHub a la carpeta de herramientas de Drakode?`,
    [{ label: "Ahora no", value: "no" }, { label: "Descargar", value: "yes", primary: true }], "no");
  if (r !== "yes") return;
  try {
    toast(`Descargando ${name}…`);
    await api.ideToolInstall(dl[tool]);
    missing.delete(tool);
    toast(`${name} instalado`);
    app.ws.groups.forEach((g) => g.view && forceLinting(g.view));
  } catch (e) {
    toast(errMsg(e), "error", 8000);
  }
}

// ---------- ShellCheck ----------

const SC_LEVEL: Record<string, Diagnostic["severity"]> = { error: "error", warning: "warning", info: "info", style: "hint" };

async function shellcheckDiagnostics(view: EditorView): Promise<Diagnostic[]> {
  if (!settings.shellcheck || missing.has("shellcheck")) return [];
  const doc = view.state.doc;
  try {
    const list = await api.shellcheck(doc.toString(), "");
    return list.map((d) => {
      const pos = (line: number, col: number) => {
        const l = doc.line(Math.max(1, Math.min(line, doc.lines)));
        return Math.min(l.from + Math.max(0, col - 1), l.to);
      };
      const from = pos(d.line, d.column);
      const to = Math.max(from, pos(d.endLine, d.endColumn));
      return { from, to, severity: SC_LEVEL[d.level] || "warning", source: `ShellCheck SC${d.code}`, message: d.message } as Diagnostic;
    });
  } catch (e) {
    if (errCode(e) === "no_tool") {
      missing.add("shellcheck");
      offerTool("shellcheck");
    }
    return [];
  }
}

// ---------- servidores de lenguaje ----------

type Json = any;

interface DocInfo { uri: string; version: number; sent: string; diags: Diagnostic[]; wait: (() => void)[]; view: EditorView | null; langId: string }

class LspClient {
  id = 0;
  ready: Promise<void>;
  private seq = 0;
  private pending = new Map<number, (r: Json) => void>();
  docs = new Map<string, DocInfo>();
  dead = false;

  constructor(public lang: string, public root: string) {
    this.ready = this.start();
  }

  private async start() {
    this.id = await api.lspStart(this.lang, this.root);
    clients.set(this.id, this);
    await this.request("initialize", {
      processId: null,
      rootUri: this.root ? fileUri(this.root) : null,
      workspaceFolders: this.root ? [{ uri: fileUri(this.root), name: "drakode" }] : null,
      capabilities: {
        textDocument: {
          synchronization: { didSave: false, dynamicRegistration: false },
          publishDiagnostics: { relatedInformation: false },
          completion: { completionItem: { snippetSupport: false, documentationFormat: ["plaintext"] } },
        },
        workspace: { workspaceFolders: true, configuration: false },
      },
    });
    this.notify("initialized", {});
  }

  private send(msg: Json) {
    return api.lspSend(this.id, JSON.stringify({ jsonrpc: "2.0", ...msg })).catch(() => (this.dead = true));
  }
  request(method: string, params: Json): Promise<Json> {
    const id = ++this.seq;
    return new Promise((res) => {
      this.pending.set(id, res);
      this.send({ id, method, params });
      setTimeout(() => this.pending.has(id) && (this.pending.delete(id), res(null)), 8000);
    });
  }
  notify(method: string, params: Json) {
    this.send({ method, params });
  }

  onMessage(raw: string) {
    let m: Json;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (m.id !== undefined && m.method === undefined) {
      const r = this.pending.get(m.id);
      this.pending.delete(m.id);
      r?.(m.result ?? null);
      return;
    }
    if (m.id !== undefined && m.method) {
      // Peticiones del servidor (configuración, registrar capacidades…): respuesta vacía.
      this.send({ id: m.id, result: m.method === "workspace/configuration" ? (m.params?.items || []).map(() => null) : null });
      return;
    }
    if (m.method === "textDocument/publishDiagnostics") {
      const d = this.docs.get(m.params.uri);
      if (!d) return;
      d.diags = toDiagnostics(d, m.params.diagnostics || []);
      const w = d.wait.splice(0);
      w.forEach((f) => f());
      if (!w.length && d.view) forceLinting(d.view);
    }
  }

  async sync(info: DocInfo, text: string) {
    await this.ready;
    if (info.version === 0) {
      info.version = 1;
      info.sent = text;
      this.notify("textDocument/didOpen", { textDocument: { uri: info.uri, languageId: info.langId, version: 1, text } });
    } else if (info.sent !== text) {
      info.version++;
      info.sent = text;
      this.notify("textDocument/didChange", { textDocument: { uri: info.uri, version: info.version }, contentChanges: [{ text }] });
    } else return false;
    return true;
  }

  close(info: DocInfo) {
    if (info.version > 0) this.notify("textDocument/didClose", { textDocument: { uri: info.uri } });
    this.docs.delete(info.uri);
  }
}

const clients = new Map<number, LspClient>();
const byKey = new Map<string, LspClient>();
listen<{ id: number; kind: string; data: string }>("lsp", (e) => {
  const c = clients.get(e.payload.id);
  if (!c) return;
  if (e.payload.kind === "closed") {
    c.dead = true;
    clients.delete(c.id);
    for (const [k, v] of byKey) if (v === c) byKey.delete(k);
  } else c.onMessage(e.payload.data);
});

function fileUri(path: string): string {
  const p = path.replace(/\\/g, "/");
  return "file://" + (p.startsWith("/") ? "" : "/") + p.split("/").map((s, i) => (i === 0 && /^[A-Za-z]:$/.test(s) ? s : encodeURIComponent(s))).join("/");
}

function toDiagnostics(info: DocInfo, list: Json[]): Diagnostic[] {
  const view = info.view;
  if (!view) return [];
  const doc = view.state.doc;
  const pos = (p: Json) => {
    const l = doc.line(Math.max(1, Math.min(p.line + 1, doc.lines)));
    return Math.min(l.from + p.character, l.to);
  };
  const sev: Record<number, Diagnostic["severity"]> = { 1: "error", 2: "warning", 3: "info", 4: "hint" };
  return list.map((d) => {
    const from = pos(d.range.start);
    return { from, to: Math.max(from, pos(d.range.end)), severity: sev[d.severity] || "warning", source: d.source || "LSP", message: d.message } as Diagnostic;
  });
}

const LSP_LANG: Record<string, string> = { shell: "shell", python: "python", rust: "rust" };
const LSP_ID: Record<string, string> = { shell: "shellscript", python: "python", rust: "rust" };

let shadowDir = "";

async function docInfo(t: TextTab): Promise<{ client: LspClient; info: DocInfo } | null> {
  const lang = LSP_LANG[t.lang.id];
  if (!lang || !lspOn() || missing.has(lang)) return null;
  let path: string;
  let root: string;
  if (t.source.kind === "local") {
    path = t.source.path;
    const r = app.sidebar?.localRoot();
    root = r && path.toLowerCase().startsWith(r.toLowerCase()) ? r : dirname(path);
  } else if (t.source.kind === "remote") {
    if (!shadowDir) shadowDir = await api.lspShadowDir();
    root = `${shadowDir}${isWin ? "\\" : "/"}${t.source.connId}`;
    path = `${root}${t.source.path}`;
  } else return null;
  const key = `${lang}|${root.toLowerCase()}`;
  let c = byKey.get(key);
  if (!c || c.dead) {
    c = new LspClient(lang, root);
    byKey.set(key, c);
    try {
      await c.ready;
    } catch (e) {
      byKey.delete(key);
      if (errCode(e) === "no_tool") {
        missing.add(lang);
        offerTool(lang);
      }
      return null;
    }
  }
  const uri = fileUri(path);
  let info = c.docs.get(uri);
  if (!info) {
    info = { uri, version: 0, sent: "", diags: [], wait: [], view: null, langId: LSP_ID[lang] };
    c.docs.set(uri, info);
  }
  return { client: c, info };
}

/** Errores de LSP (+ ShellCheck en scripts) como un solo «linter». */
function lintSource(t: TextTab) {
  return async (view: EditorView): Promise<Diagnostic[]> => {
    const out: Diagnostic[] = [];
    const d = await docInfo(t).catch(() => null);
    if (d) {
      d.info.view = view;
      const text = view.state.doc.toString();
      const changed = await d.client.sync(d.info, text);
      if (changed) await new Promise<void>((res) => {
        d.info.wait.push(res);
        setTimeout(res, 2500);
      });
      out.push(...d.info.diags.filter((x) => x.to <= view.state.doc.length));
    }
    if (t.lang.id === "shell" && !out.some((x) => /shellcheck/i.test(x.source || ""))) out.push(...(await shellcheckDiagnostics(view)));
    return out;
  };
}

const KIND: Record<number, string> = { 2: "method", 3: "function", 4: "function", 5: "property", 6: "variable", 7: "class", 8: "interface", 9: "namespace", 10: "property", 13: "enum", 14: "keyword", 21: "constant", 22: "type" };

function completionSource(t: TextTab) {
  return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    const word = ctx.matchBefore(/[\w$.-]*/);
    if (!ctx.explicit && (!word || word.from === word.to)) return null;
    const d = await docInfo(t).catch(() => null);
    if (!d) return null;
    await d.client.sync(d.info, ctx.state.doc.toString());
    const line = ctx.state.doc.lineAt(ctx.pos);
    const r = await d.client.request("textDocument/completion", {
      textDocument: { uri: d.info.uri },
      position: { line: line.number - 1, character: ctx.pos - line.from },
    });
    const items: Json[] = Array.isArray(r) ? r : r?.items || [];
    if (!items.length) return null;
    const from = word ? word.from + (word.text.lastIndexOf(".") + 1) : ctx.pos;
    return {
      from,
      options: items.slice(0, 300).map((i): Completion => ({
        label: i.label,
        detail: i.detail,
        type: KIND[i.kind] || "text",
        apply: i.textEdit?.newText ?? i.insertText ?? i.label,
      })),
      validFor: /^[\w$-]*$/,
    };
  };
}

// ---------- LSP Hover (documentación al pasar el ratón) ----------

function hoverText(contents: Json): string {
  if (!contents) return "";
  if (typeof contents === "string") return contents;
  if (Array.isArray(contents)) return contents.map(hoverText).filter(Boolean).join("\n\n");
  if (typeof contents.value === "string") return contents.value;
  return "";
}

function lspHoverExt(t: TextTab): Extension {
  return hoverTooltip(async (view, pos) => {
    const d = await docInfo(t).catch(() => null);
    if (!d) return null;
    await d.client.sync(d.info, view.state.doc.toString());
    const line = view.state.doc.lineAt(pos);
    const res = await d.client.request("textDocument/hover", {
      textDocument: { uri: d.info.uri },
      position: { line: line.number - 1, character: pos - line.from },
    });
    const text = hoverText(res?.contents).trim();
    if (!text) return null;
    return {
      pos,
      above: true,
      create() {
        const dom = h("div.ide-hover", null, h("pre", null, text.slice(0, 1400)));
        return { dom };
      },
    };
  }, { hoverTime: 350 });
}

// ---------- Git Diff Gutter (estilo WebStorm / Zed) ----------

class GitMarker extends GutterMarker {
  constructor(private kind: "add" | "mod" | "del") {
    super();
  }
  toDOM() {
    return h(`span.git-mark.${this.kind}`, { title: this.kind === "add" ? "Línea añadida (Git)" : this.kind === "mod" ? "Línea modificada (Git)" : "Línea eliminada (Git)" });
  }
}

const setGitMarks = StateEffect.define<{ line: number; kind: "add" | "mod" | "del" }[]>();

const gitMarksField = StateField.define({
  create() {
    return new RangeSetBuilder<GutterMarker>().finish();
  },
  update(set, tr) {
    let cur = set.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setGitMarks)) {
        const b = new RangeSetBuilder<GutterMarker>();
        const sorted = e.value.slice().sort((a, c) => a.line - c.line);
        const seen = new Set<number>();
        for (const m of sorted) {
          if (m.line < 1 || m.line > tr.state.doc.lines || seen.has(m.line)) continue;
          seen.add(m.line);
          const pos = tr.state.doc.line(m.line).from;
          b.add(pos, pos, new GitMarker(m.kind));
        }
        cur = b.finish();
      }
    }
    return cur;
  },
});

function gitGutterExt(path: string): Extension {
  const load = (view: EditorView) => {
    api.gitFileMarks(path).then((marks) => {
      if (!view.dom.isConnected) return;
      view.dispatch({ effects: setGitMarks.of(marks) });
    }).catch(() => {});
  };
  return [
    gitMarksField,
    gutter({
      class: "cm-git-gutter",
      markers: (v) => v.state.field(gitMarksField),
    }),
    ViewPlugin.define((view) => {
      let timer = 0;
      load(view);
      return {
        update(u: ViewUpdate) {
          if (u.docChanged) {
            clearTimeout(timer);
            timer = window.setTimeout(() => load(view), 1200);
          }
        },
        destroy() {
          clearTimeout(timer);
        },
      };
    }),
  ];
}

/** Cierra el documento en el servidor al cerrar la pestaña. */
export async function ideClose(t: TextTab) {
  const lang = LSP_LANG[t.lang.id];
  if (!lang || !lspOn() || missing.has(lang)) return;
  const d = await docInfo(t).catch(() => null);
  if (d) d.client.close(d.info);
}

/** Extensiones del IDE para una pestaña (según su lenguaje). */
export function ideExt(t: TextTab): Extension {
  const ext: Extension[] = [];
  if (t.source.kind === "local") ext.push(gitGutterExt(t.source.path));
  const lsp = !!LSP_LANG[t.lang.id] && lspOn();
  const sc = t.lang.id === "shell" && settings.shellcheck;
  if (lsp || sc) ext.push(linter(lintSource(t), { delay: 700 }), lintGutter());
  if (lsp) {
    ext.push(autocompletion({ override: [completionSource(t)], activateOnTyping: true }));
    ext.push(lspHoverExt(t));
    // Mantiene la vista enlazada para pintar los errores que llegan sin pedirlos.
    ext.push(ViewPlugin.define((view) => {
      docInfo(t).then((d) => d && (d.info.view = view)).catch(() => {});
      return { update(_u: ViewUpdate) {} };
    }));
  }
  return ext;
}

// ---------- formatear al guardar ----------

/** Texto formateado según el lenguaje, o null si no hay formateador / falla. */
export async function formatForSave(t: TextTab, text: string): Promise<string | null> {
  const unit = t.state.facet(indentUnit) || "  ";
  const id = t.lang.id;
  try {
    if (id === "json" || id === "jsonc") return formatJson(text, unit === "\t" ? "\t" : unit, id === "jsonc");
    if (id === "xml") return formatXml(text, unit);
    if (id === "yaml") {
      const doc = parseDocument(text);
      if (doc.errors.length) return null;
      return doc.toString({ indent: unit === "\t" ? 2 : unit.length, lineWidth: 0 });
    }
    if (id === "shell" || id === "python") {
      if (missing.has(id === "shell" ? "shfmt" : "ruff")) return null;
      return await api.formatExternal(id, text, unit === "\t" ? 0 : unit.length);
    }
  } catch (e) {
    if (errCode(e) === "no_tool") {
      const tool = id === "shell" ? "shfmt" : "ruff";
      missing.add(tool);
      offerTool(tool);
    } else toast(`No se formateó al guardar: ${errMsg(e)}`, "error");
  }
  return null;
}
