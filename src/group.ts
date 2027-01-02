// Grupo: una columna de pestañas del editor (el editor dividido tiene dos).
import { modernTone, toneFor } from "./clientcolor";
import { esCliente, tiraDe } from "./delante";
import { botonMas, Tira } from "./tira";
import { realClient, realConn } from "./anon";
import { EditorState } from "@codemirror/state";
import { kindTile } from "./conntype";
import { transferFrac } from "./transferprog";
import { fxOn, landing } from "./effects";
import { EditorView } from "@codemirror/view";
import { FindPanel } from "./find";
import { renderStructure, STRUCTURED } from "./lint";
import { I } from "./icons";
import { editorTopLine, MdPreview } from "./mdview";
import { iconButton } from "./ui";
import { clear, debounce, h, svg } from "./util";
import type { Workspace } from "./workspace";
import { CustomTab, type MdMode, Tab, TextTab } from "./tabs";
import type { Conn } from "./api";
import { settings, update } from "./settings";
import { fileIcon } from "./fileicon";
import { displayName } from "./names";
import { fitTabs, paintName, shortNames } from "./tabfit";

// ---------- grupo (columna de pestañas) ----------

export class Group {
  tabs: Tab[] = [];
  active: Tab | null = null;
  el: HTMLElement;
  tabbar: HTMLElement;
  content: HTMLElement;
  tira: Tira;
  view: EditorView | null = null;
  find: FindPanel | null = null;
  private preview: MdPreview | null = null;
  private short = new Map<Tab, string>();
  structureEl: HTMLElement | null = null;

  constructor(public ws: Workspace) {
    this.tabbar = h("div.tabbar", { role: "tablist" });
    this.content = h("div.content");
    this.tira = new Tira(this, this.tabbar);
    this.el = h("div.group", null, this.tira.el, this.content);
    // Las pestañas se encogen o se estiran con el sitio que queda.
    new ResizeObserver(() => fitTabs(this.tabbar)).observe(this.tira.el);
    document.fonts?.ready.then(() => fitTabs(this.tabbar));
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
    // Solo las del cliente que se ve. Las demás siguen abiertas y conectadas: se
    // llega a ellas por la cabecera.
    const lane = this.active ? tiraDe(this.active) : "";
    const mine = this.tabs.filter((t) => tiraDe(t) === lane);
    const own = esCliente(lane);
    // Nombre corto de cada una, por si no caben enteros.
    this.short.clear();
    const free = mine.filter((t) => !own && t.tabConn());
    shortNames(free.map((t) => displayName(t.title()))).forEach((s, i) => this.short.set(free[i], s));
    for (const t of mine) this.tabbar.appendChild(this.tabEl(t, own));
    if (lane) this.tabbar.appendChild(botonMas(lane));
    this.tira.pinta();
    fitTabs(this.tabbar);
    this.tabbar.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    this.ws.onTabs();
  }

  private tabEl(t: Tab, inGroup: boolean): HTMLElement {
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
    const full = t.tabConn() ? displayName(t.title()) : t.title();
    // Basta con el equipo: el cliente ya se sabe por la cabecera.
    const name = inGroup ? stripClient(full, displayName(this.ws.clientOf(t))) : full;
    const short = this.short.get(t);
    const tip = t instanceof TextTab ? t.displayPath() : `${full}${t.where() ? " · " + t.where() : ""}${badge ? " · " + badge.tip : ""}`;
    // Las sesiones y lo que cuelga de ellas: el equipo en claro y el cliente en gris.
    const nameEl = h(`span.tname${t.tabConn() ? ".two" : ""}`, short && short !== name ? { "data-full": name, "data-short": short } : null, name);
    if (t.tabConn()) paintName(nameEl, name);
    const el = h(`button.tab${t === this.active ? ".active" : ""}${dirty ? ".is-dirty" : ""}${t.pinned ? ".pinned" : ""}${landing.has(t.id) ? ".fx-landing" : ""}${t.isCut() && fxOn() ? ".fx-cut" : ""}`, {
      "data-tab": String(t.id),
      style: t.tagColor ? { boxShadow: `inset 0 -2px 0 ${t.tagColor}` } : undefined,
      role: "tab",
      "aria-selected": String(t === this.active),
      "aria-label": full,
      title: tip,
      draggable: "true",
      onclick: () => this.ws.activate(t),
      // 2.2: miniatura al pasar el ratón por una pestaña de fondo.
      onmouseenter: () => schedulePeek(el, t, this.active),
      onmouseleave: hidePeek,
      onmousedown: hidePeek,
      // 2.0: doble clic = modo enfoque (la sesión ocupa toda la ventana).
      ondblclick: (e: MouseEvent) => {
        e.stopPropagation();
        this.ws.activate(t);
        import("./commands").then((m) => m.toggleF11());
      },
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
      t.connKindOf()
        ? kindTile(t.connKindOf()!)
        : t.icon()
        ? h("span.ticon", { style: { color: t.color() } }, svg(t.icon()))
        : t instanceof TextTab
          ? fileIcon(t.title())
          : h("span.ftype", { style: { background: t.color() } }),
      nameEl,
      t.subtitle() ? h("span.tsub", null, t.subtitle()) : null,
      badge ? h("span.trec", { title: badge.tip, "aria-label": badge.tip }, badge.text) : null,
      tunnelMark(t),
      t.showsTransfers() ? h("span.tprog", { style: { "--prog": String(transferFrac ?? 0) }, hidden: transferFrac === null }) : null,
      t.live() === null ? null : h(`span.tlive${t.live() ? ".on" : t.connecting() ? ".wait" : ""}${t.activity === "error" ? ".err" : t.activity === "new" ? ".act" : ""}`, { "aria-label": t.activity === "error" ? "Hay un error nuevo" : t.activity === "new" ? "Hay salida nueva" : t.live() ? "Conectada" : t.connecting() ? "Conectando" : "Sin conectar" }),
      dirty ? h("span.dirty", { "aria-label": "Sin guardar" }) : null,
      close,
    );
    return el;
  }

  /** Monta el contenido de la pestaña activa. */
  renderContent() {
    clear(this.content);
    this.preview?.destroy();
    this.preview = null;
    this.structureEl = null;
    const t = this.active;
    if (!t) {
      this.content.appendChild(h("div.empty", null, this.ws.groups.length > 1 ? "Arrastra aquí una pestaña o ábrela desde el explorador." : ""));
      return;
    }
    if (t instanceof CustomTab) {
      this.content.appendChild(t.el);
      // Con Inicio delante no se enseña nada (una web taparía la ventana).
      if (!this.ws.home) t.onShow();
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
    if (tt.deletedOutside) {
      // 1.5.3: el archivo se borró o se movió fuera de Drakode.
      this.content.appendChild(h("div.banner", null,
        h("span.grow", null, "Este archivo ya no está en el disco (se ha borrado o movido fuera de Drakode). Lo que ves sigue aquí: guárdalo para volver a crearlo."),
        h("button.btn.small", { onclick: () => this.ws.save(tt) }, "Guardar otra vez"),
        h("button.btn.small", { onclick: () => this.ws.save(tt, true) }, "Guardar como…"),
      ));
    }
    if (tt.readonly && tt.source.kind !== "untitled") {
      const local = tt.source.kind === "local";
      this.content.appendChild(h("div.banner.info", null,
        h("span.grow", null, local ? "Archivo de solo lectura: no se puede modificar." : "En el servidor nadie tiene permiso de escritura en este archivo (solo lectura)."),
        local ? h("button.btn.small", { onclick: () => this.ws.clearReadonly(tt) }, "Quitar solo lectura") : null,
      ));
    }
    const host = h("div.editor-host");
    const showEditor = !(tt.lang.id === "markdown" && tt.mdMode === "preview");
    const showPreview = tt.lang.id === "markdown" && tt.mdMode !== "editor";
    if (showEditor && showPreview) {
      const split = h("div.split-md");
      this.preview = new MdPreview(tt, this.ws, view, true);
      split.append(view.dom, mdSplitter(split, () => view.requestMeasure()), this.preview.el);
      host.appendChild(split);
    } else if (showPreview) {
      this.preview = new MdPreview(tt, this.ws, view, false);
      host.appendChild(this.preview.el);
    } else if (tt.structureOpen && STRUCTURED.has(tt.lang.id)) {
      this.structureEl = h("aside.structure", { "aria-label": "Estructura" });
      host.appendChild(h("div.with-structure", null, view.dom, this.structureEl));
      renderStructure(tt, this.structureEl);
    } else {
      host.appendChild(view.dom);
    }
    if (tt.lang.id === "markdown") this.content.appendChild(this.mdBar(tt));
    this.content.appendChild(host);
    this.preview?.render();
    // Al volver a la pestaña se sigue leyendo por donde iba.
    if (tt.mdMode === "preview") this.preview?.scrollToLine(tt.mdLine);
    if (this.find) this.content.appendChild(this.find.el);
    if (tt.historyOpen) this.ws.historyPanel?.(tt, this.content);
    view.requestMeasure();
  }

  updateStructure = debounce(() => {
    const t = this.active;
    if (this.structureEl && t instanceof TextTab) renderStructure(t, this.structureEl);
  }, 500);

  updatePreview = debounce(() => this.preview?.render(), 150);

  /** Código | Dividido | Vista: siempre a la vista en los .md. */
  private mdBar(tt: TextTab): HTMLElement {
    const b = (mode: MdMode, label: string, tip: string) =>
      h("button", { role: "radio", "aria-checked": String(tt.mdMode === mode), title: `${tip} · Ctrl+Mayús+V: cambiar`, onclick: () => { this.ws.focusGroup(this); this.ws.setMdMode(mode, true); } }, label);
    return h("div.md-bar", null, h("div.segmented", { role: "radiogroup", "aria-label": "Cómo ver el Markdown" },
      b("editor", "Código", "Solo el texto"), b("split", "Dividido", "Texto y vista previa"), b("preview", "Vista", "Solo la vista previa")));
  }

  /** Línea que está arriba, para no perder el sitio al cambiar de vista. */
  mdTop(): number {
    if (this.preview && !this.view?.dom.isConnected) return this.preview.topLine();
    return this.view ? editorTopLine(this.view) : 0;
  }
  mdScrollTo(line: number) {
    const v = this.view;
    if (v?.dom.isConnected) v.dispatch({ effects: EditorView.scrollIntoView(v.state.doc.line(Math.min(v.state.doc.lines, Math.floor(line) + 1)).from, { y: "start", yMargin: 0 }) });
    this.preview?.scrollToLine(line);
  }
}

/** 2.3: separador entre el código y la vista previa de Markdown. El reparto se recuerda. */
function mdSplitter(split: HTMLElement, measure: () => void): HTMLElement {
  const sp = h("div.splitter.md-splitter", {
    role: "separator", tabindex: "0", "aria-orientation": "vertical", "aria-label": "Ancho del código y de la vista previa",
    "aria-valuemin": "15", "aria-valuemax": "85",
    title: "Arrastra para dar más espacio a un lado · doble clic: partes iguales",
  });
  let ratio = 0.5;
  const set = (r: number) => {
    ratio = Math.max(0.15, Math.min(0.85, r || 0.5));
    split.style.setProperty("--md-a", String(ratio));
    sp.setAttribute("aria-valuenow", String(Math.round(ratio * 100)));
    measure();
  };
  set(settings.mdSplit);
  sp.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const box = split.getBoundingClientRect();
    const grab = e.clientX - (box.left + box.width * ratio);
    sp.setPointerCapture(e.pointerId);
    sp.classList.add("dragging");
    document.body.classList.add("col-resize");
    const move = (ev: PointerEvent) => {
      let r = (ev.clientX - grab - box.left) / box.width;
      // Imán en 25 / 50 / 75 %, como entre pestañas (Alt para mover libre).
      const snap = ev.altKey ? undefined : [0.25, 0.5, 0.75].find((x) => Math.abs(r - x) < 0.02);
      if (snap) r = snap;
      sp.classList.toggle("snapped", !!snap);
      set(r);
    };
    // También si se suelta fuera de la ventana o se cancela.
    const up = () => {
      sp.removeEventListener("pointermove", move);
      sp.classList.remove("dragging", "snapped");
      document.body.classList.remove("col-resize");
      if (ratio !== settings.mdSplit) update({ mdSplit: ratio });
    };
    sp.addEventListener("pointermove", move);
    sp.addEventListener("lostpointercapture", up, { once: true });
  });
  sp.addEventListener("dblclick", () => {
    set(0.5);
    update({ mdSplit: 0.5 });
  });
  sp.addEventListener("keydown", (e) => {
    const d = e.key === "ArrowLeft" ? -0.05 : e.key === "ArrowRight" ? 0.05 : 0;
    if (!d) return;
    e.preventDefault();
    set(ratio + d);
    update({ mdSplit: ratio });
  });
  return sp;
}

/** Quita « - Cliente» del final del nombre («MX-ONE - Cliente Ejemplo» → «MX-ONE»). */
export function stripClient(name: string, client: string): string {
  if (!client) return name;
  const esc = client.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const out = name.replace(new RegExp(`\\s*[-–—·]\\s*${esc}\\s*$`, "i"), "").replace(new RegExp(`^${esc}\\s*[-–—·>]\\s*`, "i"), "");
  return out.trim() || name;
}

/** Color estable por cliente cuando no se le eligió uno. En modo demo, el cliente ficticio lleva el del de verdad. */
export function autoColor(client: string): string {
  return toneFor(realClient(client));
}

/** Color del cliente de una conexión (primera carpeta del árbol), si se le dio uno. */
export function clientColor(c: Conn | null): string {
  if (!c) return "";
  const top = (realConn(c).group || "").split("/")[0].trim();
  return modernTone((top && settings.clientColors?.[top]) || "");
}

/** 1.7: icono pequeño de túnel; rojo si se cayó. */
function tunnelMark(t: Tab): HTMLElement | null {
  const info = t.tunnelInfo();
  if (!info) return null;
  return h(`span.ttun${info.ok ? "" : ".down"}`, { title: info.tip, "aria-label": info.tip }, svg(I.tunnel));
}

// 2.2: miniatura de una pestaña de fondo (últimas líneas de la terminal, imagen
// del escritorio remoto, dirección de la web o comienzo del archivo). No se
// enseña si debajo hay una web: su navegador nativo la taparía.
let peekTimer = 0;
let peekEl: HTMLElement | null = null;
function schedulePeek(tabEl: HTMLElement, t: Tab, active: Tab | null) {
  hidePeek();
  if (t === active || active?.connKindOf() === "web") return;
  peekTimer = window.setTimeout(() => {
    // La barra se repinta a menudo (punto de actividad): se busca la pestaña bajo el ratón.
    const cur = tabEl.isConnected ? tabEl : document.querySelector<HTMLElement>(".tab:hover");
    if (!cur?.matches(":hover") || cur.getAttribute("aria-label") !== tabEl.getAttribute("aria-label")) return;
    const body = t.preview();
    if (!body) return;
    const r = cur.getBoundingClientRect();
    peekEl = h("div.tpeek", { role: "tooltip" }, h("div.tpeek-title", null, t.title()), body);
    peekEl.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - 316))}px`;
    peekEl.style.top = `${r.bottom + 6}px`;
    document.body.appendChild(peekEl);
    // Al ponerse a escribir estorba: taparía lo de debajo hasta mover el ratón.
    window.addEventListener("keydown", hidePeek, { capture: true, once: true });
  }, 550);
}
function hidePeek() {
  clearTimeout(peekTimer);
  peekEl?.remove();
  peekEl = null;
}
