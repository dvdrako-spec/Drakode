// Visor de registros grandes (solo lectura): filtro, seguir el final y Buscar fallos.
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api, Bucket, FaultGroup, FaultReport, FilterInfo, LogInfo, LogLine, Profile } from "./api";
import { app } from "./app";
import { I } from "./icons";
import { settings } from "./settings";
import { contextMenu, iconButton, MenuItem, modal, prompt, toast } from "./ui";
import { basename, clear, errMsg, fmtNum, fmtSize, h, svg } from "./util";
import { renderMarkdown } from "./markdown";
import { CustomTab, StatusItem, TabRef } from "./workspace";

/** Número o extensión que se sigue en todos los logs abiertos (se resalta). */
let followTerm = "";
let followRe: RegExp | null = null;

interface Bookmark { n: number; note: string; text: string }
let bookmarksStore: Record<string, Bookmark[]> | null = null;
async function loadBookmarks(): Promise<Record<string, Bookmark[]>> {
  if (!bookmarksStore) bookmarksStore = (await api.loadStore<Record<string, Bookmark[]>>("bookmarks").catch(() => null)) || {};
  return bookmarksStore;
}
function saveBookmarks() {
  if (bookmarksStore) api.saveStore("bookmarks", bookmarksStore).catch(() => {});
}

const ROW = 22;
const CHUNK = 200;
const MAX_PX = 8_000_000;

let profilesCache: Profile[] | null = null;
export async function loadProfiles(force = false): Promise<Profile[]> {
  if (!profilesCache || force) profilesCache = await api.profilesLoad();
  return profilesCache;
}
export function invalidateProfiles() {
  profilesCache = null;
}

function globToRe(glob: string): RegExp {
  const g = glob.replace(/\\/g, "/");
  const body = g.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  const anchored = g.startsWith("/") || g.startsWith("*") || /^[a-z]:/i.test(g) ? `^${body}$` : `(^|/)${body}$`;
  return new RegExp(anchored, "i");
}

export function detectProfile(profiles: Profile[], path: string, connKind?: string): { profile: Profile | null; reason: string } {
  const p = path.replace(/\\/g, "/");
  const byPath = (pr: Profile) => pr.rules.paths.some((g) => globToRe(g).test(p));
  const byKind = (pr: Profile) => !!connKind && pr.rules.connKinds.includes(connKind);
  // 1) ruta y tipo de equipo; 2) ruta en perfiles sin tipo; 3) tipo de equipo; 4) genérico
  let m = profiles.find((pr) => byPath(pr) && byKind(pr));
  if (m) return { profile: m, reason: "detectado por la ruta y el tipo de equipo" };
  m = profiles.find((pr) => byPath(pr) && pr.rules.connKinds.length === 0 && pr.id !== "generic");
  if (m) return { profile: m, reason: "detectado por la ruta" };
  m = profiles.find((pr) => byPath(pr) && pr.rules.connKinds.length > 0 && (!connKind || connKind === "generic"));
  if (m) return { profile: m, reason: "detectado por la ruta (confírmalo)" };
  m = profiles.find((pr) => byKind(pr) && pr.groups.length > 0);
  if (m) return { profile: m, reason: "por el tipo de equipo" };
  m = profiles.find((pr) => pr.id === "generic") || profiles[0] || null;
  return { profile: m, reason: "perfil por defecto" };
}

function levelOf(text: string): "err" | "warn" | "" {
  if (/\b(error|err|crit|critical|fatal|alert|emerg)\b/i.test(text)) return "err";
  if (/\b(warn|warning)\b/i.test(text)) return "warn";
  return "";
}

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
  private hl: RegExp | null = null;
  private opts = { regex: false, case: false, invert: false };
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
    new ResizeObserver(() => this.layout()).observe(this.scroller);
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
    api.logFilter(this.info.id, "", false, false, false).then((fi) => {
      if (!this.filtered) {
        this.fInfo = fi;
        this.renderStats();
      }
    }).catch(() => {});
    // El análisis de fallos NO se lanza solo: botón «Buscar fallos» o F8.
    const store = await loadBookmarks();
    this.bookmarks = store[this.bmKey()] || [];
    if (this.bookmarks.length) this.toggleBookmarks(true);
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

  async applyFilter() {
    if (!this.info) return;
    const q = this.filterInput.value;
    this.statsEl.textContent = q ? "Filtrando…" : "";
    try {
      const fi = await api.logFilter(this.info.id, q, this.opts.regex, this.opts.case, this.opts.invert);
      this.fInfo = fi;
      this.filtered = !!q;
      this.count = q ? fi.matched : fi.total;
      this.hl = null;
      if (q && !this.opts.invert) {
        try {
          let src = this.opts.regex ? q.replace(/^\(\?i\)/, "") : q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const ci = !this.opts.case || /^\(\?i\)/.test(q);
          this.hl = new RegExp(src, ci ? "gi" : "g");
        } catch {
          this.hl = null;
        }
      }
      this.realHl = this.hl;
      this.onlyNewVs = "";
      this.cache.clear();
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
    s.append(h("span", null, h("b", null, fmtNum(this.count)), this.filtered ? ` de ${fmtNum(total)} líneas` : " líneas"));
    if (this.fInfo) {
      s.append(h("span.lvl.err", null, "ERROR"), h("span", null, fmtNum(this.fInfo.errors)));
      s.append(h("span.lvl.warn", null, "WARN"), h("span", null, fmtNum(this.fInfo.warnings)));
    }
    if (this.onlyNewVs) {
      s.append(h("span.only-new", null, `Solo lo nuevo frente a «${this.onlyNewVs}»`,
        h("button.chip", { onclick: () => this.clearOnlyNew() }, "Quitar")));
    }
    if (followTerm) s.append(h("span.only-new", null, `Siguiendo «${followTerm}»`));
    s.append(h("span.grow"));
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
      const fi = await api.logOnlyNew(this.info.id, base.info.id);
      this.filterInput.value = "";
      this.fInfo = fi;
      this.filtered = true;
      this.count = fi.matched;
      this.hl = null;
      this.onlyNewVs = base.title() + (base.subtitle() ? ` · ${base.subtitle()}` : "");
      this.cache.clear();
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
    if (!bookmarksStore) return;
    if (this.bookmarks.length) bookmarksStore[this.bmKey()] = this.bookmarks;
    else delete bookmarksStore[this.bmKey()];
    saveBookmarks();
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
    try {
      const lines = await api.logLines(this.info.id, ci * CHUNK, CHUNK, this.filtered);
      this.cache.set(ci, lines);
      if (this.cache.size > 60) {
        const first = this.cache.keys().next().value as number;
        this.cache.delete(first);
      }
      this.paint();
    } catch {
    } finally {
      this.pending.delete(ci);
    }
  }

  private paint() {
    if (this.ctxView) return;
    const v = this.visible() + 1;
    const first = this.top;
    const out: HTMLElement[] = [];
    for (let i = first; i < Math.min(first + v, this.count); i++) {
      const ci = Math.floor(i / CHUNK);
      const chunk = this.cache.get(ci);
      if (!chunk) {
        this.fetchChunk(ci);
        out.push(h("div.lrow", null, h("span.ln", null, ""), h("span.lt", null, "")));
        continue;
      }
      const line = chunk[i - ci * CHUNK];
      if (!line) continue;
      out.push(this.lineRow(line));
    }
    clear(this.rows);
    this.rows.append(...out);
    this.rows.style.top = `${this.scroller.scrollTop}px`;
  }

  private lineRow(line: LogLine, cls = ""): HTMLElement {
    const lvl = levelOf(line.text);
    const lt = h("span.lt");
    const re = this.hl || followRe;
    if (re && line.text.length < 4000) {
      this.hl = re;
      let last = 0;
      let m: RegExpExecArray | null;
      let guard = 0;
      while ((m = this.hl.exec(line.text)) && guard++ < 50) {
        if (m[0] === "") {
          this.hl.lastIndex++;
          continue;
        }
        lt.append(line.text.slice(last, m.index), h("mark", null, m[0]));
        last = m.index + m[0].length;
      }
      lt.append(line.text.slice(last));
      if (this.hl === followRe && re !== this.hl) this.hl = null;
    } else lt.textContent = line.text;
    if (re === followRe && this.hl === followRe) this.hl = this.realHl;
    const bm = this.bookmarks.find((b) => b.n === line.n);
    return h(`div.lrow${lvl ? "." + lvl : ""}${cls}${line.n === this.focusLine ? ".focus" : ""}${bm ? ".bm" : ""}`, {
      title: bm?.note || undefined,
      onclick: () => {
        this.focusLine = line.n;
        app.ws.changed();
        this.rows.querySelectorAll(".lrow.focus").forEach((r) => r.classList.remove("focus"));
      },
      ondblclick: () => {
        if (this.filtered) this.jumpToLine(line.n);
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
        this.count = this.filtered ? r.matched : r.lines;
        if (this.fInfo) this.fInfo.total = r.lines;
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

  private async showGroup(g: FaultGroup) {
    if (!this.info) return;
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
    for (const [a, b] of blocks) {
      const lines = await api.logContext(this.info.id, a, 0, b - a).catch(() => [] as LogLine[]);
      const blk = h("div", { style: { borderBottom: "1px dashed var(--border)", padding: "4px 0" } });
      for (const l of lines) {
        const row = this.lineRow(l, hitSet.has(l.n) ? ".hit" : "");
        row.addEventListener("dblclick", () => this.jumpToLine(l.n));
        if (hitSet.has(l.n)) row.dataset.hit = "1";
        blk.appendChild(row);
      }
      view.appendChild(blk);
    }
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
    await navigator.clipboard.writeText(this.summary());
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
    clearInterval(this.followTimer);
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

// ----- seguir un número o extensión en todos los logs abiertos -----

class FollowTab extends CustomTab {
  type = "follow" as const;
  el = h("div.follow-tab");
  constructor(public term: string) {
    super();
  }
  title() {
    return `Seguir «${this.term}»`;
  }
  color() {
    return "#e8710a";
  }
  key() {
    return "follow";
  }
  async render() {
    clear(this.el);
    const logs = app.ws.allTabs().filter((t) => t instanceof LogTab && (t as LogTab).info) as LogTab[];
    const isNum = /^[\d+#*]+$/.test(this.term);
    const pattern = isNum ? `(?<![0-9])${this.term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![0-9])` : this.term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    this.el.appendChild(h("div.follow-head", null, h("h2", null, `«${this.term}» en ${logs.length} ${logs.length === 1 ? "log abierto" : "logs abiertos"}`),
      h("p", null, isNum ? "Se buscan apariciones exactas del número (no dentro de otros números). Doble clic en una línea para ir a ella en su log." : "Doble clic en una línea para ir a ella en su log."),
      h("div", null, h("button.btn.small", { onclick: () => followNumber() }, "Seguir otro…"), " ", h("button.btn.small", { onclick: () => { setFollowTerm(""); app.ws.closeTab(this); } }, "Dejar de seguir"))));
    if (!logs.length) {
      this.el.appendChild(h("div.side-note", null, "Abre uno o más logs primero."));
      return;
    }
    for (const lt of logs) {
      const sec = h("section.follow-sec", null, h("div.side-section", null, `${lt.title()}${lt.subtitle() ? " · " + lt.subtitle() : ""} · buscando…`));
      this.el.appendChild(sec);
      try {
        const r = await api.logSearch(lt.info!.id, pattern, true, 300);
        clear(sec);
        sec.appendChild(h("div.side-section", null, `${lt.title()}${lt.subtitle() ? " · " + lt.subtitle() : ""} · ${fmtNum(r.count)} ${r.count === 1 ? "vez" : "veces"}${r.count > r.lines.length ? ` (se muestran ${r.lines.length})` : ""}`));
        for (const l of r.lines) {
          const t = h("span.lt");
          const re = new RegExp(pattern, "g");
          let last = 0;
          let m: RegExpExecArray | null;
          while ((m = re.exec(l.text))) {
            t.append(l.text.slice(last, m.index), h("mark", null, m[0]));
            last = m.index + m[0].length;
            if (!m[0]) re.lastIndex++;
          }
          t.append(l.text.slice(last));
          sec.appendChild(h(`div.lrow.${levelOf(l.text) || "x"}`, { ondblclick: () => { app.ws.activate(lt); lt.jumpToLine(l.n); } }, h("span.ln", null, fmtNum(l.n)), t));
        }
      } catch (e) {
        sec.appendChild(h("div.side-note", null, errMsg(e)));
      }
    }
  }
  onShow() {}
}

export function setFollowTerm(term: string) {
  followTerm = term;
  followRe = term ? new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g") : null;
  for (const t of app.ws.allTabs()) if (t instanceof LogTab) t.refreshFollow();
}

export async function followNumber() {
  const term = await prompt("Seguir un número o extensión", "Se resalta en todos los logs abiertos y se listan sus apariciones", followTerm, { okLabel: "Seguir" });
  if (!term?.trim()) return;
  setFollowTerm(term.trim());
  let t = app.ws.find("follow") as FollowTab | undefined;
  if (t) {
    t.term = term.trim();
    app.ws.activate(t);
    t.group?.renderTabs();
  } else {
    t = new FollowTab(term.trim());
    app.ws.addTab(t);
  }
  await t.render();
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
