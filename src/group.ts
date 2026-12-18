// Grupo: una columna de pestañas del editor (el editor dividido tiene dos).
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { FindPanel } from "./find";
import { renderStructure, STRUCTURED } from "./lint";
import { I } from "./icons";
import { renderMarkdown, taskLine } from "./markdown";
import { iconButton, toast } from "./ui";
import { clear, debounce, dirname, h, isWin, svg } from "./util";
import type { Workspace } from "./workspace";
import { CustomTab, Tab, TextTab } from "./tabs";
import type { Conn } from "./api";
import { settings } from "./settings";
import { fileIcon } from "./fileicon";
import { displayName } from "./names";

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
      // 1.6: en la barra de título el doble clic maximiza la ventana.
      if (e.target === this.tabbar && !this.tabbar.closest(".titlebar")) ws.newFile(this);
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
        style: tabStyle(t),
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
        t.icon()
          ? h("span.ticon", { style: { color: t.color() } }, svg(t.icon()))
          : t instanceof TextTab
            ? fileIcon(t.title())
            : h("span.ftype", { style: { background: t.color() } }),
        t.tabConn() ? displayName(t.title()) : t.title(),
        t.subtitle() ? h("span.tsub", null, t.subtitle()) : null,
        badge ? h("span.trec", { title: badge.tip, "aria-label": badge.tip }, badge.text) : null,
        tunnelMark(t),
        t.live() === null ? null : h(`span.tlive${t.live() ? ".on" : ""}`, { "aria-label": t.live() ? "Conectada" : "Sin conectar" }),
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
      this.addQuick(t);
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
    this.addQuick(tt);
    view.requestMeasure();
  }

  /** 1.6: botones flotantes discretos abajo a la derecha (en vez de barras fijas). */
  private addQuick(t: Tab) {
    const acts = t.quick();
    if (!acts.length) return;
    // 2.0: en terminal, escritorio y web los botones van arriba a la derecha y solo
    // aparecen al acercar el ratón: no tapan la línea donde se escribe.
    const session = t instanceof CustomTab && (t.type === "rdp" || t.type === "terminal");
    const bar = h(`div.fab${session ? ".hide-idle.top" : ""}`, { role: "toolbar", "aria-label": "Acciones rápidas" });
    for (const a of acts) {
      const b: HTMLElement = iconButton(a.icon, a.label, a.key || null, () => a.run(b), "fab-btn");
      if (a.pressed !== undefined) b.setAttribute("aria-pressed", String(a.pressed));
      bar.appendChild(b);
    }
    this.content.appendChild(bar);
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

/** 1.7: raya fina de color del cliente (arriba) y color propio de la pestaña (abajo). */
function tabStyle(t: Tab): Record<string, string> | undefined {
  const shadows: string[] = [];
  const cc = clientColor(t.tabConn());
  if (cc) shadows.push(`inset 0 2px 0 ${cc}`);
  if (t.tagColor) shadows.push(`inset 0 -3px 0 ${t.tagColor}`);
  return shadows.length ? { boxShadow: shadows.join(", ") } : undefined;
}

/** Color del cliente de una conexión (primera carpeta del árbol), si se le dio uno. */
export function clientColor(c: Conn | null): string {
  if (!c) return "";
  const top = (c.group || "").split("/")[0].trim();
  return (top && settings.clientColors?.[top]) || "";
}

/** 1.7: icono pequeño de túnel; rojo si se cayó. */
function tunnelMark(t: Tab): HTMLElement | null {
  const info = t.tunnelInfo();
  if (!info) return null;
  return h(`span.ttun${info.ok ? "" : ".down"}`, { title: info.tip, "aria-label": info.tip }, svg(I.tunnel));
}
