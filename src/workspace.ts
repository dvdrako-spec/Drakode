// Pestañas, grupos (editor dividido), edición y guardado.
import { Annotation, ChangeSet, Compartment, EditorState, Extension, Text } from "@codemirror/state";
import {
  EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection,
  dropCursor, rectangularSelection, crosshairCursor, highlightSpecialChars, ViewUpdate,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab, undo, redo } from "@codemirror/commands";
import { indentOnInput, bracketMatching, indentUnit, foldKeymap } from "@codemirror/language";
import { highlightSelectionMatches, search } from "@codemirror/search";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api, Encoding, Eol, ENCODING_LABEL, TextDoc } from "./api";
import { app } from "./app";
import { FindPanel, findHighlight, setFindVisible } from "./find";
import { countProblems, lintFor, problemsMenu, renderStructure, STRUCTURED } from "./lint";
import { I } from "./icons";
import { byId, highlight, Lang, langFor, LANGS } from "./languages";
import { renderMarkdown, taskLine, wordCount } from "./markdown";
import { addRecent, settings } from "./settings";
import { ask, contextMenu, iconButton, MenuItem, toast } from "./ui";
import { basename, clear, debounce, dirname, errCode, errMsg, fmtNum, h, isWin, svg } from "./util";

export type Source =
  | { kind: "local"; path: string }
  | { kind: "remote"; connId: string; connName: string; path: string }
  | { kind: "untitled"; n: number };

export interface StatusItem {
  text: string;
  tip?: string;
  strong?: boolean;
  badge?: boolean;
  onClick?: (e: MouseEvent) => void;
}

let nextId = 1;

const DRAFTS = "borrador-emergencia";
interface EmergencyDraft {
  title: string;
  where: string;
  text: string;
}

/** Marca los cambios que vienen de la otra mitad (mismo archivo en los dos lados). */
const fromTwin = Annotation.define<boolean>();

const PS1 = /\.(ps1|psm1|psd1)$/i;

export const TAB_COLORS: [string, string][] = [
  ["", "Sin color"], ["#d93025", "Rojo"], ["#e8710a", "Naranja"], ["#1e8e3e", "Verde"], ["#0a5fcc", "Azul"], ["#8e44ad", "Morado"],
];

/** Lo necesario para volver a abrir una pestaña (sesión y «cerrados recientemente»). */
export interface TabRef {
  kind: "local" | "remote" | "log-local" | "log-remote";
  path: string;
  connId?: string;
  connName?: string;
  title: string;
  color?: string;
  at?: number;
}

export abstract class Tab {
  id = nextId++;
  group: Group | null = null;
  pinned = false;
  tagColor = "";
  /** Para guardar la sesión y reabrir; null si no se puede reabrir. */
  ref(): TabRef | null {
    return null;
  }
  abstract kind: "text" | "custom";
  abstract title(): string;
  subtitle(): string {
    return "";
  }
  color(): string {
    return "#9a9aa0";
  }
  /** Marca pequeña junto al título (p. ej. «REC» si la terminal se graba). */
  badge(): { text: string; tip: string } | null {
    return null;
  }
  isDirty(): boolean {
    return false;
  }
  status(): StatusItem[] {
    return [];
  }
  /** Clave para no abrir dos veces lo mismo. */
  key(): string {
    return `tab:${this.id}`;
  }
}

export class TextTab extends Tab {
  kind = "text" as const;
  state!: EditorState;
  saved!: Text;
  encoding: Encoding = "utf-8";
  eol: Eol = isWin ? "CRLF" : "LF";
  lang: Lang = byId("text");
  mdMode: "editor" | "split" | "preview" = "editor";
  readonly = false;
  mtime = 0;
  externalChange = false;
  historyOpen = false;
  structureOpen = false;
  /** La misma pestaña abierta en el otro lado de la pantalla dividida. */
  twin: TextTab | null = null;
  isTwin = false;
  /** Borrador recuperado tras un cierre inesperado: de dónde venía. */
  recoveredFrom = "";
  constructor(public source: Source) {
    super();
  }
  title() {
    if (this.source.kind === "untitled") return `Sin título ${this.source.n}`;
    return basename(this.source.path);
  }
  subtitle() {
    if (this.recoveredFrom) return `recuperado · ${basename(this.recoveredFrom)}`;
    return this.source.kind === "remote" ? this.source.connName : "";
  }
  color() {
    return this.lang.color;
  }
  isDirty() {
    return !this.state.doc.eq(this.saved);
  }
  key() {
    const s = this.source;
    const twin = this.isTwin ? "#2" : "";
    if (s.kind === "local") return `local:${isWin ? s.path.toLowerCase() : s.path}${twin}`;
    if (s.kind === "remote") return `remote:${s.connId}:${s.path}${twin}`;
    return `untitled:${s.n}${twin}`;
  }
  /** Clave del historial local. */
  historyKey(): string {
    const s = this.source;
    if (s.kind === "remote") return `${s.connId}:${s.path}`;
    if (s.kind === "local") return `local:${isWin ? s.path.toLowerCase() : s.path}`;
    return "";
  }
  displayPath(): string {
    const s = this.source;
    if (s.kind === "remote") return `${s.connName}:${s.path}`;
    if (s.kind === "local") return s.path;
    return this.title();
  }
  ref(): TabRef | null {
    const s = this.source;
    if (this.isTwin) return null;
    if (s.kind === "local") return { kind: "local", path: s.path, title: this.title() };
    if (s.kind === "remote") return { kind: "remote", path: s.path, connId: s.connId, connName: s.connName, title: this.title() };
    return null;
  }
}

/** Pestañas especiales: registros, comparar, ajustes. */
export abstract class CustomTab extends Tab {
  kind = "custom" as const;
  abstract el: HTMLElement;
  abstract type: "log" | "compare" | "settings" | "terminal" | "files" | "follow";
  onShow() {}
  onHide() {}
  /** Devuelve false para cancelar el cierre. */
  async beforeClose(): Promise<boolean> {
    return true;
  }
  dispose() {}
}

// ---------- extensiones del editor ----------

const langC = new Compartment();
const wrapC = new Compartment();
const roC = new Compartment();
const tabC = new Compartment();

function baseExtensions(onUpdate: (u: ViewUpdate) => void): Extension[] {
  return [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    bracketMatching(),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    search({ top: true }),
    findHighlight,
    highlight,
    keymap.of([indentWithTab, ...defaultKeymap.filter((k) => k.key !== "Mod-d" && k.key !== "Mod-Shift-l" && k.key !== "Mod-Alt-\\"), ...historyKeymap, ...foldKeymap]),
    EditorView.updateListener.of(onUpdate),
    EditorView.contentAttributes.of({ spellcheck: "false", autocorrect: "off", autocapitalize: "off" }),
  ];
}

function langExt(l: Lang): Extension {
  return [l.load(), lintFor(l.id)];
}

function tabExt(): Extension {
  const unit = settings.insertSpaces ? " ".repeat(settings.tabSize) : "\t";
  return [EditorState.tabSize.of(settings.tabSize), indentUnit.of(unit)];
}

// ---------- grupo (columna de pestañas) ----------

export class Group {
  tabs: Tab[] = [];
  active: Tab | null = null;
  el: HTMLElement;
  tabbar: HTMLElement;
  content: HTMLElement;
  view: EditorView | null = null;
  find: FindPanel | null = null;
  private previewEl: HTMLElement | null = null;
  structureEl: HTMLElement | null = null;

  constructor(public ws: Workspace) {
    this.tabbar = h("div.tabbar", { role: "tablist" });
    this.content = h("div.content");
    this.el = h("div.group", null, this.tabbar, this.content);
    this.el.addEventListener("mousedown", () => ws.focusGroup(this), true);
    this.tabbar.addEventListener("dblclick", (e) => {
      if (e.target === this.tabbar) ws.newFile(this);
    });
    this.tabbar.addEventListener("wheel", (e) => {
      if (e.deltaY) this.tabbar.scrollLeft += e.deltaY;
    }, { passive: true });
  }

  ensureView(): EditorView {
    if (!this.view) {
      this.view = new EditorView({ state: EditorState.create({ doc: "" }) });
    }
    return this.view;
  }

  renderTabs() {
    clear(this.tabbar);
    // Las fijadas van siempre primero.
    this.tabs.sort((a, b) => Number(b.pinned) - Number(a.pinned));
    for (const t of this.tabs) {
      const dirty = t.isDirty();
      const badge = t.badge();
      const close = t.pinned
        ? iconButton(I.pin, "Fijada: clic para desfijar", null, (e) => {
          e.stopPropagation();
          this.ws.setPinned(t, false);
        }, "tclose.pinned")
        : iconButton(I.x, "Cerrar pestaña", "Ctrl+W", (e) => {
          e.stopPropagation();
          this.ws.closeTab(t);
        }, "tclose");
      const el = h(`button.tab${t === this.active ? ".active" : ""}${dirty ? ".is-dirty" : ""}${t.pinned ? ".pinned" : ""}`, {
        style: t.tagColor ? { boxShadow: `inset 0 -3px 0 ${t.tagColor}` } : undefined,
        role: "tab",
        "aria-selected": String(t === this.active),
        title: t instanceof TextTab ? t.displayPath() : badge ? `${t.title()} · ${badge.tip}` : t.title(),
        draggable: "true",
        onclick: () => this.ws.activate(t),
        onauxclick: (e: MouseEvent) => {
          if (e.button === 1 && !t.pinned) this.ws.closeTab(t);
        },
        oncontextmenu: (e: MouseEvent) => {
          e.preventDefault();
          this.ws.tabMenu(t, e.clientX, e.clientY);
        },
        ondragstart: (e: DragEvent) => {
          e.dataTransfer?.setData("text/drakode-tab", String(t.id));
        },
        ondragover: (e: DragEvent) => {
          if (e.dataTransfer?.types.includes("text/drakode-tab")) {
            e.preventDefault();
            el.classList.add("drag-over");
          }
        },
        ondragleave: () => el.classList.remove("drag-over"),
        ondrop: (e: DragEvent) => {
          el.classList.remove("drag-over");
          const id = Number(e.dataTransfer?.getData("text/drakode-tab"));
          if (id) this.ws.moveTabBefore(id, t);
        },
      },
        h("span.ftype", { style: { background: t.color() } }),
        t.title(),
        t.subtitle() ? h("span.tsub", null, t.subtitle()) : null,
        badge ? h("span.trec", { title: badge.tip, "aria-label": badge.tip }, badge.text) : null,
        dirty ? h("span.dirty", { "aria-label": "Sin guardar" }) : null,
        close,
      );
      this.tabbar.appendChild(el);
    }
    this.tabbar.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  /** Monta el contenido de la pestaña activa. */
  renderContent() {
    clear(this.content);
    this.previewEl = null;
    this.structureEl = null;
    const t = this.active;
    if (!t) {
      this.content.appendChild(h("div.empty", null, this.ws.groups.length > 1 ? "Arrastra aquí una pestaña o ábrela desde el explorador." : ""));
      return;
    }
    if (t instanceof CustomTab) {
      this.content.appendChild(t.el);
      t.onShow();
      return;
    }
    const tt = t as TextTab;
    const view = this.ensureView();
    if (view.state !== tt.state) view.setState(tt.state);

    if (tt.source.kind === "remote") {
      this.content.appendChild(h("div.banner.info", null,
        svg(I.servers),
        h("span.grow", null, "Estás editando el archivo del servidor. Al guardar se sube y antes se guarda una copia en el historial local."),
        h("button.btn.primary.small", { onclick: () => this.ws.save(tt) }, "Guardar y subir"),
      ));
    }
    if (tt.externalChange) {
      this.content.appendChild(h("div.banner", null,
        h("span.grow", null, "El archivo cambió fuera de Drakode y tienes cambios sin guardar."),
        h("button.btn.small", { onclick: () => this.ws.reload(tt, true) }, "Cargar la versión del disco"),
        h("button.btn.small", { onclick: () => { tt.externalChange = false; this.renderContent(); } }, "Mantener la mía"),
      ));
    }
    const crumbs = this.ws.breadcrumb(tt);
    if (crumbs) this.content.appendChild(crumbs);

    const host = h("div.editor-host");
    const showEditor = !(tt.lang.id === "markdown" && tt.mdMode === "preview");
    const showPreview = tt.lang.id === "markdown" && tt.mdMode !== "editor";
    if (showEditor && showPreview) {
      const split = h("div.split-md");
      split.appendChild(view.dom);
      this.previewEl = h("div.md-preview");
      split.appendChild(this.previewEl);
      host.appendChild(split);
    } else if (showPreview) {
      this.previewEl = h("div.md-preview.alone");
      host.appendChild(h("div", { style: { flexGrow: "1", overflow: "auto", display: "flex" } }, this.previewEl));
    } else if (tt.structureOpen && STRUCTURED.has(tt.lang.id)) {
      this.structureEl = h("aside.structure", { "aria-label": "Estructura" });
      host.appendChild(h("div.with-structure", null, view.dom, this.structureEl));
      renderStructure(tt, this.structureEl);
    } else {
      host.appendChild(view.dom);
    }
    this.content.appendChild(host);
    if (this.previewEl) {
      this.previewEl.addEventListener("click", (e) => this.onPreviewClick(e, tt));
      this.updatePreview();
    }
    if (this.find) this.content.appendChild(this.find.el);
    if (tt.historyOpen) this.ws.historyPanel?.(tt, this.content);
    view.requestMeasure();
  }

  updateStructure = debounce(() => {
    const t = this.active;
    if (this.structureEl && t instanceof TextTab) renderStructure(t, this.structureEl);
  }, 500);

  updatePreview = debounce(() => {
    const t = this.active;
    if (this.previewEl && t instanceof TextTab) {
      const scroll = this.previewEl.scrollTop;
      this.previewEl.innerHTML = renderMarkdown(t.state.doc.toString());
      this.previewEl.scrollTop = scroll;
    }
  }, 150);

  private onPreviewClick(e: MouseEvent, tt: TextTab) {
    const target = e.target as HTMLElement;
    if (target instanceof HTMLInputElement && target.dataset.task !== undefined && this.previewEl) {
      const boxes = Array.from(this.previewEl.querySelectorAll("input[data-task]"));
      const n = boxes.indexOf(target);
      const line = taskLine(tt.state.doc.toString(), n);
      const view = this.view;
      if (line >= 0 && view && !tt.readonly) {
        const l = view.state.doc.line(line + 1);
        const m = /\[([ xX])\]/.exec(l.text);
        if (m) {
          const pos = l.from + m.index + 1;
          view.dispatch({ changes: { from: pos, to: pos + 1, insert: m[1] === " " ? "x" : " " } });
        }
      }
      return;
    }
    const a = target.closest("a");
    if (a) {
      e.preventDefault();
      const href = a.getAttribute("href") || "";
      if (/^https?:/i.test(href)) {
        import("@tauri-apps/plugin-opener").then(({ openUrl }) => openUrl(href)).catch(() => toast(href));
      } else if (href && tt.source.kind === "local" && !href.startsWith("#")) {
        const p = dirname(tt.source.path) + (isWin ? "\\" : "/") + decodeURIComponent(href).replace(/\//g, isWin ? "\\" : "/");
        this.ws.openLocal(p);
      }
    }
  }
}

// ---------- espacio de trabajo ----------

export class Workspace {
  groups: Group[] = [];
  focused!: Group;
  el: HTMLElement;
  welcome: HTMLElement | null = null;
  statusbar: HTMLElement;
  private untitled = 0;
  historyPanel: ((t: TextTab, parent: HTMLElement) => void) | null = null;
  onChange: () => void = () => {};
  closed: TabRef[] = [];

  constructor() {
    this.el = h("div.groups");
    this.statusbar = h("div.statusbar");
    this.addGroup();
  }

  /** Hasta 4 columnas («Abrir todas» de una carpeta de conexiones). */
  static MAX_GROUPS = 4;

  private addGroup(): Group {
    const g = new Group(this);
    this.groups.push(g);
    this.layoutGroups();
    if (!this.focused) this.focused = g;
    return g;
  }

  /** Coloca los grupos con un separador arrastrable entre cada dos; siempre a partes iguales al empezar. */
  private layoutGroups() {
    clear(this.el);
    this.groups.forEach((g, i) => {
      if (i > 0) {
        const sp = h("div.splitter", { role: "separator", "aria-orientation": "vertical", "aria-label": "Arrastra para cambiar el tamaño", title: "Arrastra para cambiar el tamaño · doble clic: partes iguales" });
        sp.addEventListener("mousedown", (e) => this.dragSplit(e, i - 1, sp));
        sp.addEventListener("dblclick", () => this.resetSplit());
        this.el.appendChild(sp);
      }
      this.el.appendChild(g.el);
    });
    this.resetSplit();
  }

  private resetSplit() {
    this.groups.forEach((g) => (g.el.style.flex = "1 1 0px"));
    this.groups.forEach((g) => g.view?.requestMeasure());
    setTimeout(() => this.groups.forEach((g) => (g.active as any)?.onResize?.()), 30);
  }

  /** Arrastra el separador entre el grupo i y el i+1. Los tamaños se guardan como proporción. */
  private dragSplit(e: MouseEvent, i: number, sp: HTMLElement) {
    e.preventDefault();
    const widths = this.groups.map((g) => g.el.getBoundingClientRect().width);
    this.groups.forEach((g, k) => (g.el.style.flex = `${widths[k]} 1 0px`));
    const a = widths[i];
    const b = widths[i + 1];
    const x0 = e.clientX;
    const min = 160;
    sp.classList.add("dragging");
    document.body.classList.add("col-resize");
    const move = (ev: MouseEvent) => {
      const na = Math.max(min, Math.min(a + b - min, a + ev.clientX - x0));
      this.groups[i].el.style.flex = `${na} 1 0px`;
      this.groups[i + 1].el.style.flex = `${a + b - na} 1 0px`;
      this.groups.forEach((g) => g.view?.requestMeasure());
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      sp.classList.remove("dragging");
      document.body.classList.remove("col-resize");
      this.groups.forEach((g) => (g.active as any)?.onResize?.());
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }

  /** Deja n columnas (máx. 4) y las devuelve, para abrir varias terminales a la vez. */
  prepareColumns(n: number): Group[] {
    n = Math.max(1, Math.min(n, Workspace.MAX_GROUPS));
    while (this.groups.length < n) this.addGroup();
    this.groups.forEach((g) => { g.renderTabs(); g.renderContent(); });
    document.dispatchEvent(new Event("drakode-view-change"));
    return this.groups.slice(0, n);
  }

  // ----- fijar, color, sesión, cerrados -----

  setPinned(t: Tab, pinned: boolean) {
    t.pinned = pinned;
    t.group?.renderTabs();
    this.saveSession();
    this.changed();
  }

  setTagColor(t: Tab, color: string) {
    t.tagColor = color;
    t.group?.renderTabs();
    this.saveSession();
  }

  /** Solo se recuerdan las pestañas fijadas (local); el resto no se acumula. */
  saveSession = debounce(() => {
    const pinned = this.allTabs().filter((t) => t.pinned).map((t) => {
      const r = t.ref();
      return r ? { ...r, color: t.tagColor } : null;
    }).filter(Boolean);
    api.saveStore("session", { pinned }).catch(() => {});
  }, 400);

  async restoreSession() {
    const s = await api.loadStore<{ pinned: TabRef[] }>("session").catch(() => null);
    const closed = await api.loadStore<TabRef[]>("closed").catch(() => null);
    if (Array.isArray(closed)) this.closed = closed;
    if (!s || !Array.isArray(s.pinned)) return;
    for (const r of s.pinned) {
      if (r.kind === "remote" || r.kind === "log-remote") continue; // pediría la contraseña al arrancar
      const st = await api.stat(r.path).catch(() => null);
      if (!st?.exists) continue;
      const t = await this.reopen(r, true);
      if (t) {
        t.pinned = true;
        t.tagColor = r.color || "";
      }
    }
    this.groups.forEach((g) => g.renderTabs());
    this.changed();
  }

  async reopen(r: TabRef, quiet = false): Promise<Tab | null> {
    try {
      if (r.kind === "local") return await this.openLocal(r.path, { asText: true });
      if (r.kind === "log-local") return (await import("./logview")).openLogLocal(r.path);
      if (!r.connId) return null;
      if (!(await app.remote.ensureConnected(r.connId))) return null;
      if (r.kind === "remote") return await this.openRemote(r.connId, r.connName || "", r.path, { asText: true });
      return (await import("./logview")).openLogRemote(r.connId, r.connName || "", r.path);
    } catch (e) {
      if (!quiet) toast(errMsg(e), "error");
      return null;
    }
  }

  private rememberClosed(t: Tab) {
    const r = t.ref();
    if (!r) return;
    this.closed = [{ ...r, color: t.tagColor, at: Date.now() }, ...this.closed.filter((x) => !(x.path === r.path && x.kind === r.kind && x.connId === r.connId))].slice(0, 25);
    api.saveStore("closed", this.closed).catch(() => {});
  }

  /** Ctrl+Mayús+T: vuelve a abrir la última pestaña cerrada. */
  async reopenLast() {
    const open = new Set(this.allTabs().map((t) => JSON.stringify([t.ref()?.kind, t.ref()?.path])));
    const r = this.closed.find((x) => !open.has(JSON.stringify([x.kind, x.path])));
    if (!r) return toast("No hay pestañas cerradas recientemente");
    this.closed = this.closed.filter((x) => x !== r);
    api.saveStore("closed", this.closed).catch(() => {});
    await this.reopen(r);
  }

  closedMenu(x: number, y: number) {
    const items: MenuItem[] = [{ title: true, label: "Cerrados recientemente" }];
    if (!this.closed.length) items.push({ label: "(ninguno)", action: () => {} });
    for (const r of this.closed.slice(0, 15)) {
      items.push({ label: `${r.title}${r.connName ? " · " + r.connName : ""}`, action: () => this.reopen(r) });
    }
    if (this.closed.length) {
      items.push({ separator: true, label: "" });
      items.push({ label: "Vaciar la lista", action: () => { this.closed = []; api.saveStore("closed", []).catch(() => {}); } });
    }
    contextMenu(x, y, items);
  }

  allTabs(): Tab[] {
    return this.groups.flatMap((g) => g.tabs);
  }

  get active(): Tab | null {
    return this.focused.active;
  }

  isEmpty() {
    return this.allTabs().length === 0;
  }

  focusGroup(g: Group) {
    if (this.focused === g) return;
    this.focused = g;
    this.groups.forEach((x) => x.el.classList.toggle("focused", x === g));
    this.changed();
  }

  /** Avisa a la ventana de que algo cambió (título, barra de estado, iconos). */
  changed() {
    this.renderStatus();
    this.onChange();
    this.saveDrafts();
  }

  // ----- borrador de emergencia -----
  // Cada pocos segundos se copian las pestañas sin guardar a la carpeta de
  // ajustes. Al cerrar Drakode con normalidad se vacía; si Drakode se cierra de
  // golpe (fallo, corte de luz), al reabrir se ofrece recuperarlas.

  private draftCount = 0;
  saveDrafts = debounce(() => this.writeDrafts(), 2500);

  private writeDrafts() {
    const drafts: EmergencyDraft[] = [];
    let total = 0;
    for (const t of this.allTabs()) {
      if (!(t instanceof TextTab) || t.isTwin || !t.isDirty()) continue;
      const text = t.state.doc.toString();
      total += text.length;
      if (total > 20_000_000) break; // como mucho ~20 MB de texto
      const s = t.source;
      const where = s.kind === "untitled" ? (t.recoveredFrom || t.title()) : s.kind === "remote" ? `${s.connName}:${s.path}` : s.path;
      drafts.push({ title: t.title(), where, text });
    }
    if (drafts.length === 0 && this.draftCount === 0) return;
    this.draftCount = drafts.length;
    api.saveStore(DRAFTS, { at: Date.now(), drafts }).catch(() => {});
  }

  /** Al cerrar Drakode con normalidad ya no hace falta el borrador. */
  async clearDrafts() {
    this.draftCount = 0;
    await api.saveStore(DRAFTS, { at: Date.now(), drafts: [] }).catch(() => {});
  }

  /** Al arrancar: si quedó un borrador, Drakode se cerró sin avisar. */
  async offerRecovery() {
    const s = await api.loadStore<{ at: number; drafts: EmergencyDraft[] }>(DRAFTS).catch(() => null);
    if (!s || !Array.isArray(s.drafts) || s.drafts.length === 0) return;
    const names = s.drafts.map((d) => d.where).join(", ");
    const r = await ask<string>(
      s.drafts.length === 1 ? "Drakode se cerró con 1 archivo sin guardar" : `Drakode se cerró con ${s.drafts.length} archivos sin guardar`,
      `${names}. Se abren como pestañas nuevas sin título para que decidas qué guardar.`,
      [
        { label: "Descartar", value: "discard" },
        { label: "Recuperar", value: "recover", primary: true },
      ],
      "keep",
    );
    if (r === "keep") return; // se vuelve a preguntar la próxima vez
    if (r === "recover") {
      for (const d of s.drafts) {
        const t = new TextTab({ kind: "untitled", n: ++this.untitled });
        t.recoveredFrom = d.where;
        t.lang = langFor(d.where);
        t.state = this.makeState(d.text, t);
        t.saved = this.makeState("", t).doc;
        this.addTab(t, this.focused);
      }
      toast(s.drafts.length === 1 ? "Borrador recuperado" : `${s.drafts.length} borradores recuperados`);
    }
    this.draftCount = 1; // que se reescriba (o se vacíe) con lo que haya ahora
    this.writeDrafts();
  }

  onUpdate = (u: ViewUpdate) => {
    const g = this.groups.find((x) => x.view === u.view);
    if (!g || !(g.active instanceof TextTab)) return;
    const t = g.active;
    t.state = u.state;
    if (u.docChanged && t.twin && !u.transactions.some((tr) => tr.annotation(fromTwin))) this.syncTwin(t, u.changes);
    if (u.docChanged) {
      this.saveDrafts();
      const wasDirty = g.tabbar.querySelector(".tab.active")?.classList.contains("is-dirty");
      if (wasDirty !== t.isDirty()) {
        g.renderTabs();
        this.onChange();
      }
      g.updatePreview();
      g.updateStructure();
      g.find?.updateCount();
    }
    if (u.docChanged || u.selectionSet || u.transactions.some((tr) => tr.effects.length)) {
      this.renderStatus();
      if (!u.docChanged && u.transactions.some((tr) => tr.effects.length)) g.updateStructure();
    }
  };

  /** Lleva los cambios de una mitad a la otra (mismo archivo en los dos lados). */
  private syncTwin(t: TextTab, changes: ChangeSet) {
    const o = t.twin;
    if (!o) return;
    const g = o.group;
    if (g && g.active === o && g.view) {
      g.view.dispatch({ changes, annotations: fromTwin.of(true) });
      o.state = g.view.state;
    } else {
      o.state = o.state.update({ changes, annotations: fromTwin.of(true) }).state;
    }
    g?.renderTabs();
  }

  /** Cambia el texto de una pestaña desde fuera (recargar, restaurar versión) y lo lleva a su gemela. */
  private applyChanges(t: TextTab, changes: { from: number; to: number; insert: string }) {
    const g = t.group;
    let cs: ChangeSet;
    if (g && g.active === t && g.view) {
      cs = ChangeSet.of(changes, g.view.state.doc.length);
      g.view.dispatch({ changes: cs, annotations: fromTwin.of(true) });
      t.state = g.view.state;
    } else {
      const tr = t.state.update({ changes });
      cs = tr.changes;
      t.state = tr.state;
    }
    if (t.twin) this.syncTwin(t, cs);
  }

  /** Abre el mismo archivo en el otro lado (cambios sincronizados al momento). */
  openTwin(t: TextTab) {
    if (t.twin) {
      this.activate(t.twin);
      return;
    }
    if (this.groups.length === 1) this.addGroup();
    const other = this.groups.find((g) => g !== t.group)!;
    if (t.group?.active === t && t.group.view) t.state = t.group.view.state;
    const o = new TextTab(t.source);
    o.isTwin = true;
    o.encoding = t.encoding;
    o.eol = t.eol;
    o.lang = t.lang;
    o.readonly = t.readonly;
    o.mtime = t.mtime;
    o.mdMode = t.mdMode === "split" ? "editor" : t.mdMode;
    o.state = this.makeState(t.state.doc.toString(), o);
    o.saved = t.saved;
    o.twin = t;
    t.twin = o;
    this.addTab(o, other);
    document.dispatchEvent(new Event("drakode-view-change"));
  }

  makeState(doc: string, t: TextTab): EditorState {
    return EditorState.create({
      doc,
      extensions: [
        baseExtensions(this.onUpdate),
        langC.of(langExt(t.lang)),
        wrapC.of(settings.wrap ? EditorView.lineWrapping : []),
        roC.of([EditorState.readOnly.of(t.readonly), EditorView.editable.of(!t.readonly)]),
        tabC.of(tabExt()),
      ],
    });
  }

  /** Vuelve a aplicar los ajustes (ajuste de línea, tabulación) a todas las pestañas. */
  applySettings() {
    for (const t of this.allTabs()) {
      if (!(t instanceof TextTab)) continue;
      const effects = [wrapC.reconfigure(settings.wrap ? EditorView.lineWrapping : []), tabC.reconfigure(tabExt())];
      const g = t.group;
      if (g && g.active === t && g.view) {
        g.view.dispatch({ effects });
        t.state = g.view.state;
      } else {
        t.state = t.state.update({ effects }).state;
      }
    }
    this.groups.forEach((g) => g.view?.requestMeasure());
    this.changed();
  }

  setLanguage(t: TextTab, lang: Lang) {
    t.lang = lang;
    this.reconfigure(t, langC.reconfigure(langExt(lang)));
    t.group?.renderTabs();
    t.group?.renderContent();
    this.changed();
  }

  private reconfigure(t: TextTab, effect: any) {
    const g = t.group;
    if (g && g.active === t && g.view) {
      g.view.dispatch({ effects: effect });
      t.state = g.view.state;
    } else {
      t.state = t.state.update({ effects: effect }).state;
    }
  }

  // ----- abrir -----

  find(key: string): Tab | undefined {
    return this.allTabs().find((t) => t.key() === key);
  }

  addTab(t: Tab, g: Group = this.focused) {
    t.group = g;
    const i = g.active ? g.tabs.indexOf(g.active) + 1 : g.tabs.length;
    g.tabs.splice(i, 0, t);
    this.activate(t);
  }

  activate(t: Tab) {
    const g = t.group!;
    const prev = g.active;
    if (prev === t && g.content.firstChild) {
      this.focusGroup(g);
      return;
    }
    if (prev instanceof TextTab && g.view) prev.state = g.view.state;
    if (prev instanceof CustomTab) prev.onHide();
    g.active = t;
    this.focused = g;
    this.groups.forEach((x) => x.el.classList.toggle("focused", x === g));
    g.renderTabs();
    g.renderContent();
    if (t instanceof TextTab) {
      g.find?.apply();
      setTimeout(() => g.view?.focus(), 0);
    }
    this.hideWelcome();
    this.changed();
  }

  async openLocal(path: string, opts: { asText?: boolean; group?: Group } = {}): Promise<Tab | null> {
    const key = `local:${isWin ? path.toLowerCase() : path}`;
    const existing = this.find(key);
    if (existing) {
      this.activate(existing);
      return existing;
    }
    if (!opts.asText && looksLikeLog(path)) {
      const { openLogLocal } = await import("./logview");
      return openLogLocal(path);
    }
    let doc: TextDoc;
    try {
      doc = await api.readText(path);
    } catch (e) {
      if (errCode(e) === "too_big") {
        const { openLogLocal } = await import("./logview");
        toast(errMsg(e));
        return openLogLocal(path);
      }
      toast(errMsg(e), "error");
      return null;
    }
    if (doc.binary) {
      const go = await ask("Archivo binario", `«${basename(path)}» parece un archivo binario. ¿Abrirlo como texto de todos modos?`, [
        { label: "Cancelar", value: false },
        { label: "Abrir", value: true, primary: true },
      ], false);
      if (!go) return null;
    }
    const t = new TextTab({ kind: "local", path });
    this.fillFromDoc(t, doc);
    this.addTab(t, opts.group);
    addRecent({ path, kind: "file" });
    if (t.historyKey()) api.historyAdd(t.historyKey(), path, doc.text, "abierto").catch(() => {});
    return t;
  }

  async openRemote(connId: string, connName: string, path: string, opts: { asText?: boolean } = {}): Promise<Tab | null> {
    const key = `remote:${connId}:${path}`;
    const existing = this.find(key);
    if (existing) {
      this.activate(existing);
      return existing;
    }
    if (!opts.asText && looksLikeLog(path)) {
      const { openLogRemote } = await import("./logview");
      return openLogRemote(connId, connName, path);
    }
    let doc: TextDoc;
    try {
      doc = await api.sftpReadText(connId, path);
    } catch (e) {
      if (errCode(e) === "too_big") {
        const { openLogRemote } = await import("./logview");
        return openLogRemote(connId, connName, path);
      }
      toast(errMsg(e), "error");
      return null;
    }
    const t = new TextTab({ kind: "remote", connId, connName, path });
    this.fillFromDoc(t, doc);
    t.mtime = doc.modified || 0;
    this.addTab(t);
    addRecent({ path, kind: "remote", connId, connName });
    api.historyAdd(t.historyKey(), t.displayPath(), doc.text, "descargado", "").catch(() => {});
    return t;
  }

  private fillFromDoc(t: TextTab, doc: TextDoc) {
    t.encoding = doc.encoding;
    t.eol = doc.eol;
    t.lang = langFor(doc.path);
    t.readonly = !!doc.readonly;
    t.mtime = doc.modified || 0;
    if (t.lang.id === "markdown") t.mdMode = "split";
    t.state = this.makeState(doc.text, t);
    t.saved = t.state.doc;
  }

  newFile(g: Group = this.focused) {
    const t = new TextTab({ kind: "untitled", n: ++this.untitled });
    t.eol = settings.defaultEol === "auto" ? (isWin ? "CRLF" : "LF") : settings.defaultEol;
    t.state = this.makeState("", t);
    t.saved = t.state.doc;
    this.addTab(t, g);
  }

  async reload(t: TextTab, force = false) {
    if (t.source.kind !== "local") return;
    if (t.isDirty() && !force) return;
    try {
      const doc = await api.readText(t.source.path);
      const g = t.group;
      t.encoding = doc.encoding;
      t.eol = doc.eol;
      t.externalChange = false;
      if (g && g.active === t && g.view) t.state = g.view.state;
      this.applyChanges(t, { from: 0, to: t.state.doc.length, insert: doc.text });
      t.saved = t.state.doc;
      if (t.twin) t.twin.saved = t.saved;
      const st = await api.stat(t.source.path);
      t.mtime = st.modified;
      g?.renderTabs();
      g?.renderContent();
      this.changed();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  /** Al volver a la ventana: recarga archivos cambiados fuera (si no hay cambios propios). */
  async checkExternalChanges() {
    for (const t of this.allTabs()) {
      if (!(t instanceof TextTab) || t.source.kind !== "local" || !t.mtime || t.isTwin) continue;
      try {
        const st = await api.stat(t.source.path);
        if (!st.exists || st.modified === t.mtime) continue;
        if (t.isDirty()) {
          if (!t.externalChange) {
            t.externalChange = true;
            t.mtime = st.modified;
            if (t.group?.active === t) t.group.renderContent();
          }
        } else {
          await this.reload(t);
        }
      } catch {}
    }
  }

  // ----- guardar -----

  async save(t: Tab | null = this.active, saveAs = false, force = false): Promise<boolean> {
    if (!(t instanceof TextTab)) return true;
    void force;
    if (t.group?.active === t && t.group.view) t.state = t.group.view.state;
    const text = t.state.doc.toString();
    if (t.source.kind === "untitled" || saveAs) {
      const base = t.source.kind === "local" ? t.source.path : t.source.kind === "remote" ? basename(t.source.path) : "sin-titulo.txt";
      const path = await saveDialog({ defaultPath: base, title: "Guardar como" });
      if (!path) return false;
      // Windows PowerShell 5.1 lee como ANSI los .ps1 UTF-8 sin BOM (acentos rotos).
      if (PS1.test(path) && t.encoding === "utf-8") t.encoding = "utf-8-bom";
      try {
        await api.writeText(path, text, t.encoding, t.eol);
      } catch (e) {
        toast(errMsg(e), "error");
        return false;
      }
      const old = this.find(`local:${isWin ? path.toLowerCase() : path}`);
      if (old && old !== t) await this.closeTab(old, true);
      t.source = { kind: "local", path };
      t.lang = langFor(path);
      this.reconfigure(t, langC.reconfigure(langExt(t.lang)));
      t.saved = t.state.doc;
      t.mtime = (await api.stat(path)).modified;
      addRecent({ path, kind: "file" });
      this.afterSave(t);
      return true;
    }
    if (t.source.kind === "local") {
      if (PS1.test(t.source.path) && t.encoding === "utf-8" && /[^\x00-\x7f]/.test(text)) {
        t.encoding = "utf-8-bom";
        toast("Guardado en UTF-8 con BOM para que Windows PowerShell lea bien los acentos");
      }
      try {
        t.mtime = await api.writeText(t.source.path, text, t.encoding, t.eol);
        t.saved = t.state.doc;
        t.externalChange = false;
        api.historyAdd(t.historyKey(), t.source.path, text, "guardado").catch(() => {});
        this.afterSave(t);
        return true;
      } catch (e) {
        toast(errMsg(e), "error");
        return false;
      }
    }
    // remoto: comprobar si cambió en el servidor, guardar copia y subir
    const s = t.source;
    try {
      const st = await api.sftpStat(s.connId, s.path);
      if (st.exists && t.mtime && st.modified !== t.mtime) {
        const choice = await ask(
          "El archivo cambió en el servidor",
          `Alguien modificó «${basename(s.path)}» desde que lo abriste. Si subes tu versión, se sustituye la del servidor (las dos quedan en el historial local).`,
          [
            { label: "Cancelar", value: "cancel" },
            { label: "Comparar", value: "compare" },
            { label: "Subir la mía", value: "upload", primary: true },
          ],
          "cancel",
        );
        if (choice === "cancel") return false;
        const theirs = await api.sftpReadText(s.connId, s.path);
        await api.historyAdd(t.historyKey(), t.displayPath(), theirs.text, "descargado", "Versión del servidor antes de subir la mía");
        if (choice === "compare") {
          const { openCompare } = await import("./compare");
          openCompare({ title: "Mi versión", sub: "sin subir", text }, { title: `${s.connName}`, sub: "en el servidor · ahora", text: theirs.text }, basename(s.path));
          return false;
        }
      }
      t.mtime = await api.sftpWriteText(s.connId, s.path, text, t.encoding, t.eol);
      t.saved = t.state.doc;
      await api.historyAdd(t.historyKey(), t.displayPath(), text, "subido").catch(() => null);
      toast(`Subido a ${s.connName}`);
      this.afterSave(t);
      return true;
    } catch (e) {
      if (errCode(e) === "not_connected") {
        toast("La conexión se cerró. Vuelve a conectar desde Archivos remotos y guarda de nuevo.", "error");
      } else toast(errMsg(e), "error");
      return false;
    }
  }

  private afterSave(t: TextTab) {
    const o = t.twin;
    if (o) {
      o.saved = t.saved;
      o.mtime = t.mtime;
      o.encoding = t.encoding;
      o.eol = t.eol;
      o.source = t.source;
      o.group?.renderTabs();
    }
    t.group?.renderTabs();
    if (t.group?.active === t) t.group.renderContent();
    this.changed();
    if (t.historyOpen) t.group?.renderContent();
  }

  async saveAll() {
    for (const t of this.allTabs()) if (t.isDirty()) await this.save(t);
  }

  // ----- cerrar -----

  async closeTab(t: Tab, force = false): Promise<boolean> {
    // Con la gemela abierta no se pierde nada: sus cambios siguen en el otro lado.
    if (t instanceof TextTab && t.twin) {
      t.twin.twin = null;
      if (t.isTwin === false) {
        t.twin.isTwin = false;
      }
      t.twin = null;
      force = true;
    }
    if (!force && t instanceof TextTab && t.isDirty()) {
      this.activate(t);
      const r = await ask(`¿Guardar los cambios de ${t.title()}?`, "Si no los guardas, se perderán.", [
        { label: "Cancelar", value: "cancel" },
        { label: "No guardar", value: "discard" },
        { label: "Guardar", value: "save", primary: true },
      ], "cancel");
      if (r === "cancel") return false;
      if (r === "save" && !(await this.save(t))) return false;
    }
    if (!force && t instanceof CustomTab && !(await t.beforeClose())) return false;
    const g = t.group!;
    const i = g.tabs.indexOf(t);
    if (i < 0) return true;
    g.tabs.splice(i, 1);
    this.rememberClosed(t);
    if (t.pinned) {
      t.pinned = false;
      this.saveSession();
    }
    if (t instanceof CustomTab) {
      t.onHide();
      t.dispose();
    }
    if (g.active === t) {
      g.active = g.tabs[Math.min(i, g.tabs.length - 1)] || g.tabs[i - 1] || null;
    }
    t.group = null;
    if (g.tabs.length === 0 && this.groups.length > 1) {
      this.removeGroup(g);
    } else {
      g.renderTabs();
      g.renderContent();
      if (g.active instanceof TextTab) setTimeout(() => g.view?.focus(), 0);
    }
    if (this.isEmpty()) this.showWelcome();
    this.changed();
    return true;
  }

  async closeAll(except?: Tab, includePinned = false): Promise<boolean> {
    for (const t of [...this.allTabs()]) {
      if (t === except || (t.pinned && !includePinned)) continue;
      if (!(await this.closeTab(t))) return false;
    }
    return true;
  }

  /** Para cerrar la ventana: pregunta por los archivos sin guardar. */
  async confirmQuit(): Promise<boolean> {
    const dirty = this.allTabs().filter((t) => t.isDirty() && !(t instanceof TextTab && t.isTwin));
    if (dirty.length === 0) return true;
    if (dirty.length === 1) return this.closeTab(dirty[0]);
    const r = await ask(`Hay ${dirty.length} archivos sin guardar`, dirty.map((t) => t.title()).join(", "), [
      { label: "Cancelar", value: "cancel" },
      { label: "No guardar", value: "discard" },
      { label: "Guardar todo", value: "save", primary: true },
    ], "cancel");
    if (r === "cancel") return false;
    if (r === "save") {
      for (const t of dirty) if (!(await this.save(t))) return false;
    }
    return true;
  }

  // ----- dividir -----

  toggleSplit() {
    if (this.groups.length > 1) {
      // Une los grupos: las pestañas de los demás pasan al primero (las gemelas se cierran).
      const a = this.groups[0];
      for (const b of this.groups.slice(1)) {
        for (const t of [...b.tabs]) {
          if (t instanceof TextTab && b.active === t && b.view) t.state = b.view.state;
          if (t instanceof TextTab && t.twin) {
            const keep = t.twin;
            keep.twin = null;
            keep.isTwin = false;
            continue;
          }
          t.group = a;
          a.tabs.push(t);
        }
        b.tabs = [];
        this.removeGroup(b);
      }
      a.renderTabs();
      a.renderContent();
      this.changed();
      document.dispatchEvent(new Event("drakode-view-change"));
      return;
    }
    const src = this.focused;
    const g = this.addGroup();
    const t = src.active;
    if (t && src.tabs.length > 1) {
      this.moveTab(t, g);
    } else if (t instanceof TextTab) {
      // Una sola pestaña: el mismo archivo en los dos lados (lo que escribes en uno sale en el otro).
      this.openTwin(t);
    } else {
      g.renderTabs();
      g.renderContent();
      this.focusGroup(g);
    }
    this.changed();
    document.dispatchEvent(new Event("drakode-view-change"));
  }

  /** Pone la pestaña en el lado derecho (vista dividida). */
  splitWith(t: Tab) {
    if (this.groups.length === 1) this.addGroup();
    const right = this.groups[this.groups.length - 1];
    if (t.group !== right) this.moveTab(t, right);
    this.changed();
    document.dispatchEvent(new Event("drakode-view-change"));
  }

  private removeGroup(g: Group) {
    const i = this.groups.indexOf(g);
    if (i < 0) return;
    g.view?.destroy();
    g.el.remove();
    this.groups.splice(i, 1);
    this.layoutGroups();
    if (this.focused === g) this.focused = this.groups[0];
    this.groups.forEach((x) => x.el.classList.toggle("focused", x === this.focused));
    this.focused.renderTabs();
    this.focused.renderContent();
  }

  moveTab(t: Tab, to: Group) {
    const from = t.group!;
    if (from === to) return;
    if (t instanceof TextTab && from.active === t && from.view) t.state = from.view.state;
    if (t instanceof CustomTab && from.active === t) t.onHide();
    from.tabs.splice(from.tabs.indexOf(t), 1);
    if (from.active === t) from.active = from.tabs[0] || null;
    from.renderTabs();
    from.renderContent();
    t.group = to;
    to.tabs.push(t);
    this.activate(t);
    if (from.tabs.length === 0 && this.groups.length > 1) this.removeGroup(from);
  }

  moveTabBefore(id: number, before: Tab) {
    const t = this.allTabs().find((x) => x.id === id);
    if (!t || t === before) return;
    const to = before.group!;
    if (t.group !== to) this.moveTab(t, to);
    const arr = to.tabs;
    arr.splice(arr.indexOf(t), 1);
    arr.splice(arr.indexOf(before), 0, t);
    to.renderTabs();
  }

  cycleTab(dir: 1 | -1) {
    const g = this.focused;
    if (!g.active || g.tabs.length < 2) return;
    const i = g.tabs.indexOf(g.active);
    this.activate(g.tabs[(i + dir + g.tabs.length) % g.tabs.length]);
  }

  tabMenu(t: Tab, x: number, y: number) {
    const items: MenuItem[] = [
      { label: t.pinned ? "Desfijar" : "Fijar (se recupera al abrir Drakode)", action: () => this.setPinned(t, !t.pinned) },
      ...TAB_COLORS.map(([c, name]) => ({ label: `${t.tagColor === c ? "✓ " : "   "}${c ? "Color: " + name : name}`, swatch: c || undefined, action: () => this.setTagColor(t, c) })),
      { separator: true, label: "" },
      { label: "Cerrar", key: "Ctrl+W", action: () => this.closeTab(t) },
      { label: "Cerrar las demás", action: () => this.closeAll(t) },
      { label: "Cerrar todas (menos las fijadas)", action: () => this.closeAll() },
      { label: "Reabrir la última cerrada", key: "Ctrl+Mayús+T", action: () => this.reopenLast() },
      { separator: true, label: "" },
      { label: this.groups.length > 1 ? "Mover al otro lado" : "Abrir a un lado", key: "Ctrl+\\", action: () => {
        if (this.groups.length === 1) this.addGroup();
        const other = this.groups.find((g) => g !== t.group)!;
        this.moveTab(t, other);
      } },
    ];
    if (t instanceof TextTab) {
      items.push({ label: t.twin ? "Ir a la otra mitad" : "Ver también en el otro lado", action: () => this.openTwin(t) });
    }
    if (t instanceof TextTab && t.source.kind !== "untitled") {
      items.push({ separator: true, label: "" });
      items.push({ label: "Copiar ruta", action: () => navigator.clipboard.writeText(t.source.kind === "untitled" ? "" : t.source.path) });
      items.push({ label: "Comparar con…", key: "Ctrl+D", action: () => import("./compare").then((m) => m.compareMenu(t, x, y)) });
      items.push({ label: "Historial local", key: "Ctrl+Mayús+H", action: () => this.toggleHistory(t) });
      if (t.source.kind === "local") items.push({ label: "Mostrar en el explorador", action: () => app.sidebar.reveal(t.source.kind === "local" ? t.source.path : "") });
    }
    contextMenu(x, y, items);
  }

  // ----- comandos de edición -----

  get view(): EditorView | null {
    return this.active instanceof TextTab ? this.focused.view : null;
  }

  undo() {
    const v = this.view;
    if (v) undo(v);
  }
  redo() {
    const v = this.view;
    if (v) redo(v);
  }

  openFind(replace: boolean) {
    const g = this.focused;
    if (!(g.active instanceof TextTab)) {
      if (g.active instanceof CustomTab && (g.active as any).openFind) (g.active as any).openFind();
      return;
    }
    if (!g.find) {
      g.find = new FindPanel(() => g.view, () => this.closeFind(g));
      g.content.appendChild(g.find.el);
    }
    g.find.open(replace);
    this.changed();
  }

  closeFind(g: Group = this.focused) {
    if (!g.find) return;
    g.find.el.remove();
    const v = g.view;
    g.find = null;
    if (v) {
      v.dispatch({ effects: setFindVisible.of(false) });
      v.focus();
    }
    this.changed();
  }

  setMdMode(mode: "editor" | "split" | "preview") {
    const t = this.active;
    if (!(t instanceof TextTab) || t.lang.id !== "markdown") return;
    t.mdMode = mode;
    t.group!.renderContent();
    this.changed();
  }

  toggleHistory(t: Tab | null = this.active) {
    if (!(t instanceof TextTab) || !t.historyKey()) return;
    t.historyOpen = !t.historyOpen;
    if (t.group?.active !== t) this.activate(t);
    else t.group.renderContent();
    this.changed();
  }

  toggleStructure(t: Tab | null = this.active) {
    if (!(t instanceof TextTab)) return;
    t.structureOpen = !t.structureOpen;
    if (t.structureOpen) t.historyOpen = false;
    if (t.group?.active !== t) this.activate(t);
    else t.group.renderContent();
    this.changed();
  }

  goToLine(line: number, col = 1) {
    const v = this.view;
    if (!v) return;
    const l = v.state.doc.line(Math.max(1, Math.min(line, v.state.doc.lines)));
    const pos = Math.min(l.from + col - 1, l.to);
    v.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: "center" }) });
    v.focus();
  }

  /** Sustituye el contenido del editor (restaurar una versión). Se puede deshacer. */
  replaceContent(t: TextTab, text: string) {
    const g = t.group;
    if (g && g.active === t && g.view) t.state = g.view.state;
    this.applyChanges(t, { from: 0, to: t.state.doc.length, insert: text });
    g?.renderTabs();
    this.changed();
  }

  breadcrumb(t: TextTab): HTMLElement | null {
    if (t.source.kind !== "local") return null;
    const root = app.sidebar?.localRoot();
    const p = t.source.path;
    if (!root || !p.toLowerCase().startsWith(root.toLowerCase())) return null;
    const rel = p.slice(root.length).replace(/^[\\/]+/, "");
    const parts = [basename(root), ...rel.split(/[\\/]/)];
    const el = h("div.breadcrumb");
    parts.forEach((part, i) => {
      if (i) el.appendChild(h("span", null, "›"));
      el.appendChild(i === parts.length - 1 ? h("b", null, part) : h("span", null, part));
    });
    return el;
  }

  // ----- bienvenida -----

  showWelcome() {
    if (!this.welcome) return;
    this.el.style.display = "none";
    this.welcome.style.display = "";
  }

  hideWelcome() {
    if (!this.welcome) return;
    this.welcome.style.display = "none";
    this.el.style.display = "";
  }

  // ----- barra de estado -----

  renderStatus() {
    const sb = this.statusbar;
    clear(sb);
    const t = this.active;
    if (!t) return;
    const items: StatusItem[] = [];
    let path = "";
    if (t instanceof TextTab) {
      path = t.displayPath();
      const st = this.focused.view?.state === t.state ? t.state : t.state;
      const sel = st.selection.main;
      const line = st.doc.lineAt(sel.head);
      const selLen = Math.abs(sel.to - sel.from);
      items.push({ text: `Ln ${fmtNum(line.number)}, Col ${sel.head - line.from + 1}${selLen ? ` (${fmtNum(selLen)} sel.)` : ""}`, tip: "Ir a la línea (Ctrl+G)", onClick: () => this.askGoToLine() });
      if (t.lang.id === "markdown") items.push({ text: `${fmtNum(wordCount(st.doc.toString()))} palabras` });
      else items.push({ text: settings.insertSpaces ? `Espacios: ${settings.tabSize}` : `Tabulación: ${settings.tabSize}`, tip: "Sangría", onClick: (e) => this.indentMenu(e) });
      items.push({ text: ENCODING_LABEL[t.encoding], tip: "Codificación al guardar", onClick: (e) => this.encodingMenu(t, e) });
      items.push({ text: t.eol, tip: "Final de línea: clic para cambiar", onClick: () => {
        t.eol = t.eol === "CRLF" ? "LF" : "CRLF";
        // Marca la pestaña como modificada para que se pueda guardar el cambio.
        t.saved = Text.of(["\u0000"]);
        t.group?.renderTabs();
        this.changed();
      } });
      if (STRUCTURED.has(t.lang.id)) {
        const p = countProblems(st);
        if (p.errors || p.warnings) {
          items.unshift({ text: `${p.errors ? `● ${p.errors} ${p.errors === 1 ? "error" : "errores"}` : ""}${p.errors && p.warnings ? " · " : ""}${p.warnings ? `${p.warnings} ${p.warnings === 1 ? "aviso" : "avisos"}` : ""}`, tip: "Ver problemas", strong: true, onClick: () => { const ev = window.event as MouseEvent | undefined; if (this.view) problemsMenu(this.view, ev?.clientX ?? 800, ev?.clientY ?? 800); } });
        }
      }
      if (t.source.kind === "local" && /\.(py|pyw|ps1|bat|cmd)$/i.test(t.source.path)) {
        import("./runner").then((m) => {
          const i = m.currentInterpreter();
          if (i && !sb.querySelector(".interp")) sb.insertBefore(h("span.path.interp", null, `Intérprete: ${i}`), sb.children[1] || null);
        });
      }
      if (t.readonly) items.push({ text: "Solo lectura", badge: true });
      items.push({ text: t.lang.label, strong: true, tip: "Lenguaje", onClick: (e) => this.languageMenu(t, e) });
    } else if (t instanceof CustomTab) {
      items.push(...t.status());
      path = (t as any).path || "";
    }
    sb.appendChild(h("span.path", { title: path }, path));
    sb.appendChild(h("span.grow"));
    for (const it of items) {
      const cls = `sb${it.strong ? ".strong" : ""}${it.badge ? ".badge" : ""}`;
      sb.appendChild(it.onClick ? h(`button.${cls}`, { title: it.tip, onclick: it.onClick }, it.text) : h(`span.${cls}`, { title: it.tip }, it.text));
    }
  }

  async askGoToLine() {
    const { prompt } = await import("./ui");
    const v = await prompt("Ir a la línea", "Línea (o línea:columna)");
    if (!v) return;
    const [l, c] = v.split(/[:,]/).map((x) => parseInt(x, 10));
    if (l) this.goToLine(l, c || 1);
  }

  private indentMenu(e: MouseEvent) {
    import("./settings").then(({ update }) => {
      const items: MenuItem[] = [
        { label: "Sangrar con espacios", action: () => { update({ insertSpaces: true }); this.applySettings(); } },
        { label: "Sangrar con tabulaciones", action: () => { update({ insertSpaces: false }); this.applySettings(); } },
        { separator: true, label: "" },
        ...[2, 4, 8].map((n) => ({ label: `Tamaño ${n}`, action: () => { update({ tabSize: n }); this.applySettings(); } })),
      ];
      contextMenu(e.clientX, e.clientY - 150, items);
    });
  }

  private encodingMenu(t: TextTab, e: MouseEvent) {
    const items: MenuItem[] = [{ title: true, label: "Guardar con codificación" }];
    for (const enc of Object.keys(ENCODING_LABEL) as Encoding[]) {
      items.push({ label: (enc === t.encoding ? "✓ " : "   ") + ENCODING_LABEL[enc], action: () => {
        if (t.encoding === enc) return;
        t.encoding = enc;
        t.saved = Text.of(["\u0000"]);
        t.group?.renderTabs();
        this.changed();
        toast(`Se guardará como ${ENCODING_LABEL[enc]}`);
      } });
    }
    contextMenu(e.clientX, e.clientY - 200, items);
  }

  private languageMenu(t: TextTab, e: MouseEvent) {
    const items: MenuItem[] = LANGS.filter((l) => l.id !== "log").map((l) => ({
      label: (l.id === t.lang.id ? "✓ " : "   ") + l.label,
      action: () => this.setLanguage(t, l),
    }));
    contextMenu(e.clientX, e.clientY - 420, items);
  }
}

/** Registros: se abren en el visor de solo lectura. */
export function looksLikeLog(path: string): boolean {
  const name = basename(path).toLowerCase();
  if (/\.log(\.\d+)?(\.gz)?$/.test(name)) return true;
  if (/^(messages|localmessages|syslog|kern\.log|auth\.log|secure|maillog)(\.\d+|-\d+)?$/.test(name)) return true;
  if (/^\/var\/log\//.test(path) && !/\.(conf|cfg|xml|json|ya?ml)$/.test(name)) return true;
  return false;
}
