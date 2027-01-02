// Barra lateral: explorador de la carpeta local o de la carpeta del servidor.
import { writeClip } from "./clip";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api, Conn, Entry } from "./api";
import { app } from "./app";
import { refreshChrome } from "./chrome";
import { I } from "./icons";
import { addRecent, extra, recents, removeRecent, settings, update } from "./settings";
import { confirm, contextMenu, iconButton, MenuItem, prompt, toast } from "./ui";
import { basename, clear, dirname, errMsg, fmtSize, h, joinLocal, joinRemote, remoteParent, svg } from "./util";
import type { Tab } from "./tabs";
import { looksLikeLog } from "./workspace";
import { commands } from "./commands";
import { fileIcon, folderIcon } from "./fileicon";
import type { FolderSearchPanel } from "./foldersearch";
import { displayName } from "./names";
import { clientName, shortName } from "./route";
import { chip, sideHead } from "./sidehead";
import { pieces, treeWords } from "./treefind";

type Root =
  | { kind: "none" }
  | { kind: "local"; path: string }
  | { kind: "remote"; connId: string; connName: string; path: string };

/** «search» es Archivos buscando por contenido. */
export type SideView = "files" | "search" | "snippets" | "conns";

/** Un panel de la barra lateral que no es el explorador. */
export interface SidePanel {
  el: HTMLElement;
  onShow(): void;
}

type Node_ = globalThis.Node;
interface Node {
  entry: Entry;
  children: Node[] | null;
  open: boolean;
  depth: number;
}

export class Sidebar {
  el: HTMLElement;
  private head: HTMLElement;
  private sub: HTMLElement;
  private filterInput: HTMLInputElement;
  private tree: HTMLElement;
  root: Root = { kind: "none" };
  private nodes: Node[] = [];
  private selected = "";
  private compareMark: { path: string; remote: boolean; connId?: string } | null = null;
  view: SideView = "conns";
  private switcher: HTMLElement;
  private explorerEl: HTMLElement;
  private paneHost: HTMLElement;
  private panels = new Map<SideView, SidePanel>();

  /** Archivos: se busca por nombre o por contenido con el mismo campo. */
  private byContent = false;
  private content: FolderSearchPanel | null = null;
  private chips = h("div.side-chips", { role: "group", "aria-label": "Buscar por" });
  private searchTimer = 0;
  /**
   * Con una sesión SSH delante, Archivos enseña su carpeta. Aquí se guarda lo
   * que había abierto (la carpeta del PC), para volver a ello al cambiar de pestaña.
   */
  private own: { root: Root; nodes: Node[] } | null = null;
  /** Equipo y carpeta que ya se han enseñado: hasta que cambien, manda lo que se navegue a mano. */
  private seen = "";
  /** No se ha podido leer la carpeta del equipo. */
  private trouble = "";

  constructor() {
    this.head = h("div.side-head");
    this.sub = h("div.side-sub");
    this.filterInput = h("input.side-filter", { placeholder: "Buscar en estos archivos", "aria-label": "Buscar en estos archivos", spellcheck: false }) as HTMLInputElement;
    this.filterInput.addEventListener("input", () => {
      this.renderChips();
      if (!this.byContent) return this.renderTree();
      clearTimeout(this.searchTimer);
      this.searchTimer = window.setTimeout(() => this.content?.search(), 450);
    });
    this.filterInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && this.byContent) this.content?.search();
      if (e.key !== "Escape") return;
      e.preventDefault();
      this.filterInput.value = "";
      this.searchBy(false).catch(() => {});
    });
    this.tree = h("nav.tree", { "aria-label": "Explorador" });
    this.tree.addEventListener("contextmenu", (e) => {
      if (e.target === this.tree) {
        e.preventDefault();
        this.folderMenu(null, e.clientX, e.clientY);
      }
    });
    this.explorerEl = h("div.side-pane.files-pane", null,
      h("div.side-top", null, sideHead(this.filterInput, "Nuevo, abrir…", (x, y) => this.plusMenu(x, y)), this.chips),
      this.head, this.sub, this.tree);
    document.addEventListener("drakode-tab", () => this.followSession());
    // El «cd» de la terminal también se sigue, solo mientras se está viendo.
    window.setInterval(() => { if (this.own) this.followSession(); }, 2000);
    // Barra de actividad: una columna estrecha de iconos que siempre se ve.
    this.switcher = h("nav.activity", { role: "tablist", "aria-label": "Paneles", "aria-orientation": "vertical" });
    this.paneHost = h("div.side-host", null, this.explorerEl);
    this.el = h("aside.sidebar", null, this.switcher, h("div.side-main", null, this.paneHost, this.grip()));
    this.bindPeek();
    this.renderSwitcher();
    this.render();
  }

  /** El borde del árbol: se arrastra entre 200 y 560 px; doble clic, el ancho de fábrica. */
  private grip(): HTMLElement {
    const root = document.documentElement.style;
    const width = () => this.el.querySelector<HTMLElement>(".side-main")!.offsetWidth;
    const put = (w: number) => {
      const px = Math.round(Math.max(200, Math.min(560, w, innerWidth * 0.45)));
      root.setProperty("--lado", `${px}px`);
      return px;
    };
    const factory = () => { root.removeProperty("--lado"); update({ sideWidth: undefined }); };
    if (settings.sideWidth) root.setProperty("--lado", `${Math.max(200, Math.min(560, settings.sideWidth))}px`);
    const el: HTMLElement = h("div.side-borde", {
      role: "separator", tabindex: "0", "aria-orientation": "vertical", "aria-label": "Ancho del panel", "data-tip": "Arrastra para cambiar el ancho. Doble clic: el de fábrica",
      ondblclick: factory,
      onkeydown: (e: KeyboardEvent) => {
        const d = e.key === "ArrowLeft" ? -16 : e.key === "ArrowRight" ? 16 : 0;
        if (!d) return;
        e.preventDefault();
        update({ sideWidth: put(width() + d) });
      },
      onpointerdown: (e: PointerEvent) => {
        if (e.button) return;
        e.preventDefault();
        const from = e.clientX;
        const was = width();
        let now = 0;
        el.setPointerCapture(e.pointerId);
        el.classList.add("dragging");
        el.onpointermove = (m) => { if (Math.abs(m.clientX - from) > 2) now = put(was + m.clientX - from); };
        el.onpointerup = el.onpointercancel = () => {
          el.onpointermove = el.onpointerup = el.onpointercancel = null;
          el.classList.remove("dragging");
          if (now) update({ sideWidth: now });
        };
      },
    });
    return el;
  }

  // ----- 2.4: con una sesión delante el árbol se aparta y vuelve por el borde -----

  /** Con una sesión delante y sin fijar: el árbol no ocupa sitio. */
  private away = false;
  private peekTimer = 0;
  private bindPeek() {
    const main = this.el.querySelector(".side-main") as HTMLElement;
    const later = (fn: () => void, ms: number) => {
      clearTimeout(this.peekTimer);
      this.peekTimer = window.setTimeout(fn, ms);
    };
    this.switcher.addEventListener("pointermove", (e) => {
      if (!this.hiddenNow() || this.el.classList.contains("peek")) return;
      const onView = !!(e.target as HTMLElement).closest(".act[role=tab]");
      if (e.clientX < 6 || onView) later(() => this.peek(true), e.clientX < 6 ? 80 : 280);
      else clearTimeout(this.peekTimer);
    });
    this.el.addEventListener("pointerleave", () => later(() => this.peekEnd(), 380));
    main.addEventListener("pointerenter", () => clearTimeout(this.peekTimer));
    this.switcher.addEventListener("pointerenter", () => { if (this.el.classList.contains("peek")) clearTimeout(this.peekTimer); });
    document.addEventListener("pointerdown", (e) => {
      if (this.el.classList.contains("peek") && !this.el.contains(e.target as Node_) && !(e.target as HTMLElement).closest(".ctx,.scrim,.conn-card,.isl")) this.peek(false);
    }, true);
  }
  private peekEnd() {
    // Con un menú, un diálogo o un campo suyo en uso no se va.
    if (document.querySelector(".ctx") || this.el.querySelector(".side-main input:focus") || this.el.matches(":hover")) return;
    this.peek(false);
  }
  hiddenNow(): boolean {
    return !settings.sidebar || this.away;
  }
  peek(on: boolean) {
    clearTimeout(this.peekTimer);
    on = on && this.hiddenNow();
    if (this.el.classList.contains("peek") === on) return;
    this.el.classList.toggle("peek", on);
    // Una web se dibuja encima de todo: con ella delante el árbol empuja en vez de tapar.
    this.el.classList.toggle("dock", on && app.ws.active?.connKindOf?.() === "web");
    this.renderSwitcher();
    if (on && this.view === "conns") this.connsChanged();
    if (on) this.followSession();
  }
  /** Lo llama la barra de arriba con cada cambio de pestaña. */
  sync() {
    const k = app.ws?.active?.connKindOf?.();
    const away = settings.treeAuto !== false && (k === "ssh" || k === "rdp" || k === "web") && app.ws.active!.live() !== null;
    if (away !== this.away) {
      this.away = away;
      this.el.classList.remove("peek", "dock");
      this.setVisible(settings.sidebar);
    }
  }
  /** Fija el árbol o deja que se esconda al conectar. */
  pin(on: boolean) {
    update({ treeAuto: !on, ...(on ? { sidebar: true } : {}) });
    this.sync();
    this.setVisible(settings.sidebar);
    this.connsChanged();
  }

  private tunnels = { on: 0, bad: 0 };
  setTunnels(n: { on: number; bad: number }) {
    if (n.on === this.tunnels.on && n.bad === this.tunnels.bad) return;
    this.tunnels = n;
    this.renderSwitcher();
  }

  private renderSwitcher() {
    clear(this.switcher);
    // 1.6 (opción A): conexiones primero; clic en el icono activo esconde el panel (Ctrl+B).
    const views: [SideView, string, string, string][] = [
      ["conns", I.servers, "Conexiones (clic otra vez: esconder)", "Ctrl+B"],
      ["files", I.openFile, "Archivos y buscar en ellos", "Ctrl+Mayús+E"],
      ["snippets", I.snippet, "Fragmentos y plantillas", "Ctrl+Mayús+I"],
    ];
    for (const [v, icon, label, key] of views) {
      const on = this.view === v && (!this.hiddenNow() || this.el.classList.contains("peek"));
      const b = iconButton(icon, label, key, () => this.activityClick(v), "act");
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", String(on));
      b.setAttribute("aria-pressed", String(on));
      if (this.view === v) b.classList.add("current");
      this.switcher.appendChild(b);
    }
    // Abren una pestaña, no un panel: van aparte.
    const { on, bad } = this.tunnels;
    const tun = iconButton(I.tunnel, bad ? `Túneles: ${bad} no ${bad === 1 ? "llega" : "llegan"}` : on ? `Túneles: ${on} ${on === 1 ? "encendido" : "encendidos"}` : "Túneles", null, () => import("./tunnelspanel").then((m) => m.openTunnels()), "act");
    if (on || bad) tun.appendChild(h(`i.act-dot${bad ? ".bad" : ""}`));
    this.switcher.append(h("div.act-gap"), tun, iconButton(I.trace, "Analizar una traza SIP…", null, () => import("./trazas").then((m) => m.pickTrace()), "act"));
    this.switcher.appendChild(h("div.act-spacer"));
    this.switcher.appendChild(iconButton(I.settings, "Ajustes", "Ctrl+,", () => import("./settingsview").then((m) => m.openSettings()), "act"));
  }

  /** Clic en un icono de la barra de actividad: abre esa sección, o pliega si ya estaba abierta. */
  private activityClick(v: SideView) {
    const peeking = this.el.classList.contains("peek");
    if (this.hiddenNow() && settings.sidebar) {
      if (peeking && this.view === v) return this.peek(false);
      this.setView(v);
      this.peek(true);
    } else if (settings.sidebar && this.view === v) this.toggle();
    else this.setView(v);
  }

  /** Pliega o despliega el panel (la barra de iconos se queda). */
  toggle() {
    // Escondido por la sesión: Ctrl+B lo deja fijo.
    if (settings.sidebar && this.away) return this.pin(true);
    update({ sidebar: !settings.sidebar });
    this.setVisible(settings.sidebar);
  }

  /** Cambia de panel (explorador, buscar, fragmentos, conexiones). */
  async setView(v: SideView, show = true) {
    if (!settings.sidebar && show) {
      update({ sidebar: true });
      this.setVisible(true);
    }
    if (show && this.away) this.peek(true);
    const find = v === "search";
    if (find) v = "files";
    this.view = v;
    if (settings.sideView !== v) update({ sideView: v });
    if (v === "files") {
      clear(this.paneHost);
      this.paneHost.appendChild(this.explorerEl);
      this.followSession();
      if (find && show) await this.searchBy(true);
    } else {
      let p = this.panels.get(v);
      if (!p) {
        if (v === "snippets") p = new (await import("./snippets")).SnippetsPanel();
        else p = new (await import("./connections")).ConnPanel();
        // Si se pidió dos veces mientras se cargaba, vale la primera.
        p = this.panels.get(v) || p;
        this.panels.set(v, p);
        if (this.view !== v) return;
      }
      clear(this.paneHost);
      this.paneHost.appendChild(p.el);
      p.onShow();
    }
    this.renderSwitcher();
  }

  connsChanged() {
    const p = this.panels.get("conns");
    if (p && this.view === "conns") p.onShow();
    document.dispatchEvent(new Event("drakode-conns"));
  }

  /** Soltar archivos del Explorador encima del árbol de una carpeta del servidor: súbelos ahí. */
  dropTarget(el: Element | null): { connId: string; dir: string } | null {
    const r = this.root;
    if (!el || r.kind !== "remote" || (this.el.classList.contains("collapsed") && !this.el.classList.contains("peek")) || this.view !== "files") return null;
    if (!this.tree.contains(el) && !this.head.contains(el) && !this.sub.contains(el)) return null;
    const row = el.closest("[data-path]") as HTMLElement | null;
    let dir = r.path;
    if (row) {
      const p = row.dataset.path || "";
      dir = row.dataset.dir ? p : remoteParent(p);
    }
    return { connId: r.connId, dir };
  }

  /** Tras subir, refresca el árbol si es esa conexión. */
  afterUpload(connId: string) {
    if (this.root.kind === "remote" && this.root.connId === connId) setTimeout(() => this.refresh(), 1500);
  }

  /** La carpeta abierta de este PC, aunque ahora se vea la de un equipo. */
  localRoot(): string | null {
    const r = this.own ? this.own.root : this.root;
    return r.kind === "local" ? r.path : null;
  }

  // ----- buscar: por nombre o por contenido -----

  private async searchBy(content: boolean) {
    if (content && !this.content) {
      const m = await import("./foldersearch");
      this.content ||= new m.FolderSearchPanel(this.filterInput);
      this.explorerEl.appendChild(this.content.el);
    }
    this.byContent = content;
    this.explorerEl.classList.toggle("by-content", content);
    this.renderChips();
    if (content) this.content!.onShow();
    else this.renderTree();
    if (content) {
      this.filterInput.focus();
      this.filterInput.select();
    }
  }

  private renderChips() {
    clear(this.chips);
    const c = this.byContent ? this.content : null;
    this.chips.classList.toggle("on", this.byContent || !!this.filterInput.value);
    const flip = (k: "opts" | "repl") => { c?.toggle(k); this.renderChips(); };
    this.chips.append(
      chip("Nombre", !c, () => { this.searchBy(false); this.filterInput.focus(); }),
      chip("Contenido", !!c, () => this.searchBy(true), "Dentro de los archivos (Ctrl+Mayús+F)"));
    if (c) this.chips.append(h("span.grow"), chip("Opciones", c.show.opts || c.tuned(), () => flip("opts")), chip("Reemplazar", c.show.repl, () => flip("repl")));
  }

  private plusMenu(x: number, y: number) {
    const open = this.root.kind !== "none";
    contextMenu(x, y, [
      ...(open ? [
        { label: "Nuevo archivo…", action: () => this.newEntry(null, false) },
        { label: "Nueva carpeta…", action: () => this.newEntry(null, true) },
        { label: "Plegar todas las carpetas", action: () => this.collapseAll() },
        { separator: true, label: "" },
      ] : []),
      { label: "Abrir archivo…", key: "Ctrl+O", action: () => commands.openFile() },
      { label: "Abrir carpeta de este PC…", key: "Ctrl+Mayús+O", action: () => this.pickFolder() },
    ]);
  }

  // ----- la carpeta del equipo que hay delante -----

  /** La sesión SSH de delante y su carpeta, si está abierta. */
  private front(): { conn: Conn; dir: string; still: boolean } | null {
    if (!app.ready) return null;
    const t = app.ws.active as (Tab & { cwdNow?(): string | null; atPromptLine?(): boolean }) | null | undefined;
    const dir = t?.cwdNow?.();
    const conn = dir != null ? t!.tabConn() : null;
    return conn ? { conn, dir: dir!, still: !!t!.atPromptLine?.() } : null;
  }

  private followSession() {
    if (!app.ready || this.view !== "files" || (this.hiddenNow() && !this.el.classList.contains("peek"))) return;
    const f = this.front();
    if (!f) {
      // Un archivo suyo abierto sigue siendo «estar en ese equipo».
      const t = app.ws.active;
      const id = t && "source" in t ? (t.source as { connId?: string }).connId : t?.tabConn()?.id;
      if (this.own && !(this.root.kind === "remote" && id === this.root.connId)) this.leaveSession();
      return;
    }
    const key = `${f.conn.id}|${f.dir}`;
    if (key === this.seen) return;
    // A mitad de un comando, lo que parece una ruta puede ser de lo que imprime.
    if (this.seen.startsWith(`${f.conn.id}|`) && !f.still) return;
    this.showSession(f.conn, f.dir, key).catch(() => {});
  }

  private async showSession(c: Conn, dir: string, key: string) {
    const same = this.seen.startsWith(`${c.id}|`);
    this.seen = key;
    this.own ||= { root: this.root, nodes: this.nodes };
    const who = clientName(c);
    const r: Root = { kind: "remote", connId: c.id, connName: who ? `${shortName(c)} de ${displayName(who)}` : displayName(c.name), path: dir };
    this.root = r;
    this.nodes = [];
    this.trouble = "Leyendo…";
    if (!this.byContent && !same) this.filterInput.value = "";
    const seq = ++this.loadSeq;
    this.render();
    const mine = () => seq === this.loadSeq && this.root === r;
    try {
      const { home } = await api.sftpConnect(c.id);
      if (!mine()) return;
      if (r.path === "~" || r.path.startsWith("~/")) r.path = home.replace(/\/$/, "") + r.path.slice(1) || "/";
      let list = await this.list(r.path).catch(() => null);
      if (!list && mine()) {
        r.path = home || "/";
        list = await this.list(r.path);
      }
      if (!mine()) return;
      this.trouble = "";
      this.nodes = (list || []).map((e) => ({ entry: e, children: null, open: false, depth: 0 }));
    } catch (e) {
      if (!mine()) return;
      this.trouble = `No se pueden leer sus archivos: ${errMsg(e)}`;
    }
    this.render();
  }

  /** Vuelve a lo que había abierto antes. */
  private leaveSession() {
    if (!this.own) return;
    this.loadSeq++;
    this.root = this.own.root;
    this.nodes = this.own.nodes;
    this.own = null;
    this.seen = "";
    this.trouble = "";
    if (!this.byContent) this.filterInput.value = "";
    this.render();
  }

  /** Se abre otra cosa a mano: lo de antes ya no hace falta. */
  private take(root: Root) {
    this.own = null;
    this.trouble = "";
    this.root = root;
  }

  setVisible(v: boolean) {
    this.el.classList.toggle("collapsed", !v || this.away);
    if (!this.hiddenNow()) this.el.classList.remove("peek", "dock");
    document.documentElement.classList.toggle("rows-compact", settings.rowHeight === "compact");
    this.renderSwitcher();
  }

  async openLocalFolder(path: string) {
    this.take({ kind: "local", path });
    addRecent({ path, kind: "folder" });
    await this.load();
    refreshChrome();
  }

  async openRemoteFolder(connId: string, connName: string, path: string) {
    this.take({ kind: "remote", connId, connName, path });
    addRecent({ path, kind: "remote-folder", connId, connName });
    await this.load();
    refreshChrome();
  }

  async pickFolder() {
    const p = await openDialog({ directory: true, title: "Abrir carpeta" });
    if (typeof p === "string") await this.openLocalFolder(p);
  }

  close() {
    if (this.own) return this.leaveSession();
    this.loadSeq++;
    this.root = { kind: "none" };
    this.nodes = [];
    this.render();
    refreshChrome();
  }

  private async list(path: string): Promise<Entry[]> {
    const r = this.root;
    let list: Entry[] = [];
    if (r.kind === "local") list = await api.listDir(path);
    else if (r.kind === "remote") list = await api.sftpList(r.connId, path);
    if (!settings.showHidden) list = list.filter((e) => !e.hidden || (r.kind === "local" && e.name.startsWith(".")));
    return list;
  }

  private loadSeq = 0;
  /** false = mientras se leía se abrió otra carpeta. */
  async load(): Promise<boolean> {
    const seq = ++this.loadSeq;
    const r = this.root;
    if (r.kind === "none") {
      this.render();
      return true;
    }
    try {
      const list = await this.list(r.path);
      if (seq !== this.loadSeq || this.root !== r) return false;
      this.trouble = "";
      this.nodes = list.map((e) => ({ entry: e, children: null, open: false, depth: 0 }));
    } catch (e) {
      if (seq !== this.loadSeq || this.root !== r) return false;
      toast(errMsg(e), "error");
      this.nodes = [];
    }
    this.render();
    return true;
  }

  /** Recarga conservando las carpetas abiertas. */
  async refresh() {
    const openPaths = new Set<string>();
    const walk = (ns: Node[]) => ns.forEach((n) => {
      if (n.open) openPaths.add(n.entry.path);
      if (n.children) walk(n.children);
    });
    walk(this.nodes);
    if (!(await this.load())) return;
    const seq = this.loadSeq;
    const reopen = async (ns: Node[]) => {
      for (const n of ns) {
        if (seq !== this.loadSeq) return;
        if (n.entry.dir && openPaths.has(n.entry.path)) {
          await this.expand(n, false);
          if (n.children) await reopen(n.children);
        }
      }
    };
    await reopen(this.nodes);
    if (seq !== this.loadSeq) return;
    this.renderTree();
  }

  private async expand(n: Node, render = true) {
    try {
      const list = await this.list(n.entry.path);
      n.children = list.map((e) => ({ entry: e, children: null, open: false, depth: n.depth + 1 }));
      n.open = true;
    } catch (e) {
      toast(errMsg(e), "error");
    }
    if (render) this.renderTree();
  }

  /** 1.5.4: pliega una carpeta y todas las de dentro. */
  collapseNode(n: Node) {
    const walk = (x: Node) => {
      x.open = false;
      x.children?.forEach(walk);
    };
    walk(n);
    this.renderTree();
  }

  collapseAll() {
    const walk = (ns: Node[]) => ns.forEach((n) => {
      n.open = false;
      if (n.children) walk(n.children);
    });
    walk(this.nodes);
    this.renderTree();
  }

  async reveal(path: string) {
    if (this.root.kind !== "local" || !path) return;
    const root = this.root.path;
    const base = root.replace(/[\\/]+$/, "").toLowerCase();
    const rest = path.toLowerCase();
    // «clientes2» no está dentro de «clientes».
    if (!rest.startsWith(base) || !/^[\\/]/.test(rest.slice(base.length))) return;
    const parts = path.slice(root.length).replace(/^[\\/]+/, "").split(/[\\/]/);
    let level = this.nodes;
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      cur = joinLocal(cur, parts[i]);
      const n = level.find((x) => x.entry.path.toLowerCase() === cur.toLowerCase());
      if (!n) break;
      if (!n.open || !n.children) await this.expand(n, false);
      level = n.children || [];
    }
    this.selected = path;
    this.renderTree();
    this.tree.querySelector(".node.selected")?.scrollIntoView({ block: "nearest" });
  }

  // ----- pintar -----

  render() {
    clear(this.head);
    clear(this.sub);
    const r = this.root;
    if (r.kind === "none") {
      this.renderChips();
      this.renderTree();
      return;
    }
    const title = r.kind === "local" ? basename(r.path) || r.path : r.connName;
    this.head.appendChild(h("div.side-title", { title: r.path }, title));
    this.head.appendChild(iconButton(I.refresh, "Actualizar", null, () => this.refresh(), "icon-btn"));
    // 1.5.4: cerrar la carpeta entera a la vista (antes solo en el clic derecho).
    if (!this.own) this.head.appendChild(iconButton(I.x, "Cerrar carpeta", null, () => this.close(), "icon-btn"));
    if (r.kind === "remote") {
      this.sub.appendChild(h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, r.path));
      const up = iconButton(I.up(12), "Carpeta superior", null, () => {
        if (this.root.kind === "remote") {
          this.root.path = remoteParent(this.root.path);
          this.load();
        }
      }, "icon-btn");
      this.sub.appendChild(up);
    }
    this.renderChips();
    this.renderTree();
  }

  /** 2.1.1: lugares del PC (como la barra lateral del Finder). */
  private places: [string, string, string][] | null = null;

  private renderPlaces() {
    const box = h("div.ex-places");
    const fill = () => {
      for (const [label, icon, path] of this.places || []) {
        box.appendChild(h("button.ex-place", { title: path, onclick: () => this.openLocalFolder(path) }, svg(icon), h("span", null, label)));
      }
    };
    if (this.places) fill();
    else (async () => {
      const P = await import("@tauri-apps/api/path");
      const safe = async (f: () => Promise<string>) => f().catch(() => "");
      const [home, desk, docs, down] = await Promise.all([safe(api.homeDir), safe(P.desktopDir), safe(P.documentDir), safe(P.downloadDir)]);
      this.places = ([["Escritorio", I.folder, desk], ["Documentos", I.folder, docs], ["Descargas", I.folder, down], ["Carpeta personal", I.folder, home]] as [string, string, string][]).filter(([, , p]) => !!p);
      fill();
    })().catch(() => {});
    return box;
  }

  private renderRecents() {
    const items = recents.filter((r) => r.kind === "folder" || r.kind === "remote-folder").slice(0, 12);
    const files = recents.filter((r) => r.kind === "file" || r.kind === "remote").slice(0, 8);
    // 2.1.1: acciones grandes y lugares, también sin nada reciente.
    this.tree.appendChild(h("div.ex-actions", null,
      h("button.ex-big", { onclick: () => this.pickFolder() }, svg(I.folder), h("span", null, "Abrir carpeta…")),
      h("button.ex-big", { onclick: () => commands.openFile() }, svg(I.openFile), h("span", null, "Abrir archivo…"))));
    this.tree.appendChild(h("div.side-section", null, "Lugares"));
    this.tree.appendChild(this.renderPlaces());
    if (items.length) this.tree.appendChild(h("div.side-section", null, "Carpetas recientes"));
    const mk = (r: (typeof recents)[number]) => {
      const name = basename(r.path) || r.path;
      const where = r.connName ? `${r.connName} · ${remoteParent(r.path)}` : dirname(r.path);
      return h("button.recent", {
        title: r.path,
        onclick: () => this.openRecent(r).catch((e) => toast(errMsg(e), "error")),
        oncontextmenu: (e: MouseEvent) => {
          e.preventDefault();
          contextMenu(e.clientX, e.clientY, [{ label: "Quitar de recientes", action: () => { removeRecent(r); this.render(); } }]);
        },
      }, h("span.rname", null, name), h("span.rpath", null, where));
    };
    items.forEach((r) => this.tree.appendChild(mk(r)));
    if (files.length) {
      this.tree.appendChild(h("div.side-section", null, "Archivos recientes"));
      files.forEach((r) => this.tree.appendChild(mk(r)));
    }
  }

  async openRecent(r: (typeof recents)[number]) {
    if (r.kind === "folder") {
      const st = await api.stat(r.path);
      if (!st.exists) {
        toast(`Ya no existe «${r.path}»`, "error");
        removeRecent(r);
        this.render();
        return;
      }
      await this.openLocalFolder(r.path);
    } else if (r.kind === "file") {
      await app.ws.openLocal(r.path);
    } else if (r.connId) {
      const ok = await app.remote.ensureConnected(r.connId);
      if (!ok) return;
      if (r.kind === "remote-folder") await this.openRemoteFolder(r.connId, r.connName || "", r.path);
      else await app.ws.openRemote(r.connId, r.connName || "", r.path);
    }
  }

  /** Con otra cosa abierta, cómo volver a los del equipo que hay delante. */
  private backRow() {
    const f = this.own ? null : this.front();
    if (!f) return;
    this.tree.appendChild(h("button.ex-place.ex-back", { onclick: () => { this.seen = ""; this.followSession(); } }, svg(I.back), h("span", null, `Ver los de ${shortName(f.conn)}`)));
  }

  private walked: { root: string; at: number; files: string[] } | null = null;
  /** Por nombre se busca en toda la carpeta, no solo en lo desplegado (en este PC). */
  private renderFound(root: string, q: string) {
    const ws = treeWords(q);
    const w = this.walked;
    if (!w || w.root !== root || Date.now() - w.at > 60_000) {
      this.tree.appendChild(h("div.side-note", null, "Buscando…"));
      api.walkFiles(root, 30000).then((files) => {
        this.walked = { root, at: Date.now(), files };
        if (this.root.kind === "local" && this.root.path === root && !this.byContent) this.renderTree();
      }, (e) => {
        if (this.filterInput.value.trim() !== q) return;
        clear(this.tree);
        this.tree.appendChild(h("div.side-note", null, errMsg(e)));
      });
      return;
    }
    const hits = w.files.filter((f) => { const x = pieces(f, ws).filter((p) => p.hit).length; return x > 0 && ws.every((k) => pieces(f, [k]).some((p) => p.hit)); });
    if (!hits.length) this.tree.appendChild(h("div.side-note", null, "Sin coincidencias"));
    for (const f of hits.slice(0, 200)) {
      const path = joinLocal(root, f);
      const dir = f.split(/[\\/]/).slice(0, -1).join("\\");
      this.tree.appendChild(h("div.node.found", { title: path, tabindex: "-1", "data-path": path,
        onclick: async (e: MouseEvent) => {
          const { opensWithSystem } = await import("./filekinds");
          if (!opensWithSystem(path)) { if (e.detail < 2) app.ws.openLocal(path); }
          else if (e.detail >= 2) openWithSystem(path);
        } },
        fileIcon(basename(f)),
        h("span.label", null, ...pieces(basename(f), ws).map((p) => (p.hit ? h("mark", null, p.t) : p.t))),
        dir ? h("span.meta", null, dir) : null));
    }
    if (hits.length > 200) this.tree.appendChild(h("div.side-note", null, `Hay ${hits.length}. Escribe algo más para acotar.`));
  }

  renderTree() {
    clear(this.tree);
    const raw = this.byContent ? "" : this.filterInput.value.trim();
    const q = raw.toLowerCase();
    this.backRow();
    if (this.root.kind === "none") return this.renderRecents();
    if (q && this.root.kind === "local") return this.renderFound(this.root.path, raw);
    const rows: HTMLElement[] = [];
    const walk = (ns: Node[]) => {
      for (const n of ns) {
        const match = !q || n.entry.name.toLowerCase().includes(q);
        if (match || (n.entry.dir && n.open)) rows.push(this.row(n));
        if (n.entry.dir && n.open && n.children) walk(n.children);
      }
    };
    walk(this.nodes);
    if (!rows.length) this.tree.appendChild(h("div.side-note", null, this.trouble || (q ? "Sin coincidencias" : "Carpeta vacía")));
    rows.forEach((r) => this.tree.appendChild(r));
    if (!this.own || q) return;
    this.tree.appendChild(h("div.side-section", null, "En este PC"));
    const mine = this.own.root;
    if (mine.kind === "local") this.tree.appendChild(h("button.ex-place.ex-mine", { title: mine.path, onclick: () => this.openLocalFolder(mine.path) }, svg(I.folderOpen), h("span", null, basename(mine.path) || mine.path)));
    this.tree.appendChild(this.renderPlaces());
  }

  private row(n: Node): HTMLElement {
    const e = n.entry;
    const remote = this.root.kind === "remote";
    const isLog = !e.dir && remote && looksLikeLog(e.path);
    const chev = e.dir ? svg(n.open ? I.chevronDown : I.chevronRight) : null;
    const meta = isLog || (remote && !e.dir && e.size > 1024 * 1024) ? fmtSize(e.size) : "";
    const el = h(`div.node${this.selected === e.path ? ".selected" : ""}${e.hidden || e.name.startsWith(".") ? ".dim" : ""}`, {
      style: { paddingLeft: `${8 + n.depth * 14}px` },
      title: e.path,
      "data-path": e.path,
      "data-dir": e.dir ? "1" : undefined,
      draggable: !remote ? "true" : undefined,
      // 2.1.1: el doble clic se mira en el propio clic (detail = 2): el primer clic
      // repinta la lista y el «dblclick» del navegador ya no llegaba a la fila nueva.
      onclick: (ev: MouseEvent) => this.activateNode(n, ev.detail >= 2),
      oncontextmenu: (ev: MouseEvent) => {
        ev.preventDefault();
        this.selected = e.path;
        this.renderTree();
        e.dir ? this.folderMenu(n, ev.clientX, ev.clientY) : this.fileMenu(n, ev.clientX, ev.clientY);
      },
    },
      h("span.chev", null, chev),
      e.dir ? folderIcon(!!n.open) : fileIcon(e.name),
      h("span.label", null, e.name),
      meta ? h("span.meta", null, meta) : null,
    );
    return el;
  }

  private async activateNode(n: Node, dbl = false) {
    this.selected = n.entry.path;
    if (n.entry.dir) {
      // Doble clic en carpeta: el primer clic ya la abrió; el segundo no la vuelve a cerrar.
      if (dbl) return;
      if (n.open) n.open = false;
      else await this.expand(n, false);
      this.renderTree();
      return;
    }
    this.renderTree();
    // 1.5.4: Word, Excel, imágenes… se abren en su programa de Windows con doble clic
    // (un clic solo los selecciona, para no lanzar Word sin querer).
    if (this.root.kind === "local") {
      const { opensWithSystem } = await import("./filekinds");
      if (opensWithSystem(n.entry.path)) {
        if (dbl) await openWithSystem(n.entry.path);
        return;
      }
    }
    if (dbl) return;
    await this.openEntry(n.entry, false);
  }

  private async openEntry(e: Entry, asText: boolean) {
    const r = this.root;
    if (r.kind === "local") await app.ws.openLocal(e.path, { asText });
    else if (r.kind === "remote") await app.ws.openRemote(r.connId, r.connName, e.path, { asText });
  }

  private parentOf(n: Node | null): string {
    if (!n) return this.root.kind === "none" ? "" : this.root.path;
    if (n.entry.dir) return n.entry.path;
    return this.root.kind === "remote" ? remoteParent(n.entry.path) : dirname(n.entry.path);
  }

  private join(dir: string, name: string) {
    return this.root.kind === "remote" ? joinRemote(dir, name) : joinLocal(dir, name);
  }

  async newEntry(at: Node | null, dir: boolean) {
    const parent = this.parentOf(at);
    const name = await prompt(dir ? "Nueva carpeta" : "Nuevo archivo", "Nombre", "", { okLabel: "Crear" });
    if (!name) return;
    const path = this.join(parent, name);
    const r = this.root;
    try {
      if (r.kind === "local") await (dir ? api.createDir(path) : api.createFile(path));
      else if (r.kind === "remote") await (dir ? api.sftpMkdir(r.connId, path) : api.sftpCreateFile(r.connId, path));
      await this.refresh();
      if (!dir) await this.openEntry({ name, path, dir: false, size: 0, modified: 0, hidden: false }, true);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  private async renameNode(n: Node) {
    const name = await prompt("Renombrar", "Nombre nuevo", n.entry.name, { okLabel: "Renombrar", selectStem: !n.entry.dir });
    if (!name || name === n.entry.name) return;
    const parent = this.root.kind === "remote" ? remoteParent(n.entry.path) : dirname(n.entry.path);
    const to = this.join(parent, name);
    const r = this.root;
    try {
      if (r.kind === "local") await api.rename(n.entry.path, to);
      else if (r.kind === "remote") await api.sftpRename(r.connId, n.entry.path, to);
      await this.refresh();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  private async deleteNode(n: Node) {
    const r = this.root;
    const where = r.kind === "local" ? "Se enviará a la Papelera de reciclaje." : "Se borrará del servidor y no se puede deshacer.";
    const ok = await confirm(`¿Eliminar «${n.entry.name}»?`, where, "Eliminar", r.kind === "remote");
    if (!ok) return;
    try {
      if (r.kind === "local") await api.remove(n.entry.path);
      else if (r.kind === "remote") await api.sftpRemove(r.connId, n.entry.path, n.entry.dir);
      await this.refresh();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  private fileMenu(n: Node, x: number, y: number) {
    const e = n.entry;
    const r = this.root;
    const items: MenuItem[] = [
      { label: "Abrir", action: () => this.openEntry(e, false) },
    ];
    if (r.kind === "local") items.push({ label: "Abrir con su programa de Windows", action: () => openWithSystem(e.path) });
    if (looksLikeLog(e.path)) items.push({ label: "Abrir como texto (editable)", action: () => this.openEntry(e, true) });
    else items.push({ label: "Abrir en el visor de registros", action: async () => {
      const m = await import("./logview");
      if (r.kind === "local") m.openLogLocal(e.path);
      else if (r.kind === "remote") m.openLogRemote(r.connId, r.connName, e.path);
    } });
    if (extra("hex")) items.push({ label: "Ver en hexadecimal", action: async () => (await import("./hexview")).openHex(r.kind === "remote" ? r.connId : "", r.kind === "remote" ? r.connName : "", e.path) });
    if (r.kind === "remote") {
      items.push({ label: "Ver en directo (tail -F)", action: async () => (await import("./terminal")).openTail(r.connId, e.path) });
      items.push({ label: "Comparar con el mismo en otra conexión…", action: async () => {
        const m = await import("./compare");
        const pick = await m.pickRemoteFile(`Comparar «${e.name}» con…`, e.path, r.connId);
        if (!pick || !(await app.remote.ensureConnected(pick.connId))) return;
        await m.compareEntries({ path: e.path, remote: true, connId: r.connId }, { path: pick.path, remote: true, connId: pick.connId });
      } });
    }
    items.push({ separator: true, label: "" });
    const remote = r.kind === "remote";
    if (this.compareMark && this.compareMark.path !== e.path) {
      const mark = this.compareMark;
      items.push({ label: `Comparar con «${basename(mark.path)}»`, action: async () => {
        const m = await import("./compare");
        await m.compareEntries(mark, { path: e.path, remote, connId: r.kind === "remote" ? r.connId : undefined });
        this.compareMark = null;
      } });
    }
    items.push({ label: "Seleccionar para comparar", action: () => {
      this.compareMark = { path: e.path, remote, connId: r.kind === "remote" ? r.connId : undefined };
      toast(`Ahora haz clic derecho en otro archivo y elige «Comparar con ${basename(e.path)}».`);
    } });
    items.push({ separator: true, label: "" });
    items.push({ label: "Renombrar", key: "F2", action: () => this.renameNode(n) });
    items.push({ label: "Eliminar", key: "Supr", action: () => this.deleteNode(n) });
    items.push({ label: "Copiar ruta", action: () => writeClip(e.path) });
    if (r.kind === "local") items.push({ label: "Mostrar en el Explorador de Windows", action: () => reveal(e.path) });
    contextMenu(x, y, items);
  }

  private folderMenu(n: Node | null, x: number, y: number) {
    const items: MenuItem[] = [
      { label: "Nuevo archivo", action: () => this.newEntry(n, false) },
      { label: "Nueva carpeta", action: () => this.newEntry(n, true) },
    ];
    if (n) {
      items.push({ separator: true, label: "" });
      if (n.open) items.push({ label: "Plegar esta carpeta y las de dentro", action: () => this.collapseNode(n) });
      items.push({ label: "Abrir como carpeta raíz", action: () => {
        const r = this.root;
        if (r.kind === "local") this.openLocalFolder(n.entry.path);
        else if (r.kind === "remote" && this.own) {
          r.path = n.entry.path;
          this.load();
        } else if (r.kind === "remote") this.openRemoteFolder(r.connId, r.connName, n.entry.path);
      } });
      if (extra("dirCompare")) items.push({ label: "Comparar con otra carpeta…", action: async () => {
        const r = this.root;
        (await import("./dircompare")).compareFolderWith({ conn: r.kind === "remote" ? r.connId : "", path: n.entry.path });
      } });
      items.push({ label: "Renombrar", action: () => this.renameNode(n) });
      items.push({ label: "Eliminar", action: () => this.deleteNode(n) });
      items.push({ label: "Copiar ruta", action: () => writeClip(n.entry.path) });
    }
    items.push({ separator: true, label: "" });
    items.push({ label: settings.showHidden ? "Ocultar archivos ocultos" : "Mostrar archivos ocultos", action: () => { update({ showHidden: !settings.showHidden }); this.refresh(); } });
    if (this.root.kind === "local") {
      const dir = n ? n.entry.path : this.root.path;
      items.push({ label: "Abrir PowerShell aquí", action: async () => (await import("./terminal")).openLocalTerminal(dir) });
      items.push({ label: "Abrir PowerShell aquí como administrador", action: () => import("./adminshell").then((m) => m.powershellAdmin(dir)) });
      items.push({ label: "Mostrar en el Explorador de Windows", action: () => reveal(dir) });
    }
    items.push({ separator: true, label: "" });
    items.push({ label: "Plegar todas las carpetas", action: () => this.collapseAll() });
    items.push({ label: "Cerrar carpeta", action: () => this.close() });
    contextMenu(x, y, items);
  }
}

/** Abre con el programa de Windows (pregunta antes si el archivo ejecuta algo). */
export async function openWithSystem(path: string) {
  const { isRunnable } = await import("./filekinds");
  if (isRunnable(path)) {
    const ok = await confirm(`¿Ejecutar «${basename(path)}»?`, "Este tipo de archivo ejecuta un programa o script en tu equipo.", "Ejecutar", true);
    if (!ok) return;
  }
  api.openWithSystem(path).catch((e) => toast(errMsg(e), "error"));
}

function reveal(path: string) {
  import("@tauri-apps/plugin-opener").then(({ revealItemInDir }) => revealItemInDir(path)).catch((e) => toast(errMsg(e), "error"));
}
