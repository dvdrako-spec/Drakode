// Ruta de migas (1.5, maqueta aprobada drakode-ruta-migas.png):
//   CLIENTE › Conexión › /carpeta › archivo › ƒ función
// Clic en cualquier tramo abre una lista para saltar a otra carpeta, archivo
// o función.
import { displayName } from "./names";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { api, Entry } from "./api";
import { app } from "./app";
import { contextMenu, MenuItem, toast } from "./ui";
import { basename, dirname, errMsg, h, joinLocal, remoteParent } from "./util";
import type { TextTab } from "./tabs";

export interface Sym { name: string; kind: string; line: number }

const PATTERNS: Record<string, [RegExp, string][]> = {
  shell: [[/^\s*(?:function\s+)([\w:.-]+)\s*(?:\(\s*\))?\s*\{?/, "ƒ"], [/^\s*([\w:.-]+)\s*\(\s*\)\s*\{?/, "ƒ"]],
  python: [[/^\s*(?:async\s+)?def\s+(\w+)/, "ƒ"], [/^\s*class\s+(\w+)/, "C"]],
  powershell: [[/^\s*function\s+([\w-]+)/i, "ƒ"], [/^\s*class\s+(\w+)/i, "C"]],
  javascript: [[/^\s*(?:export\s+)?(?:async\s+)?function\s*\*?\s*(\w+)/, "ƒ"], [/^\s*(?:export\s+)?class\s+(\w+)/, "C"], [/^\s*(?:export\s+)?(?:const|let)\s+(\w+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>/, "ƒ"]],
  rust: [[/^\s*(?:pub(?:\([\w:]+\))?\s+)?(?:async\s+)?fn\s+(\w+)/, "ƒ"], [/^\s*(?:pub\s+)?(?:struct|enum|trait)\s+(\w+)/, "C"], [/^\s*impl(?:<[^>]*>)?\s+([\w:<>]+(?:\s+for\s+[\w:<>]+)?)/, "C"]],
  yaml: [[/^([\w.-]+):/, "§"]],
  ini: [[/^\s*\[([^\]]+)\]/, "§"]],
  toml: [[/^\s*\[([^\]]+)\]/, "§"]],
  nginx: [[/^\s*(server|location\s+[^{]+|upstream\s+\w+)\s*\{/, "§"]],
  sshconfig: [[/^\s*Host\s+(.+)$/i, "§"]],
  markdown: [[/^#{1,6}\s+(.+)$/, "#"]],
};
PATTERNS.typescript = PATTERNS.javascript;

let cache: { doc: unknown; lang: string; syms: Sym[] } | null = null;

export function symbols(state: EditorState, langId: string): Sym[] {
  const pats = PATTERNS[langId];
  if (!pats) return [];
  if (cache && cache.doc === state.doc && cache.lang === langId) return cache.syms;
  const out: Sym[] = [];
  const doc = state.doc;
  const max = Math.min(doc.lines, 20000);
  for (let n = 1; n <= max; n++) {
    const text = doc.line(n).text;
    if (text.length > 400) continue;
    for (const [re, kind] of pats) {
      const m = text.match(re);
      // En shell, «if (…)» o «while (…)» no son funciones.
      if (m && !(langId === "shell" && /^(if|while|for|until|case|elif|then)$/.test(m[1]))) {
        out.push({ name: m[1].trim(), kind, line: n });
        break;
      }
    }
  }
  cache = { doc: state.doc, lang: langId, syms: out };
  return out;
}

export function currentSymbol(state: EditorState, langId: string): Sym | null {
  const line = state.doc.lineAt(state.selection.main.head).number;
  let cur: Sym | null = null;
  for (const s of symbols(state, langId)) {
    if (s.line <= line) cur = s;
    else break;
  }
  return cur;
}

function menuAt(el: HTMLElement, items: MenuItem[]) {
  const r = el.getBoundingClientRect();
  contextMenu(r.left, r.bottom + 2, items.length ? items : [{ label: "(vacío)", disabled: true }]);
}

/** Lista de una carpeta (local o del servidor) para saltar. */
async function folderMenu(el: HTMLElement, t: TextTab, dir: string) {
  const remote = t.source.kind === "remote" ? t.source : null;
  let list: Entry[];
  try {
    list = remote ? await api.sftpList(remote.connId, dir) : await api.listDir(dir);
  } catch (e) {
    toast(errMsg(e), "error");
    return;
  }
  const parent = remote ? remoteParent(dir) : dirname(dir);
  const items: MenuItem[] = [{ label: dir, title: true }];
  if (parent && parent !== dir) items.push({ label: "↑ Carpeta superior", action: () => folderMenu(el, t, parent) });
  for (const e of list.filter((x) => !x.hidden).slice(0, 80)) {
    items.push({
      label: e.dir ? `▸ ${e.name}` : e.name,
      action: () => {
        if (e.dir) folderMenu(el, t, e.path);
        else if (remote) app.ws.openRemote(remote.connId, remote.connName, e.path);
        else app.ws.openLocal(e.path);
      },
    });
  }
  if (list.length > 80) items.push({ label: `… y ${list.length - 80} más`, disabled: true });
  menuAt(el, items);
}

function symbolMenu(el: HTMLElement, t: TextTab) {
  const view = app.ws.view;
  if (!view) return;
  const syms = symbols(view.state, t.lang.id);
  menuAt(el, syms.slice(0, 120).map((s) => ({
    label: `${s.kind} ${s.name}`,
    action: () => app.ws.goToLine(s.line),
  })));
}

/** Pinta la ruta de migas de una pestaña de texto. */
export function renderBreadcrumbs(t: TextTab): HTMLElement | null {
  if (t.source.kind === "untitled") return null;
  const el = h("div.breadcrumb", { role: "navigation", "aria-label": "Ruta del archivo" });
  const seg = (label: string, cls: string, onclick: (b: HTMLElement) => void, tip?: string) => {
    if (el.childElementCount) el.appendChild(h("span.bc-sep", null, "›"));
    const b = h(`button.bc-seg${cls}`, { onclick: () => onclick(b), "data-tip": tip }, label);
    el.appendChild(b);
    return b;
  };
  if (t.source.kind === "remote") {
    const s = t.source;
    const conn = app.remote.conns.find((c) => c.id === s.connId);
    const group = conn?.group?.trim();
    if (group) {
      seg(group, "", (b) => menuAt(b, app.remote.conns.filter((c) => c.group === group && c.protocol === "ssh").map((c) => ({
        label: displayName(c.name),
        action: () => import("./filestab").then((m) => m.openFiles(c.id)),
      }))), "Otras conexiones de este cliente");
    }
    seg(s.connName, "", (b) => menuAt(b, [
      { label: "Abrir los archivos de esta conexión", action: () => import("./filestab").then((m) => m.openFiles(s.connId)) },
      { label: "Abrir una terminal", action: () => import("./terminal").then((m) => m.openTerminal(s.connId)) },
    ]));
    const dir = remoteParent(s.path);
    seg(dir, "", (b) => folderMenu(b, t, dir), "Otras carpetas y archivos");
    seg(basename(s.path), ".bc-file", (b) => folderMenu(b, t, dir), "Archivos de la misma carpeta");
  } else {
    const p = t.source.path;
    const root = app.sidebar?.localRoot();
    if (root && p.length > root.length && p.toLowerCase().startsWith(root.toLowerCase())) {
      seg(basename(root), "", (b) => folderMenu(b, t, root));
      const parts = p.slice(root.length).replace(/^[\\/]+/, "").split(/[\\/]/);
      let acc = root;
      parts.forEach((part, i) => {
        acc = joinLocal(acc, part);
        const here = acc;
        if (i === parts.length - 1) seg(part, ".bc-file", (b) => folderMenu(b, t, dirname(here)), "Archivos de la misma carpeta");
        else seg(part, "", (b) => folderMenu(b, t, here));
      });
    } else {
      const dir = dirname(p);
      seg(dir, "", (b) => folderMenu(b, t, dir), "Otras carpetas y archivos");
      seg(basename(p), ".bc-file", (b) => folderMenu(b, t, dir), "Archivos de la misma carpeta");
    }
  }
  const sym = h("button.bc-seg.bc-sym", { onclick: () => symbolMenu(sym, t), "data-tip": "Ir a otra función o sección" });
  const symSep = h("span.bc-sep", null, "›");
  el.append(symSep, sym);
  const update = (state: EditorState) => {
    const s = currentSymbol(state, t.lang.id);
    const any = !!PATTERNS[t.lang.id];
    symSep.hidden = sym.hidden = !any;
    sym.textContent = s ? `${s.kind} ${s.name}${s.kind === "ƒ" ? "()" : ""}` : any ? "…" : "";
  };
  (el as any)._update = update;
  update(t.state);
  return el;
}

/** Actualiza la función actual al mover el cursor. */
export function updateBreadcrumbs(host: HTMLElement, view: EditorView) {
  const el = host.querySelector(".breadcrumb") as any;
  el?._update?.(view.state);
}

