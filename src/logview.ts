// Visor de registros grandes (solo lectura): filtro, seguir el final y Buscar fallos.
import { writeClip } from "./clip";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api, Bucket, FaultGroup, FaultReport, FilterInfo, LogInfo, LogLine, Profile } from "./api";
import { app } from "./app";
import { I } from "./icons";
import { settings } from "./settings";
import { contextMenu, iconButton, MenuItem, modal, prompt, toast } from "./ui";
import { basename, clear, errMsg, fmtNum, fmtSize, h, svg } from "./util";
import { renderMarkdown } from "./markdown";
import { CustomTab, StatusItem, TabRef } from "./workspace";
import { colorKey, keepColors, lineHash, savedColors, SavedLine } from "./colorstore";
import { Bookmark, detectProfile, follow, levelOf, loadBookmarks, loadProfiles, storeBookmarks } from "./logshared";
import { followNumber } from "./logfollow";
import { foldPattern } from "./foldtext";
import { MARK_COLORS } from "./npp";
import { stampOf } from "./migas";

// Se siguen pudiendo importar desde aquí.
export { detectProfile, invalidateProfiles, loadProfiles } from "./logshared";
export { followNumber, setFollowTerm } from "./logfollow";

const ROW = 22;
const CHUNK = 200;
const MAX_PX = 8_000_000;
/** Tope de líneas que se marcan o copian de una vez. */
const MAX_MARK = 50_000;

export class LogTab extends CustomTab {
  type = "log" as const;
  el: HTMLElement;
  path: string;
  info: LogInfo | null = null;
  private scroller: HTMLElement;
  private inner: HTMLElement;
  private rows: HTMLElement;
  private statsEl: HTMLElement;
  private filterInput: HTMLInputElement;
  private followNote: HTMLElement;
  private faultsEl: HTMLElement;
  private bodyEl: HTMLElement;
  private top = 0;
  private count = 0;
  private filtered = false;
  private fInfo: FilterInfo | null = null;
  private cache = new Map<number, LogLine[]>();
  private pending = new Set<number>();
  /** Cambia con cada filtro o crecimiento: los trozos pedidos antes ya no valen. */
  private gen = 0;
  /** Los filtros van de uno en uno: el servidor de registros solo recuerda el último. */
  private filterTurn: Promise<unknown> = Promise.resolve();
  private filterSeq = 0;
  private ro: ResizeObserver;
  private closed = false;
  private hl: RegExp | null = null;
  private opts = { regex: false, case: false, invert: false, accents: false };
  /** 2.3.1: líneas marcadas con color (número de línea → color y texto). */
  private marks = new Map<number, { c: number; text: string }>();
  /** Viendo solo las marcadas: su color (-1 = todas). null = no. */
  private colorView: number | null = null;
  private colorLines: LogLine[] = [];
  /** Líneas elegidas con clic y Mayús+clic (posiciones de la vista, no números de línea). */
  private range: { a: number; b: number } | null = null;
  private longest = 0;
  private following = false;
  private followTimer: number | undefined;
  private scrollLock = false;
  private focusLine = 0;
  faultsOpen = false;
  private profile: Profile | null = null;
  private profileReason = "";
  private period = "24h";
  private report: FaultReport | null = null;
  private selGroup: FaultGroup | null = null;
  private ctxView: HTMLElement | null = null;
  private ctxIndex = 0;
  private savedFilters: string[] = [];
  private timelineEl: HTMLElement;
  timelineOpen = false;
  private tlWarn: boolean | null = null;
  private buckets: Bucket[] | null = null;
  private bmEl: HTMLElement;
  bookmarksOpen = false;
  bookmarks: Bookmark[] = [];
  private onlyNewVs = "";
  private preInfo: LogInfo | null = null;

  constructor(public display: string, public source: { kind: "local"; path: string } | { kind: "remote"; connId: string; connName: string; path: string }, private connKind?: string) {
    super();
    this.path = display;
    this.rows = h("div.log-rows");
    this.inner = h("div.log-inner", null, this.rows);
    this.scroller = h("div.log-scroll", { tabindex: "0" }, this.inner);
    this.statsEl = h("div.log-stats");
    this.filterInput = h("input", { placeholder: "Mostrar solo líneas con…", "aria-label": "Filtro de líneas", spellcheck: false }) as HTMLInputElement;
    this.followNote = h("div.follow-note", { style: { display: "none" } }, svg(I.play), "Siguiendo el archivo: las líneas nuevas aparecen aquí");
    this.faultsEl = h("aside.faults", { style: { display: "none" }, "aria-label": "Fallos encontrados" });
    this.bmEl = h("aside.faults.bms", { style: { display: "none" }, "aria-label": "Marcadores" });
    this.timelineEl = h("div.timeline", { style: { display: "none" }, "aria-label": "Línea de tiempo" });
    this.bodyEl = h("div.log-body", null, this.scroller, this.faultsEl, this.bmEl);
    this.el = h("div.logview", null, this.filterBar(), this.statsEl, this.timelineEl, this.bodyEl, this.followNote);
    this.scroller.addEventListener("scroll", () => this.onScroll());
    this.scroller.addEventListener("wheel", (e) => this.onWheel(e), { passive: false });
    this.scroller.addEventListener("keydown", (e) => this.onKey(e));
    this.ro = new ResizeObserver(() => this.layout());
    this.ro.observe(this.scroller);
  }

  title() {
    return basename(this.source.path);
  }
  subtitle() {
    return this.source.kind === "remote" ? this.source.connName : "";
  }
  color() {
    return "#6e6e73";
  }
  key() {
    if (this.preInfo) return `log:merged:${this.preInfo.id}`;
    return this.source.kind === "remote" ? `log:${this.source.connId}:${this.source.path}` : `log:${this.source.path.toLowerCase()}`;
  }

  ref(): TabRef | null {
    if (this.preInfo) return null;
    const s = this.source;
    return s.kind === "remote"
      ? { kind: "log-remote", path: s.path, connId: s.connId, connName: s.connName, title: this.title() }
      : { kind: "log-local", path: s.path, title: this.title() };
  }

  /** Para un log ya abierto en el backend (fusión). */
  usePreopened(info: LogInfo) {
    this.preInfo = info;
  }

  status(): StatusItem[] {
    const items: StatusItem[] = [{ text: "Solo lectura", badge: true }];
    if (this.focusLine) items.push({ text: `Ln ${fmtNum(this.focusLine)}` });
    if (this.info) items.push({ text: fmtSize(this.info.size) });
    items.push({ text: "UTF-8" });
    items.push({ text: this.profile ? this.profile.name : "Registro", strong: true, tip: "Perfil de log", onClick: (e) => this.profileMenu(e.clientX, e.clientY - 200) });
    return items;
  }

  async load() {
    try {
      this.info = this.preInfo
        ? this.preInfo
        : this.source.kind === "local"
          ? await api.logOpenLocal(this.source.path)
          : await api.logOpenRemote(this.source.connId, this.source.path);
    } catch (e) {
      toast(errMsg(e), "error");
      throw e;
    }
    if (this.closed) {
      // Se cerró la pestaña mientras se descargaba.
      api.logClose(this.info.id).catch(() => {});
      return;
    }
    this.count = this.info.lines;
    this.top = Math.max(0, this.count - this.visible());
    const profiles = await loadProfiles().catch(() => [] as Profile[]);
    const d = detectProfile(profiles, this.source.path, this.connKind);
    this.profile = d.profile;
    this.profileReason = d.reason;
    try {
      const filters = await api.loadStore<string[]>("filters");
      if (Array.isArray(filters)) this.savedFilters = filters;
    } catch {}
    this.renderStats();
    this.layout();
    // Cuenta errores y avisos en segundo plano.
    this.runFilter("", false, false, false).then((fi) => {
      if (fi && !this.filtered) {
        this.fInfo = fi;
        this.renderStats();
      }
    }).catch(() => {});
    // El análisis de fallos NO se lanza solo: botón «Buscar fallos» o F8.
    const store = await loadBookmarks();
    this.bookmarks = store[this.bmKey()] || [];
    if (this.bookmarks.length) this.toggleBookmarks(true);
    await this.restoreMarks().catch(() => {});
  }

  /** 2.5: las líneas marcadas la última vez. Si el registro ha empezado de nuevo, no coinciden y no se pintan. */
  private async restoreMarks() {
    const s = await savedColors(this.colorKey());
    if (!s?.lines.length || this.marks.size) return;
    const list = s.lines.filter((l) => l[0] >= 1 && MARK_COLORS[l[1]]).sort((a, b) => a[0] - b[0]);
    for (let i = 0; i < list.length && !this.closed; ) {
      // Las que caen cerca se piden juntas.
      const first = list[i][0];
      let k = i;
      while (k + 1 < list.length && list[k + 1][0] < first + 500) k++;
      const got = new Map((await api.logLines(this.info!.id, first - 1, list[k][0] - first + 1, false)).map((l) => [l.n, l.text]));
      for (; i <= k; i++) {
        const text = got.get(list[i][0]);
        if (text !== undefined && lineHash(text) === list[i][2]) this.marks.set(list[i][0], { c: list[i][1], text });
      }
    }
    if (!this.marks.size || this.closed) return;
    this.renderStats();
    this.paint();
  }

  private colorKey = () => colorKey(this.source.path, this.source.kind === "remote" ? this.source.connId : "");
  private keepMarks() {
    keepColors(this.colorKey(), () => ({ lines: [...this.marks].map(([n, m]): SavedLine => [n, m.c, lineHash(m.text)]), words: [] }));
  }

  private bmKey() {
    return this.source.kind === "remote" ? `${this.source.connId}:${this.source.path}` : this.source.path.toLowerCase();
  }

  private filterBar(): HTMLElement {
    const chip = (label: string, key: keyof typeof this.opts, text: string, mono = false) => {
      const b = h(`button.chip${mono ? ".mono" : ""}`, { "aria-pressed": "false", "data-tip": label, onclick: () => {
        this.opts[key] = !this.opts[key];
        b.setAttribute("aria-pressed", String(this.opts[key]));
        this.applyFilter();
      } }, text);
      return b;
    };
    this.filterInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") this.applyFilter();
      if (e.key === "Escape") {
        this.filterInput.value = "";
        this.applyFilter();
      }
    });
    const followBtn = h("button.chip", { "aria-pressed": "false", onclick: () => {
      this.setFollow(!this.following);
      followBtn.setAttribute("aria-pressed", String(this.following));
    } }, "Seguir el final");
    return h("div.log-filter", null,
      h("label.field", null, svg(I.filter), this.filterInput),
      chip("Expresión regular", "regex", ".*", true),
      chip("Distinguir mayúsculas", "case", "Aa"),
      chip("Distinguir tildes (como ≠ cómo)", "accents", "Tildes"),
      chip("Ocultar coincidencias (mostrar las demás)", "invert", "Ocultar coincidencias"),
      h("button.chip", { onclick: (e: MouseEvent) => this.savedMenu(e.clientX, e.clientY + 10) }, "Filtros guardados ▾"),
      followBtn,
    );
  }

  private savedMenu(x: number, y: number) {
    const presets = [
      { label: "Errores y avisos", value: "(?i)\\b(error|err|crit|fatal|warn|warning)\\b" },
      { label: "Registros SIP rechazados", value: "(?i)sip.*(reject|rechaz|401|403)" },
      { label: "Troncal caída", value: "(?i)(trunk|troncal).*(down|ca[ií]d|out of order|fuera de servicio)" },
    ];
    const items = [
      ...presets.map((p) => ({ label: p.label, action: () => this.setFilter(p.value, true) })),
      ...(this.savedFilters.length ? [{ separator: true, label: "" }] : []),
      ...this.savedFilters.map((f) => ({ label: f, action: () => this.setFilter(f, true) })),
      { separator: true, label: "" },
      { label: "Guardar el filtro actual", action: () => {
        const v = this.filterInput.value.trim();
        if (!v) return toast("Escribe un filtro primero");
        this.savedFilters = [v, ...this.savedFilters.filter((x) => x !== v)].slice(0, 20);
        api.saveStore("filters", this.savedFilters).catch(() => {});
        toast("Filtro guardado");
      } },
    ];
    contextMenu(x, y, items);
  }

  private setFilter(v: string, regex: boolean) {
    this.filterInput.value = v;
    this.opts.regex = regex;
    this.el.querySelectorAll<HTMLElement>(".log-filter .chip.mono").forEach((b) => b.setAttribute("aria-pressed", String(regex)));
    this.applyFilter();
  }

  focusFilter() {
    this.filterInput.focus();
    this.filterInput.select();
  }

  openFind() {
    this.focusFilter();
  }

  /** null = mientras esperaba se pidió otro filtro. */
  private runFilter(q: string, regex: boolean, cs: boolean, invert: boolean): Promise<FilterInfo | null> {
    const seq = ++this.filterSeq;
    const run = this.filterTurn.catch(() => {}).then(async () => {
      if (seq !== this.filterSeq || this.closed || !this.info) return null;
      const fi = await api.logFilter(this.info.id, q, regex, cs, invert);
      return seq === this.filterSeq ? fi : null;
    });
    this.filterTurn = run;
    return run;
  }

  /** Olvida las líneas leídas (y las que estén en camino). */
  private dropLines() {
    this.gen++;
    this.cache.clear();
    this.pending.clear();
  }

  async applyFilter() {
    if (!this.info) return;
    const q = this.filterInput.value;
    this.statsEl.textContent = q ? "Filtrando…" : "";
    // Sin distinguir tildes se busca con una expresión regular equivalente.
    const fold = !this.opts.regex && !this.opts.accents;
    try {
      const fi = await this.runFilter(q && fold ? foldPattern(q) : q, this.opts.regex || fold, this.opts.case, this.opts.invert);
      if (!fi) return;
      this.colorView = null;
      this.range = null;
      this.fInfo = fi;
      this.filtered = !!q;
      this.count = q ? fi.matched : fi.total;
      this.hl = null;
      if (q && !this.opts.invert) {
        try {
          const src = fold ? foldPattern(q) : this.opts.regex ? q.replace(/^\(\?i\)/, "") : q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const ci = !this.opts.case || /^\(\?i\)/.test(q);
          this.hl = new RegExp(src, (ci ? "gi" : "g") + (fold ? "u" : ""));
        } catch {
          this.hl = null;
        }
      }
      this.realHl = this.hl;
      this.onlyNewVs = "";
      this.dropLines();
      this.top = Math.max(0, this.count - this.visible());
      this.renderStats();
      this.layout();
    } catch (e) {
      toast(errMsg(e), "error");
      this.renderStats();
    }
  }

  private renderStats() {
    const s = this.statsEl;
    clear(s);
    if (!this.info) return;
    const total = this.fInfo?.total ?? this.info.lines;
    if (this.colorView !== null) {
      const chip = (c: number, label: string, el: Node | string) =>
        h("button.chip", { "aria-pressed": String(this.colorView === c), "aria-label": label, "data-tip": label, onclick: () => this.showColor(c) }, el);
      s.append(h("span", null, h("b", null, fmtNum(this.count)), ` ${this.count === 1 ? "marcada" : "marcadas"} de ${fmtNum(total)} líneas`), chip(-1, "Todas las marcadas", "Todas"));
      MARK_COLORS.forEach(([sw, name], c) => { if (this.markCount(c)) s.append(chip(c, `Solo ${name.toLowerCase()} (${fmtNum(this.markCount(c))})`, h("i.cdot", { style: { background: sw } }))); });
      s.append(h("span.grow"),
        h("button.chip", { onclick: () => this.copyLines(this.colorLines) }, "Copiar"),
        h("button.chip", { "data-tip": "Volver a ver todas las líneas (Esc)", onclick: () => this.showColor(null) }, "Ver todo"));
      return;
    }
    s.append(h("span", null, h("b", null, fmtNum(this.count)), this.filtered ? ` de ${fmtNum(total)} líneas` : " líneas"));
    if (this.fInfo) {
      s.append(h("span.lvl.err", null, "ERROR"), h("span", null, fmtNum(this.fInfo.errors)));
      s.append(h("span.lvl.warn", null, "WARN"), h("span", null, fmtNum(this.fInfo.warnings)));
    }
    if (this.onlyNewVs) {
      s.append(h("span.only-new", null, `Solo lo nuevo frente a «${this.onlyNewVs}»`,
        h("button.chip", { onclick: () => this.clearOnlyNew() }, "Quitar")));
    }
    if (follow().term) s.append(h("span.only-new", null, `Siguiendo «${follow().term}»`));
    s.append(h("span.grow"));
    if (this.marks.size) s.append(h("button.chip", { "data-tip": "Ver solo las líneas marcadas con color (Ctrl+9)", onclick: () => this.showColor(-1) }, `${fmtNum(this.marks.size)} ${this.marks.size === 1 ? "marcada" : "marcadas"}`));
    s.append(h("span", null, `Abierto en ${(this.info.ms / 1000).toFixed(1).replace(".", ",")} s · solo se carga lo que ves`));
  }

  // ----- línea de tiempo (errores por hora) -----

  async toggleTimeline(force?: boolean) {
    this.timelineOpen = force ?? !this.timelineOpen;
    this.timelineEl.style.display = this.timelineOpen ? "" : "none";
    if (this.timelineOpen) {
      if (!this.buckets && this.info) {
        clear(this.timelineEl);
        this.timelineEl.appendChild(h("div.side-note", null, "Contando errores por hora…"));
        try {
          this.buckets = await api.logTimeline(this.info.id);
        } catch (e) {
          toast(errMsg(e), "error");
          this.buckets = [];
        }
      }
      this.renderTimeline();
    }
    app.toolbar.render();
    this.layout();
  }

  private renderTimeline() {
    const el = this.timelineEl;
    clear(el);
    const b = this.buckets || [];
    if (!b.length) {
      el.appendChild(h("div.side-note", null, "No se reconocen marcas de tiempo en este registro."));
      return;
    }
    const firstErr = b.find((x) => x.errors > 0);
    const anyErr = !!firstErr;
    if (this.tlWarn === null) this.tlWarn = !anyErr;
    const showW = this.tlWarn;
    // Cada nivel con su propia escala: si no, 43 errores no se ven al lado de 200.000 avisos.
    const maxE = Math.max(1, ...b.map((x) => x.errors));
    const maxW = Math.max(1, ...b.map((x) => x.warnings));
    const bars = h("div.tl-bars");
    for (const x of b) {
      const eh = x.errors ? Math.max(4, Math.round((x.errors / maxE) * 100)) : 0;
      const wh = showW && x.warnings ? Math.max(2, Math.round((x.warnings / maxW) * (anyErr ? 60 : 100))) : 0;
      bars.appendChild(h("button.tl-bar", {
        "data-tip": `${x.label}: ${fmtNum(x.errors)} errores, ${fmtNum(x.warnings)} avisos (${fmtNum(x.total)} líneas). Clic: ir a esa hora`,
        onclick: () => this.jumpToLine(x.firstLine),
      }, h("i.e", { style: { height: `${eh}%` } }), h("i.w", { style: { height: `${wh}%` } })));
    }
    const chip = (cls: string, label: string, on: boolean, fn?: () => void) =>
      h(`button.lvl.${cls}`, { "aria-pressed": String(on), disabled: !fn, onclick: fn, "data-tip": fn ? "Mostrar u ocultar" : undefined }, label);
    el.append(
      h("div.tl-head", null, h("b", null, anyErr ? "Errores por hora" : "Avisos por hora"),
        chip("err", "ERROR", true),
        chip("warn", "WARN", showW, anyErr ? () => { this.tlWarn = !this.tlWarn; this.renderTimeline(); } : undefined),
        firstErr ? h("span", null, `Primer error: ${firstErr.label}`) : h("span", null, "Sin errores"),
        h("span.grow"), iconButton(I.x, "Cerrar", null, () => this.toggleTimeline(false), "icon-btn")),
      bars,
      h("div.tl-axis", null, h("span", null, b[0].label), h("span.grow"), b.length > 2 ? h("span", null, b[Math.floor(b.length / 2)].label) : null, h("span.grow"), h("span", null, b[b.length - 1].label)),
    );
  }

  // ----- comparar con otro log: solo lo nuevo -----

  compareMenu(x: number, y: number) {
    const others = app.ws.allTabs().filter((t) => t instanceof LogTab && t !== this) as LogTab[];
    const items: MenuItem[] = [{ title: true, label: "Mostrar solo lo nuevo frente a…" }];
    for (const o of others) items.push({ label: `${o.title()}${o.subtitle() ? " · " + o.subtitle() : ""}`, action: () => this.onlyNew(o) });
    items.push({ label: "Otro archivo de este equipo…", action: async () => {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const p = await open({ title: "Log de referencia (un día bueno)" });
      if (typeof p !== "string") return;
      const prev = app.ws.active;
      const o = await openLogLocal(p);
      if (prev) app.ws.activate(prev);
      if (o) this.onlyNew(o);
    } });
    contextMenu(x, y, items);
  }

  async onlyNew(base: LogTab) {
    if (!this.info || !base.info) return;
    this.statsEl.textContent = "Comparando…";
    try {
      // Espera su turno y deja sin efecto cualquier filtro que estuviera en marcha.
      const seq = ++this.filterSeq;
      const [mine, theirs] = [this.info.id, base.info.id];
      const run = this.filterTurn.catch(() => {}).then(() => api.logOnlyNew(mine, theirs));
      this.filterTurn = run;
      const fi = await run;
      if (seq !== this.filterSeq) return;
      this.filterInput.value = "";
      this.fInfo = fi;
      this.filtered = true;
      this.colorView = null;
      this.range = null;
      this.count = fi.matched;
      this.hl = null;
      this.onlyNewVs = base.title() + (base.subtitle() ? ` · ${base.subtitle()}` : "");
      this.dropLines();
      this.top = 0;
      this.renderStats();
      this.layout();
      toast(fi.matched ? `${fmtNum(fi.matched)} líneas con mensajes que no salen en «${base.title()}»` : "No hay tipos de mensaje nuevos");
    } catch (e) {
      toast(errMsg(e), "error");
      this.renderStats();
    }
  }

  private clearOnlyNew() {
    this.onlyNewVs = "";
    this.applyFilter();
  }

  // ----- fusionar varios logs por hora -----

  mergeMenu(x: number, y: number) {
    const others = app.ws.allTabs().filter((t) => t instanceof LogTab && t !== this && (t as LogTab).info) as LogTab[];
    if (!others.length) return toast("Abre antes los otros logs (p. ej. MX-ONE y MiCollab) y vuelve aquí");
    const chosen = new Set<LogTab>();
    const list = h("div", { style: { display: "flex", flexDirection: "column", gap: "6px" } },
      ...others.map((o) => {
        const cb = h("input", { type: "checkbox", onchange: () => (cb.checked ? chosen.add(o) : chosen.delete(o)) }) as HTMLInputElement;
        return h("label.check", null, cb, `${o.title()}${o.subtitle() ? " · " + o.subtitle() : ""}`);
      }));
    const d = h("div.dialog.small", null,
      h("h2", null, "Fusionar por hora"),
      h("p", null, `Junta «${this.title()}» con los logs que marques, ordenando las líneas por su hora. Cada línea lleva delante de qué log viene.`),
      list,
      h("div.buttons", null, h("span.grow"),
        h("button.btn", { onclick: () => close() }, "Cancelar"),
        h("button.btn.primary", { onclick: async () => {
          if (!chosen.size) return;
          close();
          const tabs = [this, ...chosen];
          try {
            const info = await api.logOpenMerged(tabs.map((t) => t.info!.id), tabs.map((t) => t.subtitle() || t.title()));
            const t = new LogTab(info.display, { kind: "local", path: info.display });
            t.usePreopened(info);
            app.ws.addTab(t);
            await t.load();
            app.ws.changed();
          } catch (e) {
            toast(errMsg(e), "error");
          }
        } }, "Fusionar")));
    const close = modal(d);
    void x; void y;
  }

  // ----- marcadores con notas -----

  toggleBookmarks(force?: boolean) {
    this.bookmarksOpen = force ?? !this.bookmarksOpen;
    this.bmEl.style.display = this.bookmarksOpen ? "" : "none";
    if (this.bookmarksOpen) this.renderBookmarks();
    app.toolbar.render();
  }

  /** Ctrl+F2: marca (o desmarca) la línea elegida y pide una nota. */
  async toggleBookmark(n = this.focusLine) {
    if (!n) return toast("Haz clic en una línea primero");
    const i = this.bookmarks.findIndex((b) => b.n === n);
    if (i >= 0) {
      this.bookmarks.splice(i, 1);
    } else {
      const line = (await api.logContext(this.info!.id, n, 0, 0).catch(() => []))[0];
      const note = await prompt(`Marcador en la línea ${fmtNum(n)}`, "Nota (opcional)", "", { okLabel: "Marcar" });
      if (note === null) return;
      this.bookmarks.push({ n, note, text: line?.text || "" });
      this.bookmarks.sort((a, b) => a.n - b.n);
    }
    this.persistBookmarks();
    this.toggleBookmarks(true);
    this.paint();
  }

  nextBookmark(dir: 1 | -1) {
    if (!this.bookmarks.length) return;
    const cur = this.focusLine || 0;
    const list = dir > 0 ? this.bookmarks : [...this.bookmarks].reverse();
    const b = list.find((x) => (dir > 0 ? x.n > cur : x.n < cur)) || list[0];
    this.jumpToLine(b.n);
  }

  private persistBookmarks() {
    storeBookmarks(this.bmKey(), this.bookmarks);
  }

  private renderBookmarks() {
    const el = this.bmEl;
    clear(el);
    el.appendChild(h("div.fh", null, h("div", { style: { display: "flex", alignItems: "center", gap: "8px" } },
      svg(I.bookmark), h("b", null, `Marcadores (${this.bookmarks.length})`), h("span.grow"),
      iconButton(I.x, "Cerrar", null, () => this.toggleBookmarks(false), "icon-btn"))));
    const body = h("div.fb");
    if (!this.bookmarks.length) body.appendChild(h("div.side-note", null, "Haz clic en una línea y pulsa Ctrl+F2 (o clic en su número) para marcarla con una nota. Luego expórtalas a un informe."));
    for (const b of this.bookmarks) {
      const note = h("textarea.bm-note", { rows: "2", placeholder: "Nota…" }) as HTMLTextAreaElement;
      note.value = b.note;
      note.onchange = () => {
        b.note = note.value;
        this.persistBookmarks();
      };
      body.appendChild(h("div.fcard.bm", null,
        h("div.ft", null, h("button.bm-line", { onclick: () => this.jumpToLine(b.n) }, `Línea ${fmtNum(b.n)}`),
          h("span.grow"), iconButton(I.trash, "Quitar marcador", null, () => this.toggleBookmark(b.n), "icon-btn")),
        h("div.fcode", null, b.text),
        note));
    }
    el.appendChild(body);
    if (this.bookmarks.length) {
      el.appendChild(h("div.ff", null,
        h("button.btn.small", { onclick: () => this.exportBookmarks("md") }, svg(I.note), "Exportar a .md"),
        h("button.btn.small", { onclick: () => this.exportBookmarks("pdf") }, svg(I.download), "PDF")));
    }
  }

  private bookmarksMd(): string {
    const out = [
      `# Informe · ${this.display}`,
      "",
      `- Fecha: ${new Date().toLocaleString("es-ES")}`,
      `- Líneas marcadas: ${this.bookmarks.length}`,
      "",
    ];
    for (const b of this.bookmarks) {
      out.push(`## Línea ${b.n}`, "", "```", b.text, "```", "");
      if (b.note.trim()) out.push(b.note.trim(), "");
    }
    return out.join("\n");
  }

  private async exportBookmarks(kind: "md" | "pdf") {
    const md = this.bookmarksMd();
    if (kind === "md") {
      const name = `informe-${basename(this.source.path)}-${new Date().toISOString().slice(0, 10)}.md`;
      const path = await saveDialog({ defaultPath: name, filters: [{ name: "Markdown", extensions: ["md"] }] });
      if (!path) return;
      try {
        await api.writeText(path, md + "\n", "utf-8", "CRLF");
        await app.ws.openLocal(path);
      } catch (e) {
        toast(errMsg(e), "error");
      }
      return;
    }
    // PDF: se imprime una página con el informe; en el diálogo elige «Microsoft Print to PDF» o «Guardar como PDF».
    const frame = h("iframe", { style: { position: "fixed", width: "0", height: "0", border: "0", right: "0", bottom: "0" } }) as HTMLIFrameElement;
    document.body.appendChild(frame);
    const doc = frame.contentDocument!;
    doc.open();
    doc.write(`<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Informe ${basename(this.source.path)}</title><style>
      body{font:12pt/1.45 "Segoe UI",Inter,system-ui,sans-serif;color:#1d1d1f;margin:24mm 18mm}
      h1{font-size:18pt;margin:0 0 8pt}h2{font-size:12pt;margin:16pt 0 4pt}
      pre{background:#f2f2f5;border-radius:6px;padding:8pt;white-space:pre-wrap;word-break:break-all;font:9.5pt Consolas,monospace}
      ul{padding-left:16pt}</style></head><body>${renderMarkdown(md)}</body></html>`);
    doc.close();
    setTimeout(() => {
      frame.contentWindow?.focus();
      frame.contentWindow?.print();
      setTimeout(() => frame.remove(), 1000);
    }, 200);
  }

  // ----- líneas marcadas con color (como el editor) -----

  private markCount(c: number) {
    let n = 0;
    for (const m of this.marks.values()) if (c < 0 || m.c === c) n++;
    return n;
  }

  /** Líneas de la vista entre dos posiciones (también las que no están a la vista). */
  private async linesAt(a: number, b: number): Promise<LogLine[]> {
    const end = Math.min(b, a + MAX_MARK - 1, this.count - 1);
    if (b > end && end === a + MAX_MARK - 1) toast(`Son muchas líneas: solo se usan las primeras ${fmtNum(MAX_MARK)}`);
    if (this.colorView !== null) return this.colorLines.slice(a, end + 1);
    const out: LogLine[] = [];
    while (a <= end) {
      const part = await api.logLines(this.info!.id, a, Math.min(2000, end - a + 1), this.filtered);
      if (!part.length) break;
      out.push(...part);
      a += part.length;
    }
    return out;
  }

  private chosen(): Promise<LogLine[]> {
    return this.range ? this.linesAt(Math.min(this.range.a, this.range.b), Math.max(this.range.a, this.range.b)) : Promise.resolve([]);
  }

  /** Pinta unas líneas; si ya eran todas de ese color, se lo quita. c < 0 lo quita siempre. */
  private paintLines(lines: LogLine[], c: number) {
    if (!lines.length) return void toast("Haz clic en una línea primero (Mayús+clic: hasta otra)");
    const off = c < 0 || lines.every((l) => this.marks.get(l.n)?.c === c);
    for (const l of lines) off ? this.marks.delete(l.n) : this.marks.set(l.n, { c, text: l.text });
    this.keepMarks();
    if (this.colorView !== null) return this.showColor(this.colorView);
    this.renderStats();
    this.paint();
  }

  private async copyLines(lines: LogLine[]) {
    if (!lines.length) return;
    toast((await writeClip(lines.map((l) => l.text).join("\n"))) ? `${fmtNum(lines.length)} ${lines.length === 1 ? "línea copiada" : "líneas copiadas"}` : "No se pudo copiar");
  }

  /** Enseña solo las líneas de un color (-1: todas las marcadas; null: todo). */
  showColor(c: number | null) {
    if (c !== null && !this.markCount(c)) {
      if (this.markCount(-1)) c = -1;
      else {
        if (this.colorView === null) toast("No hay líneas marcadas. Haz clic en una (Mayús+clic: hasta otra) y pulsa Ctrl+1 a Ctrl+8.", "info", 5000);
        c = null;
      }
    }
    if (c === null && this.colorView === null) return;
    this.closeContext();
    if (c !== null) this.setFollow(false);
    this.colorView = c;
    this.range = null;
    if (c === null) {
      this.colorLines = [];
      this.count = this.filtered ? this.fInfo?.matched ?? 0 : this.info?.lines ?? 0;
      // Vuelve a la línea que se estaba mirando (con un filtro no se sabe en qué posición cae).
      this.top = !this.filtered && this.focusLine ? this.focusLine - 1 - Math.floor(this.visible() / 2) : 0;
      this.top = Math.max(0, Math.min(this.top, this.maxTop()));
    } else {
      this.colorLines = [...this.marks].filter(([, m]) => c! < 0 || m.c === c).map(([n, m]) => ({ n, text: m.text })).sort((a, b) => a.n - b.n);
      this.count = this.colorLines.length;
      this.top = Math.min(this.top, this.maxTop());
    }
    this.renderStats();
    this.layout();
  }

  private lineMenu(e: MouseEvent, line: LogLine, i: number) {
    e.preventDefault();
    e.stopPropagation();
    const r = this.range;
    if (!r || i < Math.min(r.a, r.b) || i > Math.max(r.a, r.b)) this.pick(line, i, false);
    const sel = window.getSelection();
    const text = sel && !sel.isCollapsed && this.rows.contains(sel.anchorNode) ? sel.toString() : "";
    const colors = (fn: () => Promise<LogLine[]>) => MARK_COLORS.map(([sw, name], c) => ({ label: name, key: fn === chosen ? `Ctrl+${c + 1}` : undefined, swatch: sw, action: async () => this.paintLines(await fn(), c) }));
    const chosen = () => this.chosen();
    contextMenu(e.clientX, e.clientY, [
      ...(text ? [{ label: "Copiar el texto seleccionado", key: "Ctrl+C", action: () => { writeClip(text); } }] : []),
      { label: "Copiar la línea o líneas elegidas", action: async () => this.copyLines(await this.chosen()) },
      { separator: true, label: "" },
      { label: "Marcar líneas con color", items: [...colors(chosen), { separator: true, label: "" }, { label: "Quitar el color de estas líneas", action: async () => this.paintLines(await this.chosen(), -1) }] },
      ...(this.filtered && this.colorView === null ? [{ label: "Marcar todo lo filtrado", items: colors(() => this.linesAt(0, this.count - 1)) }] : []),
      { label: "Ver solo las líneas marcadas", disabled: !this.marks.size, items: [
        { label: `Todas las marcadas (${fmtNum(this.marks.size)})`, key: "Ctrl+9", action: () => this.showColor(-1) },
        ...MARK_COLORS.flatMap(([sw, name], c) => (this.markCount(c) ? [{ label: `${name} (${fmtNum(this.markCount(c))})`, swatch: sw, action: () => this.showColor(c) }] : [])),
      ] },
      { label: "Quitar todos los colores", disabled: !this.marks.size, action: () => {
        this.marks.clear();
        this.keepMarks();
        if (this.colorView !== null) this.showColor(null);
        this.renderStats();
        this.paint();
      } },
      { separator: true, label: "" },
      { label: "Marcador con nota", key: "Ctrl+F2", action: () => this.toggleBookmark(line.n) },
    ]);
  }

  private pick(line: LogLine, i: number, extend: boolean) {
    this.range = { a: extend && this.range ? this.range.a : i, b: i };
    this.focusLine = line.n;
    app.ws.changed();
    this.rows.querySelectorAll<HTMLElement>(".lrow").forEach((r) => {
      const at = Number(r.dataset.i);
      r.classList.toggle("focus", r.dataset.i !== undefined && at >= Math.min(this.range!.a, i) && at <= Math.max(this.range!.a, i));
    });
  }

  // ----- desplazamiento virtual -----

  private visible() {
    return Math.max(1, Math.floor((this.scroller.clientHeight || 600) / ROW));
  }

  private maxTop() {
    return Math.max(0, this.count - this.visible() + 1);
  }

  private layout() {
    const h = Math.min(this.count * ROW + ROW, MAX_PX);
    this.inner.style.height = `${h}px`;
    this.syncScrollbar();
    this.paint();
  }

  private syncScrollbar() {
    const range = this.inner.offsetHeight - this.scroller.clientHeight;
    const mt = this.maxTop();
    this.scrollLock = true;
    this.scroller.scrollTop = mt ? (this.top / mt) * range : 0;
    requestAnimationFrame(() => (this.scrollLock = false));
  }

  private onScroll() {
    this.rows.style.top = `${this.scroller.scrollTop}px`;
    if (this.scrollLock) return;
    const range = this.inner.offsetHeight - this.scroller.clientHeight;
    this.top = range > 0 ? Math.round((this.scroller.scrollTop / range) * this.maxTop()) : 0;
    if (this.following && this.top < this.maxTop() - 1) this.setFollow(false);
    this.paint();
  }

  private onWheel(e: WheelEvent) {
    if (Math.abs(e.deltaY) < Math.abs(e.deltaX) || e.shiftKey) return;
    e.preventDefault();
    const lines = e.deltaMode === 1 ? e.deltaY : e.deltaY / ROW;
    this.scrollTo(this.top + Math.round(lines * 1.5 || Math.sign(e.deltaY)));
  }

  private onKey(e: KeyboardEvent) {
    const ctrl = (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey;
    if (ctrl && e.key >= "1" && e.key <= "9") {
      e.preventDefault();
      if (e.key === "9") this.showColor(this.colorView === null ? -1 : null);
      else this.chosen().then((l) => this.paintLines(l, Number(e.key) - 1)).catch((x) => toast(errMsg(x), "error"));
      return;
    }
    if (e.key === "Escape" && this.colorView !== null) return this.showColor(null);
    const v = this.visible();
    const map: Record<string, number> = { ArrowDown: 1, ArrowUp: -1, PageDown: v - 1, PageUp: -(v - 1) };
    if (e.key in map) this.scrollTo(this.top + map[e.key]);
    else if (e.key === "Home" && e.ctrlKey) this.scrollTo(0);
    else if (e.key === "End" && e.ctrlKey) this.scrollTo(this.maxTop());
    else return;
    e.preventDefault();
  }

  scrollTo(top: number) {
    this.top = Math.max(0, Math.min(Math.round(top), this.maxTop()));
    if (this.following && this.top < this.maxTop() - 1) this.setFollow(false);
    this.syncScrollbar();
    this.rows.style.top = `${this.scroller.scrollTop}px`;
    this.paint();
  }

  private async fetchChunk(ci: number) {
    if (!this.info || this.pending.has(ci)) return;
    this.pending.add(ci);
    const gen = this.gen;
    try {
      const lines = await api.logLines(this.info.id, ci * CHUNK, CHUNK, this.filtered);
      if (gen !== this.gen || this.closed) return;
      this.cache.set(ci, lines);
      if (this.cache.size > 60) {
        const first = this.cache.keys().next().value as number;
        this.cache.delete(first);
      }
      this.paint();
    } catch {
    } finally {
      if (gen === this.gen) this.pending.delete(ci);
    }
  }

  private paint() {
    if (this.ctxView) return;
    const v = this.visible() + 1;
    const first = this.top;
    const out: HTMLElement[] = [];
    for (let i = first; i < Math.min(first + v, this.count); i++) {
      if (this.colorView !== null) {
        out.push(this.lineRow(this.colorLines[i], "", i));
        continue;
      }
      const ci = Math.floor(i / CHUNK);
      const chunk = this.cache.get(ci);
      if (!chunk) {
        this.fetchChunk(ci);
        out.push(h("div.lrow", null, h("span.ln", null, ""), h("span.lt", null, "")));
        continue;
      }
      const line = chunk[i - ci * CHUNK];
      if (!line) continue;
      out.push(this.lineRow(line, "", i));
    }
    // El ancho no baja al pasar a líneas más cortas: la barra de abajo no salta.
    this.inner.style.minWidth = `calc(116px + ${this.longest}ch)`;
    clear(this.rows);
    this.rows.append(...out);
    this.rows.style.top = `${this.scroller.scrollTop}px`;
  }

  /** i = posición en la vista (sin ella, la fila no se puede elegir para marcar). */
  private lineRow(line: LogLine, cls = "", i = -1): HTMLElement {
    if (i >= 0) this.longest = Math.max(this.longest, Math.min(line.text.length, 20_000));
    const lvl = levelOf(line.text);
    const lt = h("span.lt");
    // El día va muy apagado y la hora algo menos, para que resalte el mensaje.
    const [day, time] = stampOf(line.text);
    const put = (from: number, to: number) => {
      for (const [a, b, tag] of [[0, day, "span.ld"], [day, time, "span.lh"], [time, Infinity, ""]] as const) {
        const x = line.text.slice(Math.max(from, a), Math.min(to, b));
        if (x && Math.max(from, a) < Math.min(to, b)) lt.append(tag ? h(tag, null, x) : x);
      }
    };
    const followRe = follow().re;
    const re = this.hl || followRe;
    if (re && line.text.length < 4000) {
      this.hl = re;
      re.lastIndex = 0;
      let last = 0;
      let m: RegExpExecArray | null;
      let guard = 0;
      while ((m = this.hl.exec(line.text)) && guard++ < 50) {
        if (m[0] === "") {
          this.hl.lastIndex++;
          continue;
        }
        put(last, m.index);
        lt.append(h("mark", null, m[0]));
        last = m.index + m[0].length;
      }
      put(last, line.text.length);
      if (this.hl === followRe && re !== this.hl) this.hl = null;
    } else put(0, line.text.length);
    if (re === followRe && this.hl === followRe) this.hl = this.realHl;
    const bm = this.bookmarks.find((b) => b.n === line.n);
    const mk = this.marks.get(line.n);
    const r = this.range;
    const on = i >= 0 && r ? i >= Math.min(r.a, r.b) && i <= Math.max(r.a, r.b) : line.n === this.focusLine;
    return h(`div.lrow${lvl ? "." + lvl : ""}${cls}${on ? ".focus" : ""}${bm ? ".bm" : ""}${mk ? `.cm-lmk.cm-lmk-${mk.c}` : ""}`, {
      "data-i": i >= 0 ? String(i) : undefined,
      oncontextmenu: i >= 0 ? (e: MouseEvent) => this.lineMenu(e, line, i) : undefined,
      // Mayús+clic elige líneas: sin esto, el navegador seleccionaría también el texto.
      onmousedown: i >= 0 ? (e: MouseEvent) => { if (e.shiftKey && e.button === 0) { e.preventDefault(); this.scroller.focus({ preventScroll: true }); } } : undefined,
      title: bm?.note || undefined,
      onclick: (e: MouseEvent) => {
        if (i >= 0) return this.pick(line, i, e.shiftKey);
        this.focusLine = line.n;
        app.ws.changed();
        this.rows.querySelectorAll(".lrow.focus").forEach((r) => r.classList.remove("focus"));
      },
      ondblclick: () => {
        if (this.filtered || this.colorView !== null) this.jumpToLine(line.n);
      },
    }, h("span.ln", { title: "Clic: marcador con nota", onclick: (e: MouseEvent) => { e.stopPropagation(); this.focusLine = line.n; this.toggleBookmark(line.n); } }, fmtNum(line.n)), lt);
  }

  private realHl: RegExp | null = null;
  /** Vuelve a pintar con el término que se sigue. */
  refreshFollow() {
    this.renderStats();
    this.paint();
  }

  /** Sale del filtro y va a una línea concreta del archivo completo. */
  async jumpToLine(n: number) {
    this.showColor(null);
    this.range = null;
    if (this.filtered) {
      this.filterInput.value = "";
      await this.applyFilter();
    }
    this.closeContext();
    this.focusLine = n;
    this.scrollTo(n - 1 - Math.floor(this.visible() / 2));
    app.ws.changed();
  }

  // ----- seguir el final -----

  setFollow(on: boolean) {
    if (on) this.showColor(null);
    this.following = on;
    this.followNote.style.display = on ? "" : "none";
    this.el.querySelectorAll<HTMLElement>(".log-filter .chip").forEach((b) => {
      if (b.textContent === "Seguir el final") b.setAttribute("aria-pressed", String(on));
    });
    clearInterval(this.followTimer);
    if (on) {
      this.scrollTo(this.maxTop());
      this.followTimer = window.setInterval(() => this.poll(), Math.max(1, settings.logFollowSeconds) * 1000);
      this.poll();
    }
  }

  private polling = false;
  private async poll() {
    if (!this.info || this.polling) return;
    this.polling = true;
    try {
      const r = await api.logRefresh(this.info.id);
      if (r.grew) {
        this.info.lines = r.lines;
        this.info.size = r.size;
        if (this.colorView === null) this.count = this.filtered ? r.matched : r.lines;
        // El archivo ha empezado de nuevo: los números de línea ya no son los mismos.
        if (r.rotated) { this.marks.clear(); this.range = null; }
        if (this.fInfo) this.fInfo.total = r.lines;
        this.buckets = null;
        this.gen++;
        this.pending.clear();
        // descarta los bloques del final para volver a pedirlos
        const lastChunk = Math.floor(Math.max(0, this.count - 1) / CHUNK);
        for (const k of [...this.cache.keys()]) if (k >= lastChunk - 1 || r.rotated) this.cache.delete(k);
        if (this.following) this.top = this.maxTop();
        this.renderStats();
        this.layout();
      }
    } catch (e) {
      this.setFollow(false);
      toast(`Se dejó de seguir el archivo: ${errMsg(e)}`, "error");
    } finally {
      this.polling = false;
    }
  }

  // ----- Buscar fallos (maqueta 12) -----

  toggleFaults(force?: boolean) {
    this.faultsOpen = force ?? !this.faultsOpen;
    this.faultsEl.style.display = this.faultsOpen ? "" : "none";
    if (this.faultsOpen) this.renderFaults();
    else this.closeContext();
    app.toolbar.render();
  }

  private async profileMenu(x: number, y: number) {
    const profiles = await loadProfiles();
    contextMenu(x, y, [
      { title: true, label: "Perfil de este log" },
      ...profiles.map((p) => ({ label: (p.id === this.profile?.id ? "✓ " : "   ") + p.name, action: () => {
        this.profile = p;
        this.profileReason = "elegido a mano";
        this.report = null;
        this.renderFaults();
        app.ws.changed();
      } })),
      { separator: true, label: "" },
      { label: "Editar perfiles…", action: () => import("./settingsview").then((m) => m.openSettings("perfiles")) },
    ]);
  }

  private renderFaults() {
    const el = this.faultsEl;
    clear(el);
    const p = this.profile;
    const periodBtns = (["1h", "24h", "7d", "all"] as const).map((v) =>
      h("button", { "aria-pressed": String(this.period === v), onclick: () => {
        this.period = v;
        this.renderFaults();
      } }, { "1h": "1 h", "24h": "24 h", "7d": "7 días", all: "Todo" }[v]));
    const head = h("div.fh", null,
      h("div.profile-card", null,
        svg(I.faults),
        h("div.pc-t", null, h("span", null, "Perfil"), h("b", null, p ? p.name : "Ninguno"), h("span", null, this.profileReason)),
        h("button.btn.small", { onclick: (e: MouseEvent) => this.profileMenu(e.clientX - 160, e.clientY + 10) }, "Cambiar perfil"),
      ),
      h("div", { style: { display: "flex", alignItems: "center", gap: "8px" } },
        h("span", { style: { fontSize: "12px", color: "var(--muted)" } }, "Últimas"),
        h("div.segmented", { role: "group", "aria-label": "Periodo" }, ...periodBtns),
        h("span.grow"),
        h("button.btn.primary.small", { onclick: () => this.findFaults(), disabled: !p || !p.groups.length }, "Buscar fallos"),
      ),
    );
    el.appendChild(head);
    const body = h("div.fb");
    if (p && !p.groups.length) {
      body.appendChild(h("div.side-note", null, "Este perfil aún no tiene patrones. Ábrelo en Ajustes › Perfiles de logs y añade grupos con texto de un log real."));
    } else if (!this.report) {
      body.appendChild(h("div.side-note", null, "Pulsa «Buscar fallos» para agrupar lo que encuentre el perfil en este registro. Los grupos marcados «Supuesto» están por confirmar con logs reales."));
    } else if (!this.report.groups.length) {
      body.appendChild(h("div.side-note", null, `Sin fallos en el periodo elegido (${fmtNum(this.report.scanned)} líneas revisadas).`));
    } else {
      body.appendChild(h("div", { style: { display: "flex", gap: "8px", fontSize: "12px", color: "var(--muted)", padding: "0 2px 4px" } },
        h("b", { style: { color: "var(--text)" } }, `${this.report.groups.length} tipos de fallo`),
        h("span", null, `${fmtNum(this.report.linesWithFaults)} líneas ${this.periodLabel()}`)));
      for (const g of this.report.groups) {
        body.appendChild(h(`button.fcard${this.selGroup?.name === g.name ? ".sel" : ""}`, { onclick: () => this.showGroup(g) },
          h("div.ft", null,
            h(`span.fcount.sev-${g.severity}`, { title: g.severity }, fmtNum(g.count)),
            h("span.fname", null, g.name),
            h(`span.origin.${g.origin}`, null, g.origin),
            h("span.ftime", null, g.lastTime)),
          g.sample ? h("div.fcode", null, g.sample) : null,
          g.nextStep ? h("div.fnext", null, "Siguiente paso: ", h("code", null, g.nextStep)) : null,
        ));
      }
    }
    el.appendChild(body);
    if (this.report?.groups.length) {
      el.appendChild(h("div.ff", null,
        h("button.btn.small", { onclick: () => this.copySummary() }, svg(I.copy), "Copiar resumen"),
        h("button.btn.small", { onclick: () => this.saveNote() }, svg(I.note), "Guardar como nota .md"),
      ));
    }
  }

  private periodLabel() {
    return { "1h": "en 1 h", "24h": "en 24 h", "7d": "en 7 días", all: "en todo el registro" }[this.period] || "";
  }

  async findFaults() {
    if (!this.info || !this.profile) return;
    const body = this.faultsEl.querySelector(".fb");
    if (body) {
      clear(body);
      body.appendChild(h("div.side-note", null, "Buscando…"));
    }
    try {
      this.report = await api.logFindFaults(this.info.id, this.profile.groups, this.period);
      this.selGroup = null;
      this.closeContext();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    this.renderFaults();
  }

  private groupSeq = 0;
  private async showGroup(g: FaultGroup) {
    if (!this.info) return;
    const seq = ++this.groupSeq;
    const id = this.info.id;
    this.selGroup = g;
    this.ctxIndex = 0;
    this.renderFaults();
    const hits = g.lines.slice(-200);
    const view = h("div", { style: { padding: "0 0 40px" } });
    const header = h("div", { style: { position: "sticky", top: "0", zIndex: "2", display: "flex", alignItems: "center", gap: "8px", padding: "8px 12px", background: "var(--bg-tabs)", borderBottom: "1px solid var(--border)", fontFamily: "var(--font-ui)", fontSize: "12.5px" } },
      h("b", null, g.name),
      h("span", { style: { color: "var(--muted)" } }, `· ${fmtNum(g.count)} coincidencias${g.count > hits.length ? ` (se muestran las últimas ${hits.length})` : ""} con 5 líneas de contexto`),
      h("span.grow"),
      iconButton(I.up(11), "Coincidencia anterior", null, () => this.stepCtx(-1), "btn-sq"),
      iconButton(I.down(11), "Coincidencia siguiente", null, () => this.stepCtx(1), "btn-sq"),
      h("button.btn.small", { onclick: () => this.closeContext() }, "Volver al registro"),
    );
    view.appendChild(header);
    // Contexto: 2 líneas antes y 2 después de cada coincidencia, uniendo bloques cercanos.
    const blocks: [number, number][] = [];
    for (const n of hits) {
      const a = Math.max(1, n - 2), b = n + 2;
      const last = blocks[blocks.length - 1];
      if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
      else blocks.push([a, b]);
    }
    const hitSet = new Set(hits);
    // De 8 en 8: hasta 200 consultas una detrás de otra tardaban mucho.
    const texts: LogLine[][] = [];
    for (let i = 0; i < blocks.length; i += 8) {
      texts.push(...await Promise.all(blocks.slice(i, i + 8).map(([a, b]) => api.logContext(id, a, 0, b - a).catch(() => [] as LogLine[]))));
      // Se ha elegido otro grupo o se ha cerrado: esto ya no hace falta.
      if (seq !== this.groupSeq || this.closed) return;
    }
    for (const lines of texts) {
      const blk = h("div", { style: { borderBottom: "1px dashed var(--border)", padding: "4px 0" } });
      for (const l of lines) {
        const row = this.lineRow(l, hitSet.has(l.n) ? ".hit" : "");
        row.addEventListener("dblclick", () => this.jumpToLine(l.n));
        if (hitSet.has(l.n)) row.dataset.hit = "1";
        blk.appendChild(row);
      }
      view.appendChild(blk);
    }
    this.bodyEl.querySelector("[data-ctx]")?.remove();
    this.ctxView = view;
    this.scroller.style.display = "none";
    const wrap = h("div.log-scroll", { "data-ctx": "1" }, view);
    this.bodyEl.insertBefore(wrap, this.faultsEl);
    this.stepCtx(0);
  }

  private stepCtx(d: number) {
    if (!this.ctxView) return;
    const hits = Array.from(this.ctxView.querySelectorAll<HTMLElement>("[data-hit]"));
    if (!hits.length) return;
    this.ctxIndex = Math.max(0, Math.min(hits.length - 1, this.ctxIndex + d));
    hits.forEach((x) => x.classList.remove("focus"));
    hits[this.ctxIndex].classList.add("focus");
    hits[this.ctxIndex].scrollIntoView({ block: "center" });
  }

  private closeContext() {
    this.groupSeq++;
    if (!this.ctxView) return;
    this.ctxView = null;
    this.bodyEl.querySelector("[data-ctx]")?.remove();
    this.scroller.style.display = "";
    this.selGroup = null;
    if (this.faultsOpen) this.renderFaults();
    this.layout();
  }

  private summary(): string {
    const r = this.report;
    if (!r) return "";
    const lines = [
      `# Fallos en ${this.display}`,
      "",
      `- Perfil: ${this.profile?.name} (${this.profileReason})`,
      `- Periodo: ${this.periodLabel()}`,
      `- Fecha del análisis: ${new Date().toLocaleString("es-ES")}`,
      "",
      "| Fallo | Veces | Última | Gravedad | Origen | Siguiente paso |",
      "|---|---|---|---|---|---|",
      ...r.groups.map((g) => `| ${g.name} | ${g.count} | ${g.lastTime} | ${g.severity} | ${g.origin} | ${g.nextStep ? "`" + g.nextStep + "`" : ""} |`),
      "",
      "Los grupos «Supuesto» están por confirmar con logs reales.",
    ];
    return lines.join("\n");
  }

  private async copySummary() {
    await writeClip(this.summary());
    toast("Resumen copiado");
  }

  private async saveNote() {
    const name = `fallos-${basename(this.source.path)}-${new Date().toISOString().slice(0, 10)}.md`;
    const path = await saveDialog({ defaultPath: name, filters: [{ name: "Markdown", extensions: ["md"] }] });
    if (!path) return;
    try {
      await api.writeText(path, this.summary() + "\n", "utf-8", "CRLF");
      await app.ws.openLocal(path);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  onShow() {
    requestAnimationFrame(() => this.layout());
  }

  dispose() {
    this.closed = true;
    clearInterval(this.followTimer);
    this.ro.disconnect();
    if (this.info) api.logClose(this.info.id).catch(() => {});
  }

  /** Menú «Más» de la barra: comparar, fusionar, seguir, exportar. */
  moreMenu(x: number, y: number) {
    contextMenu(x, y, [
      { label: "Línea de tiempo (errores por hora)", action: () => this.toggleTimeline() },
      { label: "Solo lo nuevo frente a otro log…", action: () => this.compareMenu(x, y) },
      { label: "Fusionar por hora con otros logs…", action: () => this.mergeMenu(x, y) },
      { label: "Seguir un número o extensión…", action: () => followNumber() },
      { separator: true, label: "" },
      { label: "Marcadores y notas", key: "Ctrl+F2", action: () => this.toggleBookmarks() },
      { label: "Exportar marcadores a .md", action: () => this.exportBookmarks("md"), disabled: !this.bookmarks.length },
      { label: "Exportar marcadores a PDF", action: () => this.exportBookmarks("pdf"), disabled: !this.bookmarks.length },
      { separator: true, label: "" },
      { label: "Abrir como texto (editable)", action: () => this.source.kind === "local" ? app.ws.openLocal(this.source.path, { asText: true }) : app.ws.openRemote(this.source.connId, this.source.connName, this.source.path, { asText: true }) },
    ]);
  }
}

export async function openLogLocal(path: string): Promise<LogTab | null> {
  const key = `log:${path.toLowerCase()}`;
  const ex = app.ws.find(key);
  if (ex) {
    app.ws.activate(ex);
    return ex as LogTab;
  }
  const t = new LogTab(path, { kind: "local", path });
  try {
    app.ws.addTab(t);
    await t.load();
    app.ws.changed();
    return t;
  } catch {
    app.ws.closeTab(t, true);
    return null;
  }
}

export async function openLogRemote(connId: string, connName: string, path: string): Promise<LogTab | null> {
  const key = `log:${connId}:${path}`;
  const ex = app.ws.find(key);
  if (ex) {
    app.ws.activate(ex);
    return ex as LogTab;
  }
  const kind = app.remote.conns.find((c) => c.id === connId)?.kind;
  const t = new LogTab(`${connName}:${path}`, { kind: "remote", connId, connName, path }, kind);
  toast(`Descargando ${basename(path)} de ${connName}…`);
  try {
    app.ws.addTab(t);
    await t.load();
    app.ws.changed();
    return t;
  } catch {
    app.ws.closeTab(t, true);
    return null;
  }
}
