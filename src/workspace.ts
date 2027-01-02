// Pestañas, grupos (editor dividido), edición y guardado.
import { step as stepTab } from "./switcher";
import { writeClip } from "./clip";
import { Annotation, ChangeSet, EditorState } from "@codemirror/state";
import {
  EditorView, ViewUpdate } from "@codemirror/view";
import { undo, redo } from "@codemirror/commands";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api, Encoding, ENCODING_LABEL, TextDoc } from "./api";
import { app } from "./app";
import { FindPanel, setFindVisible } from "./find";
import { countProblems, problemsMenu, STRUCTURED } from "./lint";
import { Lang, langFor, LANGS } from "./languages";
import { wordCount } from "./markdown";
import { addRecent, extra, settings, update } from "./settings";
import { ask, contextMenu, MenuItem, toast } from "./ui";
import { asAdmin, canAdmin, denied, openFileAdmin } from "./admin";
import { baseId, basename, clear, debounce, errCode, errMsg, fmtNum, h, isWin } from "./util";
import { delanteDe, tiraDe } from "./delante";
import { paintStatus } from "./estadobar";
import { Group } from "./group";
import { CustomTab, type MdMode, SessionRef, StatusItem, Tab, TAB_COLORS, TabRef, TextTab } from "./tabs";
import { baseExtensions, langC, langExt, roC, tabC, tabExt, wrapC, wrapOn, wsC } from "./editorext";
import { whitespaceExt } from "./editmenu";
import { nppC, nppExt } from "./npp";
import { colorKey, savedColors } from "./colorstore";
import { colorEffects, colorMenus, lineMarksExt, markedCount } from "./linemarks";
import { foldPattern } from "./foldtext";
import { formatForSave, hasLsp, ideC, ideClose, ideExt } from "./ide";
import { renderBreadcrumbs, updateBreadcrumbs } from "./breadcrumbs";

// Lo de siempre se sigue importando de aquí.
import { noteClose, noteOpen, openReport, type Visit } from "./intervention";
export * from "./tabs";
export { Group } from "./group";

const DRAFTS = "borrador-emergencia";
interface EmergencyDraft {
  title: string;
  where: string;
  text: string;
}

/** Marca los cambios que vienen de la otra mitad (mismo archivo en los dos lados). */
const fromTwin = Annotation.define<boolean>();

const PS1 = /\.(ps1|psm1|psd1)$/i;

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
  /** 1.6: las pestañas del primer grupo van en la barra de título (main.ts lo rellena). */

  constructor() {
    this.el = h("div.groups");
    this.statusbar = h("div.statusbar");
    this.addGroup();
    this.installSplitZones();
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
    const zones = this.el.querySelector(":scope > .split-zones");
    clear(this.el);
    if (zones) this.el.appendChild(zones);
    this.groups.forEach((g, i) => {
      if (i > 0) {
        const sp = h("div.splitter", { role: "separator", "aria-orientation": "vertical", "aria-label": "Arrastra para cambiar el tamaño", title: "Arrastra para cambiar el tamaño · doble clic: partes iguales" });
        sp.addEventListener("mousedown", (e) => this.dragSplit(e, i - 1, sp));
        sp.addEventListener("dblclick", () => this.resetSplit());
        this.el.appendChild(sp);
      }
      this.el.appendChild(g.el);
    });
    // Con un cliente a cada lado, cada tira dice de quién es.
    this.el.classList.toggle("varios", this.groups.length > 1);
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
      let na = Math.max(min, Math.min(a + b - min, a + ev.clientX - x0));
      // 2.2: imán en 25 / 50 / 75 % (Alt para mover libre).
      if (!ev.altKey) {
        const r = na / (a + b);
        const snap = [0.25, 0.5, 0.75].find((x) => Math.abs(r - x) < 0.025);
        if (snap) na = Math.max(min, Math.min(a + b - min, (a + b) * snap));
        sp.classList.toggle("snapped", !!snap);
      }
      this.groups[i].el.style.flex = `${na} 1 0px`;
      this.groups[i + 1].el.style.flex = `${a + b - na} 1 0px`;
      this.groups.forEach((g) => g.view?.requestMeasure());
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      sp.classList.remove("dragging", "snapped");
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

  /**
   * Se recuerdan las pestañas fijadas (archivos locales) y, desde la 1.7, las
   * sesiones abiertas (terminales, escritorios, webs) para reabrirlas.
   * Las ventanas sacadas aparte no guardan (lo hace la principal).
   */
  private sessionData() {
    const pinned = this.allTabs().filter((t) => t.pinned).map((t) => {
      const r = t.ref();
      return r ? { ...r, color: t.tagColor } : null;
    }).filter(Boolean);
    const open = this.allTabs().map((t) => {
      const r = t.sessionRef();
      return r ? { ...r, color: t.tagColor || undefined } : null;
    }).filter(Boolean);
    return { pinned, open };
  }
  saveSession = debounce(() => this.saveSessionNow(), 1500);
  async saveSessionNow() {
    if (document.body.classList.contains("detached")) return;
    await api.saveStore("session", this.sessionData()).catch(() => {});
  }

  async restoreSession() {
    const s = await api.loadStore<{ pinned: TabRef[]; open?: SessionRef[] }>("session").catch(() => null);
    const closed = await api.loadStore<TabRef[]>("closed").catch(() => null);
    if (Array.isArray(closed)) this.closed = closed;
    if (s && Array.isArray(s.open) && s.open.length) this.offerRestore(s.open);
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

  /** 1.7: volver a abrir las sesiones de la última vez (preguntando, siempre o nunca). */
  private offerRestore(list: SessionRef[]) {
    const mode = settings.restoreTabs || "ask";
    if (mode === "never") return;
    const go = async () => {
      const { openRef } = await import("./detach");
      for (const r of list) {
        try {
          const t = await openRef(r);
          if (t && r.color) this.setTagColor(t, r.color);
        } catch {}
      }
    };
    if (mode === "always") {
      setTimeout(go, 300);
      return;
    }
    const names = list.map((r) => r.title).slice(0, 4).join(", ");
    toast(`La última vez tenías ${list.length} ${list.length === 1 ? "sesión abierta" : "sesiones abiertas"} (${names}${list.length > 4 ? "…" : ""}).`, "info", 15000, ["Restaurar", go]);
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

  /** Inicio a la vista con pestañas abiertas: ninguna está delante. */
  home = false;
  get active(): Tab | null {
    return this.home ? null : this.focused.active;
  }
  /** Se ve Inicio (porque se ha pedido o porque no hay nada abierto). */
  atHome() {
    return this.home || this.isEmpty();
  }
  /** Inicio, sin cerrar ni cortar nada. */
  goHome() {
    if (this.atHome()) return;
    for (const g of this.groups) {
      if (g.active instanceof TextTab && g.view) g.active.state = g.view.state;
      if (g.active instanceof CustomTab) g.active.onHide();
    }
    this.home = true;
    this.showWelcome();
    this.changed();
  }
  /** Se han vuelto a pintar las pestañas de algún lado (la cabecera lo necesita). */
  onTabs: () => void = () => {};
  /** Las pestañas de una tira de la cabecera, las de todos los lados. */
  ofLane(lane: string): Tab[] {
    return this.allTabs().filter((t) => tiraDe(t) === lane);
  }
  /** La última que se vio de unas cuantas. */
  lastUsed(tabs: Tab[]): Tab | null {
    return tabs.reduce<Tab | null>((a, t) => (!a || t.used > a.used ? t : a), null);
  }
  private clock = 0;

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
    this.saveSession();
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
      g.find?.scheduleCount();
    }
    if (u.docChanged || u.selectionSet || u.transactions.some((tr) => tr.effects.length)) {
      this.renderStatus();
      updateBreadcrumbs(g.content, u.view);
      g.find?.syncFilter();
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
  applyChanges(t: TextTab, changes: { from: number; to: number; insert: string }) {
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

  private colorKeyOf(t: TextTab): string {
    const s = t.source;
    return s.kind === "untitled" ? "" : colorKey(s.path, s.kind === "remote" ? s.connId : "");
  }

  /** 2.5: las líneas que se marcaron la última vez que estuvo abierto. */
  private async restoreColors(t: TextTab) {
    const s = await savedColors(this.colorKeyOf(t));
    const effects = s && colorEffects(t.state, s);
    if (effects?.length) this.reconfigure(t, effects);
  }

  makeState(doc: string, t: TextTab): EditorState {
    return EditorState.create({
      doc,
      extensions: [
        baseExtensions(this.onUpdate),
        lineMarksExt(() => this.colorKeyOf(t)),
        langC.of(langExt(t.lang)),
        wrapC.of(wrapOn(t) ? EditorView.lineWrapping : []),
        roC.of([EditorState.readOnly.of(t.readonly), EditorView.editable.of(!t.readonly)]),
        tabC.of(tabExt()),
        ideC.of(ideExt(t)),
        nppC.of(nppExt(t, hasLsp(t))),
      ],
    });
  }

  /** Vuelve a aplicar los ajustes (ajuste de línea, tabulación) a todas las pestañas. */
  applySettings() {
    for (const t of this.allTabs()) {
      if (!(t instanceof TextTab)) continue;
      const effects = [wrapC.reconfigure(wrapOn(t) ? EditorView.lineWrapping : []), tabC.reconfigure(tabExt()), ideC.reconfigure(ideExt(t)), wsC.reconfigure(whitespaceExt()), nppC.reconfigure(nppExt(t, hasLsp(t)))];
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
    this.reconfigure(t, wrapC.reconfigure(wrapOn(t) ? EditorView.lineWrapping : []));
    this.reconfigure(t, ideC.reconfigure(ideExt(t)));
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
    const conn = t.tabConn();
    if (conn) noteOpen(conn);
    const i = g.active ? g.tabs.indexOf(g.active) + 1 : g.tabs.length;
    g.tabs.splice(i, 0, t);
    this.activate(t);
  }

  activate(t: Tab) {
    const g = t.group!;
    const prev = g.active;
    t.used = ++this.clock;
    if (this.home) {
      // De vuelta de Inicio: se enseña otra vez lo que había en cada lado.
      this.home = false;
      this.hideWelcome();
      for (const x of this.groups) if (x !== g) x.renderContent();
    } else if (prev === t && g.content.firstChild) {
      this.focusGroup(g);
      // El clic deja el teclado en la pestaña: se devuelve a la sesión.
      if (t instanceof TextTab) g.view?.focus();
      else (t as { focus?: () => void }).focus?.();
      return;
    }
    if (prev instanceof TextTab && g.view) prev.state = g.view.state;
    if (prev instanceof CustomTab) prev.onHide();
    g.active = t;
    t.activity = "";
    this.focused = g;
    this.groups.forEach((x) => x.el.classList.toggle("focused", x === g));
    g.renderTabs();
    g.renderContent();
    if (t instanceof TextTab) {
      g.find?.syncFilter();
      g.find?.apply();
      setTimeout(() => g.view?.focus(), 0);
    }
    this.hideWelcome();
    this.changed();
    // 2.0: modo enfoque recordado por pestaña.
    if ((t as { focusMode?: boolean }).focusMode || document.body.classList.contains("term-full")) import("./terminal").then((m) => m.syncFull(t));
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
    // 1.5.4: PDF en una pestaña; Word, Excel, imágenes… con su programa de Windows.
    if (!opts.asText) {
      const fk = await import("./filekinds");
      // 1.7: grabaciones de terminal: se reproducen.
      if (/\.cast$/i.test(path)) return (await import("./recorder")).openRecording(path);
      if (fk.isPdf(path)) return (await import("./pdfview")).openPdf(path, opts.group);
      if (fk.isTrace(path)) return (await import("./trazas")).openTrace(path, opts.group);
      if (fk.opensWithSystem(path)) {
        (await import("./sidebar")).openWithSystem(path);
        return null;
      }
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
      const go = await ask("Archivo binario", `«${basename(path)}» parece un archivo binario.`, [
        { label: "Cancelar", value: "no" },
        { label: "Abrir como texto", value: "text" },
        ...(extra("hex") ? [{ label: "Ver en hexadecimal", value: "hex" }] : []),
        { label: "Abrir con su programa", value: "sys", primary: true },
      ], "no");
      if (go === "no") return null;
      if (go === "sys") {
        (await import("./sidebar")).openWithSystem(path);
        return null;
      }
      if (go === "hex") {
        (await import("./hexview")).openHex("", "", path);
        return null;
      }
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
      if (denied(e) && canAdmin(connId)) toast(`No tienes permiso para abrir «${basename(path)}»`, "error", 9000, ["Abrir como administrador", () => openFileAdmin(connId, path)]);
      else toast(errMsg(e), "error");
      return null;
    }
    if (doc.binary) {
      const go = await ask("Archivo binario", `«${basename(path)}» parece un archivo binario.`, [
        { label: "Cancelar", value: "no" },
        { label: "Abrir como texto", value: "text" },
        ...(extra("hex") ? [{ label: "Ver en hexadecimal", value: "hex", primary: true }] : []),
      ], "no");
      if (go === "no") return null;
      if (go === "hex") {
        (await import("./hexview")).openHex(connId, connName, path);
        return null;
      }
    }
    const t = new TextTab({ kind: "remote", connId, connName, path });
    this.fillFromDoc(t, doc);
    t.mtime = doc.modified || 0;
    this.addTab(t);
    addRecent({ path, kind: "remote", connId: baseId(connId), connName });
    api.historyAdd(t.historyKey(), t.displayPath(), doc.text, "descargado", "").catch(() => {});
    return t;
  }

  private fillFromDoc(t: TextTab, doc: TextDoc) {
    t.encoding = doc.encoding;
    t.eol = doc.eol;
    t.lang = langFor(doc.path);
    t.readonly = !!doc.readonly;
    t.mtime = doc.modified || 0;
    if (t.lang.id === "markdown") t.mdMode = ["editor", "split", "preview"].includes(settings.mdView) ? settings.mdView : "split";
    t.state = this.makeState(doc.text, t);
    t.saved = t.state.doc;
    this.restoreColors(t).catch(() => {});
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
      // La fecha se mira ANTES de leer: si cambia entre medias, se vuelve a detectar.
      const st = await api.stat(t.source.path);
      const doc = await api.readText(t.source.path);
      const g = t.group;
      if (g && g.active === t && g.view) t.state = g.view.state;
      // Se ha escrito mientras se leía el disco: no se pisa, se avisa.
      if (!force && t.isDirty()) {
        t.externalChange = true;
        t.mtime = st.modified;
        if (g?.active === t) g.renderContent();
        return;
      }
      t.encoding = doc.encoding;
      t.eol = doc.eol;
      t.markFormatSaved();
      t.externalChange = false;
      t.deletedOutside = false;
      this.applyChanges(t, { from: 0, to: t.state.doc.length, insert: doc.text });
      t.saved = t.state.doc;
      if (t.twin) t.twin.saved = t.saved;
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
    if (this.checkingExternal) return;
    this.checkingExternal = true;
    try {
      await this.checkExternalNow();
    } finally {
      this.checkingExternal = false;
    }
  }
  private checkingExternal = false;

  private async checkExternalNow() {
    for (const t of this.allTabs()) {
      if (!(t instanceof TextTab) || t.source.kind !== "local" || !t.mtime || t.isTwin) continue;
      // Guardándose ahora mismo: la fecha nueva es la nuestra.
      if (this.saving.has(t)) continue;
      try {
        const st = await api.stat(t.source.path);
        if (this.saving.has(t)) continue;
        if (!st.exists) {
          // 1.5.3: avisar si el archivo se borró o se movió fuera.
          if (!t.deletedOutside) {
            t.deletedOutside = true;
            if (t.group?.active === t) t.group.renderContent();
          }
          continue;
        }
        if (t.deletedOutside) {
          t.deletedOutside = false;
          if (t.group?.active === t) t.group.renderContent();
        }
        if (st.modified === t.mtime) continue;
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

  /** Guardados en curso: de uno en uno por pestaña (dos Ctrl+S seguidos no se cruzan). */
  private saving = new Map<TextTab, Promise<boolean>>();

  async save(t: Tab | null = this.active, saveAs = false): Promise<boolean> {
    if (!(t instanceof TextTab)) return true;
    const prev = this.saving.get(t);
    const run = (prev ?? Promise.resolve(true)).catch(() => false).then(() => this.saveNow(t, saveAs, false, !!prev));
    this.saving.set(t, run);
    try {
      return await run;
    } finally {
      if (this.saving.get(t) === run) this.saving.delete(t);
    }
  }

  private async saveNow(t: TextTab, saveAs: boolean, force: boolean, queued = false): Promise<boolean> {
    if (t.group?.active === t && t.group.view) t.state = t.group.view.state;
    // Lo que se escribe en el disco es ESTE texto: lo que se teclee mientras se
    // guarda sigue contando como cambio sin guardar.
    let doc = t.state.doc;
    let text = doc.toString();
    // 1.5: formatear al guardar (JSON, YAML, XML, shell con shfmt, Python con ruff).
    if (settings.formatOnSave && !t.readonly && !saveAs && t.source.kind !== "untitled") {
      const f = await formatForSave(t, text);
      if (t.group?.active === t && t.group.view) t.state = t.group.view.state;
      // Si se ha seguido escribiendo mientras se formateaba, no se pisa.
      if (f !== null && f !== text && t.state.doc.eq(doc)) this.replaceContent(t, f);
      doc = t.state.doc;
      text = doc.toString();
    }
    // 1.5.3: Ctrl+S sin cambios no reescribe (ni vuelve a subir) el archivo.
    if (!saveAs && t.source.kind !== "untitled" && !t.isDirty() && !t.deletedOutside) {
      if (!queued) toast("No hay cambios que guardar");
      return true;
    }
    // 1.5.3: Windows-1252 no tiene →, ✓, emojis…: avisar antes de perderlos.
    if (t.encoding === "windows-1252") {
      const lost = lost1252(text);
      if (lost.length) {
        const r = await ask(
          "Hay caracteres que no caben en Windows-1252",
          `Estos caracteres se perderían al guardar: ${lost.slice(0, 12).join(" ")}${lost.length > 12 ? " …" : ""}`,
          [
            { label: "Cancelar", value: "cancel" },
            { label: "Guardar igualmente", value: "lossy" },
            { label: "Guardar en UTF-8", value: "utf8", primary: true },
          ],
          "cancel",
        );
        if (r === "cancel") return false;
        if (r === "utf8") {
          if (t.origEncoding === null) t.origEncoding = t.encoding;
          t.encoding = "utf-8";
        }
      }
    }
    // 1.5.3: «Guardar como» de un archivo del servidor: en el servidor o en este equipo.
    if (saveAs && t.source.kind === "remote") {
      const s = t.source;
      const where = await ask("Guardar como", `¿Dónde quieres guardar la copia de «${basename(s.path)}»?`, [
        { label: "Cancelar", value: "cancel" },
        { label: "En este equipo…", value: "local" },
        { label: `En ${s.connName}…`, value: "remote", primary: true },
      ], "cancel");
      if (where === "cancel") return false;
      if (where === "remote") {
        const { prompt } = await import("./ui");
        const dest = (await prompt("Guardar en el servidor", "Ruta completa en el servidor", s.path))?.trim();
        if (!dest || dest === s.path) return dest === s.path ? this.saveNow(t, false, false) : false;
        try {
          const st = await api.sftpStat(s.connId, dest);
          if (st.exists) {
            const ok = await ask("Ya existe", `«${dest}» ya existe en ${s.connName}. ¿Sustituirlo?`, [
              { label: "Cancelar", value: "no" }, { label: "Sustituir", value: "yes", primary: true }], "no");
            if (ok !== "yes") return false;
          }
          const m = await this.putRemote(t, s, dest, text);
          if (m === null) return false;
          t.mtime = m;
        } catch (e) {
          toast(errMsg(e), "error");
          return false;
        }
        const old = this.find(`remote:${s.connId}:${dest}`);
        if (old && old !== t) await this.closeTab(old, true);
        t.source = { kind: "remote", connId: s.connId, connName: s.connName, path: dest };
        t.lang = langFor(dest);
        this.reconfigure(t, langC.reconfigure(langExt(t.lang)));
        t.saved = doc;
        await api.historyAdd(t.historyKey(), t.displayPath(), text, "subido").catch(() => null);
        addRecent({ path: dest, kind: "remote", connId: s.connId, connName: s.connName });
        toast(`Guardado en ${s.connName}: ${dest}`);
        this.afterSave(t);
        return true;
      }
    }
    if (t.source.kind === "untitled" || saveAs) {
      const base = t.source.kind === "local" ? t.source.path : t.source.kind === "remote" ? basename(t.source.path) : t.source.name ? `${t.source.name.replace(/[\\/:*?"<>|]+/g, "_")}.txt` : "sin-titulo.txt";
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
      this.reconfigure(t, ideC.reconfigure(ideExt(t)));
      t.saved = doc;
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
        t.saved = doc;
        t.externalChange = false;
        api.historyAdd(t.historyKey(), t.source.path, text, "guardado").catch(() => {});
        this.afterSave(t);
        return true;
      } catch (e) {
        const r = await ask("No se ha guardado", `${errMsg(e)}\n\nTus cambios siguen en la pestaña.`, [
          { label: "Cerrar", value: false }, { label: "Guardar como…", value: true, primary: true }], false);
        return r ? this.saveNow(t, true, false) : false;
      }
    }
    // remoto: comprobar si cambió en el servidor, guardar copia y subir
    const s = t.source;
    try {
      // Un guardado anterior se quedó sin respuesta: si llegó, ese cambio es nuestro.
      const u = t.unconfirmed;
      if (u?.path === s.path) {
        t.mtime = (await api.sftpCheckSaved(s.connId, u.path, u.text, u.encoding, u.eol)) ?? t.mtime;
        t.unconfirmed = null;
      }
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
      const m = await this.putRemote(t, s, s.path, text);
      if (m === null) return false;
      t.mtime = m;
      t.saved = doc;
      await api.historyAdd(t.historyKey(), t.displayPath(), text, "subido").catch(() => null);
      toast(`Subido a ${s.connName}`);
      this.afterSave(t);
      return true;
    } catch (e) {
      if (errCode(e) === "not_connected" && !force) {
        // 1.5: se reconecta sola y vuelve a intentar guardar una vez.
        toast("La conexión se había cerrado: reconectando…");
        if (await app.remote.ensureConnected(s.connId)) return this.saveNow(t, false, true);
        toast("No se pudo reconectar. Guarda de nuevo cuando vuelva la conexión.", "error");
      } else if (errCode(e) === "not_connected") {
        toast("La conexión se cerró. Vuelve a conectar desde Archivos remotos y guarda de nuevo.", "error");
      } else toast(errMsg(e), "error");
      return false;
    }
  }

  /** 2.3.1: sube el texto sin arriesgar el archivo del servidor. Devuelve su
   *  fecha, o null si no se ha guardado allí por decisión de la persona. */
  private async putRemote(t: TextTab, s: { connId: string; connName: string }, path: string, text: string): Promise<number | null> {
    const key = `${s.connId}:${path}`;
    const overwrite = async () => {
      const r = await api.sftpOverwriteText(s.connId, path, text, t.encoding, t.eol);
      t.overwriteOk = key;
      toast(`Escrito encima. La versión anterior está en ${r.backup}`, "info", 6000);
      return r.modified;
    };
    if (t.overwriteOk === key) return overwrite();
    try {
      return await api.sftpWriteText(s.connId, path, text, t.encoding, t.eol);
    } catch (e) {
      if (errCode(e) === "unconfirmed") {
        t.unconfirmed = { path, text, encoding: t.encoding, eol: t.eol };
        toast(errMsg(e), "error", 6000);
        const m = (await app.remote.ensureConnected(s.connId)) ? await api.sftpCheckSaved(s.connId, path, text, t.encoding, t.eol).catch(() => undefined) : undefined;
        if (m === undefined) throw new Error("Resultado sin confirmar: no se ha podido volver a mirar en el servidor. Tus cambios siguen en la pestaña y se comprobará al guardar otra vez.");
        t.unconfirmed = null;
        if (m === null) throw new Error("Comprobado: el cambio no llegó a hacerse y el archivo del servidor no está a medias. Tus cambios siguen en la pestaña: guarda otra vez.");
        return m;
      }
      if (errCode(e) !== "unsafe_replace") throw e;
      const admin = canAdmin(s.connId);
      const r = await ask("Este archivo no se puede cambiar de forma segura", `${errMsg(e)}\n\nSi escribes encima y se corta la conexión, puede quedar a medias. Antes se guarda en este equipo una copia de lo que hay ahora. En esta pestaña no se volverá a preguntar.`, [
        { label: "Cancelar", value: "no" },
        { label: "Escribir encima", value: "over", danger: true },
        { label: "Guardar aquí…", value: "here", primary: !admin },
        ...(admin ? [{ label: "Guardar como administrador", value: "sudo", primary: true }] : []),
      ], "no");
      if (r === "sudo") {
        // Se queda abierta como administrador: las siguientes ya no preguntan.
        const a = await asAdmin(s.connId);
        if (!a) return null;
        s.connId = a;
        s.connName = app.remote.conns.find((c) => c.id === a)?.name || s.connName;
        t.group?.renderTabs();
        return await api.sftpWriteText(a, path, text, t.encoding, t.eol);
      }
      if (r === "over") return overwrite();
      if (r === "here") {
        const local = await saveDialog({ defaultPath: basename(path), title: "Guardar una copia en este equipo" });
        if (local) {
          await api.writeText(local, text, t.encoding, t.eol);
          toast(`Copia guardada en ${local}. El archivo del servidor no ha cambiado.`, "info", 6000);
        }
      }
      return null;
    }
  }

  private afterSave(t: TextTab) {
    t.markFormatSaved();
    t.deletedOutside = false;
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
    let n = 0;
    for (const t of this.allTabs()) {
      if (t instanceof TextTab && t.isTwin) continue;
      if (t.isDirty()) {
        if (!(await this.save(t))) return;
        n++;
      }
    }
    toast(n ? (n === 1 ? "1 archivo guardado" : `${n} archivos guardados`) : "No hay cambios que guardar");
  }

  /** 1.5.3: busca un texto en todas las pestañas de texto abiertas. */
  async searchOpenTabs() {
    const { prompt } = await import("./ui");
    const v = this.view;
    const sel = v ? v.state.sliceDoc(v.state.selection.main.from, v.state.selection.main.to) : "";
    const q = (await prompt("Buscar en las pestañas abiertas", "Texto a buscar", sel.includes("\n") ? "" : sel))?.trim();
    if (!q) return;
    const re = new RegExp(foldPattern(q), "iu"); // sin mirar mayúsculas ni tildes
    const hits: MenuItem[] = [];
    let total = 0;
    for (const t of this.allTabs()) {
      if (!(t instanceof TextTab) || t.isTwin) continue;
      const st = t.group?.active === t && t.group.view ? t.group.view.state : t.state;
      for (let n = 1; n <= st.doc.lines; n++) {
        const line = st.doc.line(n).text;
        if (!re.test(line)) continue;
        total++;
        if (hits.length < 40) {
          hits.push({ label: `${t.title()} · ${n}: ${line.trim().slice(0, 70)}`, action: () => { this.activate(t); this.goToLine(n, 1); } });
        }
      }
    }
    if (!total) return toast(`«${q}» no aparece en las pestañas abiertas`);
    contextMenu(window.innerWidth / 2 - 220, 90, [
      { title: true, label: `${total} ${total === 1 ? "línea" : "líneas"} con «${q}»${total > hits.length ? ` (se muestran ${hits.length})` : ""}` },
      ...hits,
    ]);
  }

  /** 1.5.3: quita el atributo de solo lectura de un archivo local. */
  async clearReadonly(t: TextTab) {
    if (t.source.kind !== "local") return;
    try {
      await api.clearReadonly(t.source.path);
      t.readonly = false;
      this.reconfigure(t, roC.reconfigure([EditorState.readOnly.of(false), EditorView.editable.of(true)]));
      t.group?.renderContent();
      this.changed();
      toast("Ya se puede modificar");
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  /** 1.5.3: recargar a mano desde el disco o desde el servidor (descarta cambios propios tras preguntar). */
  async reloadManual(t: TextTab) {
    if (t.isDirty()) {
      const r = await ask("¿Recargar?", `Tienes cambios sin guardar en «${t.title()}». Si recargas, se pierden.`, [
        { label: "Cancelar", value: "no" }, { label: "Recargar", value: "yes", primary: true }], "no");
      if (r !== "yes") return;
    }
    if (t.source.kind === "local") return this.reload(t, true);
    if (t.source.kind !== "remote") return;
    const s = t.source;
    try {
      const doc = await api.sftpReadText(s.connId, s.path);
      const g = t.group;
      if (g && g.active === t && g.view) t.state = g.view.state;
      t.encoding = doc.encoding;
      t.eol = doc.eol;
      t.readonly = !!doc.readonly;
      t.markFormatSaved();
      this.applyChanges(t, { from: 0, to: t.state.doc.length, insert: doc.text });
      t.saved = t.state.doc;
      t.mtime = doc.modified || 0;
      this.reconfigure(t, roC.reconfigure([EditorState.readOnly.of(t.readonly), EditorView.editable.of(!t.readonly)]));
      g?.renderTabs();
      g?.renderContent();
      this.changed();
      toast(`Recargado desde ${s.connName}`);
    } catch (e) {
      toast(errMsg(e), "error");
    }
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
    // 2.2: «Deshacer» durante 5 s (sesiones y archivos), salvo al cerrar varias a la vez.
    const undoSession = t.sessionRef();
    const undoRef = undoSession ? null : t.ref();
    const g = t.group!;
    const i = g.tabs.indexOf(t);
    if (i < 0) return true;
    const lane = tiraDe(t);
    g.tabs.splice(i, 1);
    if (t instanceof TextTab && !t.isTwin) ideClose(t).catch(() => {});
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
      // La de al lado de su mismo cliente; si era la última, la última que se vio.
      const near = [...g.tabs.slice(i), ...g.tabs.slice(0, i).reverse()].filter((x) => tiraDe(x) === lane);
      g.active = near[0] || this.lastUsed(g.tabs);
    }
    t.group = null;
    if (g.tabs.length === 0 && this.groups.length > 1) {
      this.removeGroup(g);
    } else {
      g.renderTabs();
      g.renderContent();
      if (g.active instanceof TextTab) setTimeout(() => g.view?.focus(), 0);
    }
    if (this.isEmpty()) {
      this.home = false;
      this.showWelcome();
    }
    this.changed();
    // 2.2: última pestaña del cliente cerrada → borrador de informe.
    const conn = t.tabConn();
    // Con «force» (sacar a otra ventana, pruebas, sustituir) no hay avisos.
    const quiet = force;
    const ended = conn ? noteClose(conn, this.allTabs().map((x) => x.tabConn()).filter((c): c is NonNullable<typeof c> => !!c)) : null;
    const visit = quiet ? null : ended;
    const report: [string, () => void] | null = visit ? ["Informe", () => openReport(visit)] : null;
    if (visit && this.bulkClosing) this.bulkVisits.push(visit);
    if (!quiet && !this.bulkClosing && (undoSession || undoRef)) {
      const undo: [string, () => void] = ["Deshacer", async () => {
        if (undoSession) (await import("./detach")).openRef(undoSession).catch((e) => toast(errMsg(e), "error"));
        else if (undoRef) {
          this.closed = this.closed.filter((x) => !(x.path === undoRef.path && x.kind === undoRef.kind && x.connId === undoRef.connId));
          await this.reopen(undoRef);
        }
      }];
      toast(visit ? `Cerrada «${t.title()}» · fin de la sesión con ${visit.client}` : `Cerrada «${t.title()}»`, "info", visit ? 9000 : 5000, report ? [undo, report] : undo);
    } else if (report && !this.bulkClosing) {
      toast(`Fin de la sesión con ${visit!.client}`, "info", 9000, report);
    }
    return true;
  }

  private bulkClosing = false;
  private bulkVisits: Visit[] = [];

  async closeAll(except?: Tab, includePinned = false): Promise<boolean> {
    return this.closeMany(this.allTabs().filter((t) => t !== except && (!t.pinned || includePinned)));
  }

  /** Cierra varias, de una en una (cada una puede preguntar). */
  async closeMany(tabs: Tab[]): Promise<boolean> {
    this.bulkClosing = true;
    try {
      for (const t of tabs) {
        if (!t.group) continue;
        if (!(await this.closeTab(t))) return false;
      }
      return true;
    } finally {
      this.bulkClosing = false;
      for (const v of this.bulkVisits.splice(0)) toast(`Fin de la sesión con ${v.client}`, "info", 9000, ["Informe", () => openReport(v)]);
    }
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

  /** 1.9: pestaña soltada en un lado de la pantalla: ese lado de la vista dividida. */
  splitTo(t: Tab, side: "left" | "right") {
    if (this.groups.length === 1) {
      if (t.group!.tabs.length < 2) return;
      this.splitWith(t);
      if (side === "left") {
        this.groups.reverse();
        this.layoutGroups();
        this.groups.forEach((g) => g.renderTabs());
      }
      return;
    }
    const to = side === "left" ? this.groups[0] : this.groups[this.groups.length - 1];
    if (t.group !== to) this.moveTab(t, to);
    this.changed();
    document.dispatchEvent(new Event("drakode-view-change"));
  }

  /** Zonas para soltar una pestaña a un lado (se ven solo mientras se arrastra). */
  private installSplitZones() {
    const left = h("div.zone.left", null, "Soltar a la izquierda");
    const right = h("div.zone.right", null, "Soltar a la derecha");
    // Para sacarla a otra ventana sin salir de esta (p. ej. maximizada con un solo monitor).
    const win = h("div.zone.win");
    const zones = h("div.split-zones", null, left, right, win);
    let dragging = 0;
    const hide = () => {
      dragging = 0;
      zones.classList.remove("show");
      left.classList.remove("hot");
      right.classList.remove("hot");
      win.classList.remove("hot");
    };
    document.addEventListener("dragstart", (e) => {
      if (!e.dataTransfer?.types.includes("text/drakode-tab")) return;
      dragging = Number(e.dataTransfer.getData("text/drakode-tab")) || -1;
      if (!zones.isConnected) this.el.appendChild(zones);
      const moved = this.allTabs().find((x) => x.id === dragging);
      const alone = document.body.classList.contains("detached") && this.allTabs().length < 2;
      zones.classList.toggle("can-win", !!moved && !alone && (!!moved.sessionRef() || !!moved.ref()));
      // Las webs (navegador nativo) taparían las zonas: se apartan mientras tanto.
      setTimeout(() => zones.classList.add("show"), 0);
    });
    document.addEventListener("dragend", hide);
    for (const [z, side] of [[left, "left"], [right, "right"], [win, "win"]] as const) {
      z.addEventListener("dragover", (e) => {
        if (!dragging) return;
        e.preventDefault();
        z.classList.add("hot");
      });
      z.addEventListener("dragleave", () => z.classList.remove("hot"));
      z.addEventListener("drop", (e) => {
        e.preventDefault();
        const id = Number(e.dataTransfer?.getData("text/drakode-tab"));
        hide();
        const t = this.allTabs().find((x) => x.id === id);
        if (!t) return;
        if (side === "win") import("./detach").then((m) => m.detachTab(t));
        else this.splitTo(t, side);
      });
    }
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
    g.tabbar.remove();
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

  /** Cliente de una pestaña (carpeta raíz de su conexión), o "" si no tiene. */
  clientOf(t: Tab): string {
    return delanteDe(t).cliente;
  }

  /**
   * 1.8: Ctrl+Tab salta entre las pestañas del MISMO cliente (en cualquier
   * lado). Si la pestaña no es de un cliente, o es la única, como siempre.
   * Ctrl+AvPág / Ctrl+RePág recorren todas.
   */
  cycleTab(dir: 1 | -1, all = false) {
    // 2.5: con miniaturas mientras se mantiene Ctrl; se entra al soltar.
    if (!all) return stepTab(dir);
    const g = this.focused;
    if (!g.active || g.tabs.length < 2) return;
    const i = g.tabs.indexOf(g.active);
    this.activate(g.tabs[(i + dir + g.tabs.length) % g.tabs.length]);
  }

  tabMenu(t: Tab, x: number, y: number) {
    // 2.1: arriba, lo propio de la sesión (SSH: archivos y túneles).
    const top = (t as { tabMenuTop?: () => MenuItem[] }).tabMenuTop?.() || [];
    const items: MenuItem[] = [
      ...top,
      ...(top.length ? [{ separator: true, label: "" }] : []),
      { label: t.pinned ? "Desfijar" : "Fijar (se recupera al abrir Drakode)", action: () => this.setPinned(t, !t.pinned) },
      ...TAB_COLORS.map(([c, name]) => ({ label: `${t.tagColor === c ? "✓ " : "   "}${c ? "Color: " + name : name}`, swatch: c || undefined, action: () => this.setTagColor(t, c) })),
      { separator: true, label: "" },
      { label: "Cerrar", key: "Ctrl+W", action: () => this.closeTab(t) },
      { label: "Cerrar las demás", action: () => this.closeAll(t) },
      { label: "Cerrar todas (menos las fijadas)", action: () => this.closeAll() },
      { label: "Reabrir la última cerrada", key: "Ctrl+Mayús+T", action: () => this.reopenLast() },
      { label: "Guardar todo", key: "Ctrl+Alt+S", action: () => this.saveAll() },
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
      items.push({ label: "Copiar ruta", action: () => writeClip(t.source.kind === "untitled" ? "" : t.source.path) });
      items.push({ label: t.source.kind === "remote" ? "Recargar desde el servidor" : "Recargar desde el disco", action: () => this.reloadManual(t) });
      items.push({ label: "Comparar con…", key: "Ctrl+D", action: () => import("./compare").then((m) => m.compareMenu(t, x, y)) });
      items.push({ label: "Historial local", key: "Ctrl+Mayús+H", action: () => this.toggleHistory(t) });
      if (t.source.kind === "local") items.push({ label: "Mostrar en el explorador", action: () => app.sidebar.reveal(t.source.kind === "local" ? t.source.path : "") });
    }
    // 1.5.4: opciones propias de la pestaña (p. ej. PowerShell como administrador).
    // 1.7: sacar a otra ventana y reconectar todo un cliente.
    if (t.sessionRef() || t.ref()) {
      items.push({ separator: true, label: "" });
      items.push({ label: "Sacar a otra ventana", action: () => import("./detach").then((m) => m.detachTab(t)) });
      if (document.body.classList.contains("detached")) items.push({ label: "Devolver a la ventana principal", action: () => import("./detach").then((m) => m.moveToWindow(t, "main")) });
    }
    const conn = t.tabConn();
    const client = (conn?.group || "").split("/")[0].trim();
    if (client) items.push({ label: `Reconectar las pestañas de ${client}`, action: () => this.reconnectClient(client) });
    const extra = (t as { tabMenuExtra?: () => MenuItem[] }).tabMenuExtra?.() || [];
    if (extra.length) items.push({ separator: true, label: "" }, ...extra);
    contextMenu(x, y, items);
  }

  /** 1.7: reconecta de golpe todas las pestañas caídas de un cliente (p. ej. tras volver la VPN). */
  async reconnectClient(client: string) {
    const tabs = this.allTabs().filter((t) => this.clientOf(t) === client);
    if (!tabs.length) return toast(`No hay pestañas de ${client}`);
    // Primero las sesiones SSH (las demás pueden ir por ellas).
    const ssh = new Set(tabs.map((t) => t.tabConn()).filter((c) => c && (c.protocol || "ssh") === "ssh").map((c) => c!.id));
    for (const id of ssh) {
      if (app.remote.connected.has(id)) {
        const ok = await api.sftpConnect(id).then(() => true).catch(() => false);
        if (!ok) await app.remote.disconnect(id);
      }
    }
    let n = 0;
    for (const t of tabs) {
      if (t.live() === false) n++;
      t.reconnect();
    }
    toast(n ? `Reconectando ${n} ${n === 1 ? "pestaña" : "pestañas"} de ${client}…` : `Las pestañas de ${client} ya estaban conectadas`);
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
    // En un .md con solo la vista previa se busca en el texto: hay que verlo.
    if (g.active.lang.id === "markdown" && g.active.mdMode === "preview") this.setMdMode("split");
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

  setMdMode(mode: MdMode, remember = false) {
    const t = this.active;
    if (!(t instanceof TextTab) || t.lang.id !== "markdown") return;
    if (remember && mode !== settings.mdView) update({ mdView: mode });
    if (t.mdMode === mode) return;
    const g = t.group!;
    const line = g.mdTop();
    t.mdMode = mode;
    g.renderContent();
    g.mdScrollTo(line);
    this.changed();
  }

  /** 2.5: el historial de un archivo, si no está ya abierto. */
  showHistory(t: Tab) {
    if (t instanceof TextTab && !t.historyOpen) this.toggleHistory(t);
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
    return renderBreadcrumbs(t);
  }

  // ----- bienvenida -----

  showWelcome() {
    if (!this.welcome) return;
    this.el.style.display = "none";
    this.welcome.style.display = "";
    document.dispatchEvent(new Event("drakode-home"));
  }

  hideWelcome() {
    if (!this.welcome) return;
    this.welcome.style.display = "none";
    this.el.style.display = "";
  }

  // ----- barra de estado -----

  renderStatus() {
    const sb = this.statusbar;
    const t = this.active;
    if (!(t instanceof TextTab)) return paintStatus(sb, t);
    clear(sb);
    const items: StatusItem[] = [];
    const path = t.displayPath();
    const st = this.focused.view?.state === t.state ? t.state : t.state;
    const sel = st.selection.main;
    const line = st.doc.lineAt(sel.head);
    const selLen = Math.abs(sel.to - sel.from);
    items.push({ text: `Ln ${fmtNum(line.number)}, Col ${sel.head - line.from + 1}${selLen ? ` (${fmtNum(selLen)} sel.)` : ""}`, tip: "Ir a la línea (Ctrl+G)", onClick: () => this.askGoToLine() });
    const marked = markedCount(st);
    if (marked) items.push({ text: `${fmtNum(marked)} ${marked === 1 ? "marcada" : "marcadas"}`, tip: "Líneas marcadas con color: ver solo esas (Ctrl+9)", onClick: (e) => { if (this.view) contextMenu(e.clientX, e.clientY - 200, colorMenus(this.view)[2].items!); } });
    if (t.lang.id === "markdown") items.push({ text: `${fmtNum(wordCount(st.doc.toString()))} palabras` });
    else items.push({ text: settings.insertSpaces ? `Espacios: ${settings.tabSize}` : `Tabulación: ${settings.tabSize}`, tip: "Sangría", onClick: (e) => this.indentMenu(e) });
    items.push({ text: ENCODING_LABEL[t.encoding], tip: "Codificación al guardar", onClick: (e) => this.encodingMenu(t, e) });
    items.push({ text: t.eol, tip: "Final de línea: clic para cambiar", onClick: () => {
      if (t.origEol === null) t.origEol = t.eol;
      t.eol = t.eol === "CRLF" ? "LF" : "CRLF";
      if (settings.showEol) this.applySettings();
      // 1.5.3: queda «sin guardar» solo si es distinto de lo guardado (volver atrás lo limpia).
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
        if (t.origEncoding === null) t.origEncoding = t.encoding;
        t.encoding = enc;
        t.group?.renderTabs();
        this.changed();
        toast(`Se guardará como ${ENCODING_LABEL[enc]}`);
      } });
    }
    // 2.1: volver a leer el archivo con otra codificación (arregla tildes rotas).
    if (t.source.kind !== "untitled") {
      items.push({ separator: true, label: "" }, { title: true, label: "Volver a abrir con" });
      for (const enc of ["utf-8", "windows-1252", "utf-16le", "utf-16be"] as Encoding[]) {
        items.push({ label: `Volver a abrir con ${ENCODING_LABEL[enc]}`, action: () => this.reopenWith(t, enc) });
      }
    }
    contextMenu(e.clientX, e.clientY - 300, items);
  }

  /** 2.1: relee el archivo (local o del servidor) forzando una codificación. */
  async reopenWith(t: TextTab, enc: Encoding) {
    if (t.isDirty()) {
      const r = await ask("¿Volver a abrir?", `Tienes cambios sin guardar en «${t.title()}». Si lo vuelves a abrir, se pierden.`, [
        { label: "Cancelar", value: "no" }, { label: "Volver a abrir", value: "yes", primary: true }], "no");
      if (r !== "yes") return;
    }
    try {
      const s = t.source;
      const doc = s.kind === "local" ? await api.readText(s.path, enc) : s.kind === "remote" ? await api.sftpReadText(s.connId, s.path, enc) : null;
      if (!doc) return;
      const g = t.group;
      if (g && g.active === t && g.view) t.state = g.view.state;
      t.encoding = doc.encoding;
      t.eol = doc.eol;
      t.markFormatSaved();
      this.applyChanges(t, { from: 0, to: t.state.doc.length, insert: doc.text });
      t.saved = t.state.doc;
      g?.renderTabs();
      g?.renderContent();
      this.changed();
      toast(`Abierto como ${ENCODING_LABEL[enc]}`);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  private languageMenu(t: TextTab, e: MouseEvent) {
    const item = (l: Lang): MenuItem => ({ label: (l.id === t.lang.id ? "✓ " : "   ") + l.label, action: () => this.setLanguage(t, l) });
    // 2.1: los habituales a la vista y el resto (unos 80) en submenús por letra.
    const common = LANGS.slice(0, LANGS.findIndex((l) => l.id === "batch") + 1).filter((l) => l.id !== "log");
    const rest = LANGS.filter((l) => !common.includes(l) && l.id !== "log").sort((a, b) => a.label.localeCompare(b.label, "es"));
    const ranges: [string, RegExp][] = [["A – C", /^[a-c]/i], ["D – J", /^[d-j]/i], ["K – P", /^[k-p]/i], ["Q – Z", /^[q-z]/i]];
    const more: MenuItem[] = ranges.map(([name, re]) => ({ label: name, items: rest.filter((l) => re.test(l.label)).map(item) }));
    const items: MenuItem[] = [...common.sort((a, b) => a.label.localeCompare(b.label, "es")).map(item), { separator: true, label: "" }, ...more];
    contextMenu(e.clientX, e.clientY - 420, items);
  }
}

/** 1.5.3: caracteres que no existen en Windows-1252 (se perderían al guardar). */
const CP1252_EXTRA = new Set("€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ");
export function lost1252(text: string): string[] {
  const out = new Set<string>();
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (c < 0x80 || (c >= 0xa0 && c <= 0xff) || CP1252_EXTRA.has(ch)) continue;
    out.add(ch);
    if (out.size > 40) break;
  }
  return [...out];
}

/** Registros: se abren en el visor de solo lectura. */
export function looksLikeLog(path: string): boolean {
  const name = basename(path).toLowerCase();
  if (/\.log(\.\d+)?(\.gz)?$/.test(name)) return true;
  if (/^(messages|localmessages|syslog|kern\.log|auth\.log|secure|maillog)(\.\d+|-\d+)?$/.test(name)) return true;
  if (/^\/var\/log\//.test(path) && !/\.(conf|cfg|xml|json|ya?ml)$/.test(name)) return true;
  return false;
}
