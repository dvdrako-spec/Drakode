// Grupo: una columna de pestañas del editor (el editor dividido tiene dos).
import { realClient, realConn } from "./anon";
import { EditorState } from "@codemirror/state";
import { kindTile } from "./conntype";
import { transferFrac } from "./transferprog";
import { fxOn, landing } from "./effects";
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
  view: EditorView | null = null;
  find: FindPanel | null = null;
  private previewEl: HTMLElement | null = null;
  private short = new Map<Tab, string>();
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
    // 2.0: pestañas agrupadas por cliente (con 2 o más del mismo cliente). El
    // grupo lleva el nombre y una raya de su color; clic en el nombre lo pliega.
    const counts = new Map<string, number>();
    for (const t of this.tabs) {
      const c = t.pinned ? "" : this.ws.clientOf(t);
      if (c) counts.set(c, (counts.get(c) || 0) + 1);
    }
    const grouped = (t: Tab) => {
      const c = t.pinned ? "" : this.ws.clientOf(t);
      return c && (counts.get(c) || 0) >= 2 ? c : "";
    };
    // Las del mismo cliente se juntan donde está la primera.
    const order: Tab[] = [];
    const seen = new Set<string>();
    for (const t of this.tabs) {
      const c = grouped(t);
      if (!c) order.push(t);
      else if (!seen.has(c)) {
        seen.add(c);
        order.push(...this.tabs.filter((x) => grouped(x) === c));
      }
    }
    this.tabs = order;
    // 2.7: nombre corto de cada una, por si no caben enteros. Dentro de un grupo
    // ya va sin el cliente, así que dos iguales de clientes distintos no se confunden.
    this.short.clear();
    const free = this.tabs.filter((t) => !grouped(t) && t.tabConn());
    shortNames(free.map((t) => displayName(t.title()))).forEach((s, i) => this.short.set(free[i], s));
    let box: HTMLElement | null = null;
    let boxClient = "";
    for (const t of this.tabs) {
      const c = grouped(t);
      if (c !== boxClient) {
        box = null;
        boxClient = c;
        if (c) {
          const folded = isFolded(c);
          const color = clientColor(t.tabConn()) || autoColor(c);
          const has = this.tabs.some((x) => x === this.active && grouped(x) === c);
          const head = h(`button.tgroup${folded ? ".folded" : ""}${has ? ".has-active" : ""}`, {
            style: { "--gc": color },
            title: `${c} · ${counts.get(c)} pestañas · clic para ${folded ? "desplegar" : "plegar"}`,
            onclick: () => toggleFold(c, this.ws),
            oncontextmenu: (e: MouseEvent) => {
              e.preventDefault();
              this.ws.groupMenu(c, e.clientX, e.clientY);
            },
          }, h("span.tgname", null, c), folded ? h("span.tgcount", null, String(counts.get(c))) : null);
          box = h(`div.tgbox${folded ? ".folded" : ""}`, { style: { "--gc": color }, role: "group", "aria-label": c }, head);
          this.tabbar.appendChild(box);
        }
      }
      if (box && box.classList.contains("folded")) continue;
      (box || this.tabbar).appendChild(this.tabEl(t, !!c));
    }
    fitTabs(this.tabbar);
    this.tabbar.querySelector(".tab.active, .tgroup.has-active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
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
    // Dentro del grupo basta con el equipo: el cliente ya sale en el grupo.
    const name = inGroup ? stripClient(full, this.ws.clientOf(t)) : full;
    const short = this.short.get(t);
    const tip = t instanceof TextTab ? t.displayPath() : `${full}${t.where() ? " · " + t.where() : ""}${badge ? " · " + badge.tip : ""}`;
    // Las sesiones y lo que cuelga de ellas: el equipo en claro y el cliente en gris.
    const nameEl = h(`span.tname${t.tabConn() ? ".two" : ""}`, short && short !== name ? { "data-full": name, "data-short": short } : null, name);
    if (t.tabConn()) paintName(nameEl, name);
    const el = h(`button.tab${t === this.active ? ".active" : ""}${dirty ? ".is-dirty" : ""}${t.pinned ? ".pinned" : ""}${landing.has(t.id) ? ".fx-landing" : ""}${t.isCut() && fxOn() ? ".fx-cut" : ""}`, {
      "data-tab": String(t.id),
      style: inGroup ? tagStyle(t) : tabStyle(t),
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
      this.previewEl = h("div.md-preview");
      split.append(view.dom, mdSplitter(split, () => view.requestMeasure()), this.previewEl);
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
        const p = dirname(tt.source.path) + (isWin ? "\\" : "/") + safeDecode(href).replace(/\//g, isWin ? "\\" : "/");
        this.ws.openLocal(p);
      }
    }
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

/** «100%.md» no es una dirección codificada: se deja como está. */
function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** 2.0: grupos de pestañas plegados (por nombre de cliente; dura mientras Drakode está abierto). */
const folded = new Set<string>();
export function isFolded(client: string) {
  return folded.has(client);
}
export function toggleFold(client: string, ws: Workspace, on = !folded.has(client)) {
  if (on) folded.add(client);
  else folded.delete(client);
  // Si se pliega el grupo de la pestaña activa, se queda activa (el grupo se resalta).
  ws.groups.forEach((g) => g.renderTabs());
}
export function foldAll(ws: Workspace, on: boolean) {
  for (const t of ws.allTabs()) {
    const c = ws.clientOf(t);
    if (c && on) folded.add(c);
  }
  if (!on) folded.clear();
  ws.groups.forEach((g) => g.renderTabs());
}

/** Quita « - Cliente» del final del nombre («MX-ONE - Cliente Ejemplo» → «MX-ONE»). */
export function stripClient(name: string, client: string): string {
  if (!client) return name;
  const esc = client.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const out = name.replace(new RegExp(`\\s*[-–—·]\\s*${esc}\\s*$`, "i"), "").replace(new RegExp(`^${esc}\\s*[-–—·>]\\s*`, "i"), "");
  return out.trim() || name;
}

/** Color estable por cliente cuando no se le eligió uno (para la raya del grupo). */
// 2.3: ocho tonos claros que se distinguen entre sí y admiten texto oscuro encima
// (sin azul de marca ni rojo, que aquí significa «producción» o «error»).
const AUTO = ["#4fb98a", "#f08a5d", "#e8b93e", "#b79cf2", "#58b7d4", "#ee8fae", "#c4a484", "#a8b545"];
const NAMES = ["Verde", "Naranja", "Amarillo", "Lila", "Azul claro", "Rosa", "Arena", "Lima"];
/** 2.3: colores para elegir a mano (vacío: el automático). */
export const CLIENT_COLORS: [string, string][] = [["", "Automático"], ...AUTO.map((c, i) => [c, NAMES[i]] as [string, string])];
export function autoColor(client: string): string {
  // En modo demo el cliente ficticio lleva el color del de verdad.
  client = realClient(client);
  let n = 0;
  for (const ch of client.toLowerCase()) n = (n * 31 + ch.charCodeAt(0)) >>> 0;
  return AUTO[n % AUTO.length];
}

/** Solo el color propio de la pestaña (dentro de un grupo la raya del cliente la pone el grupo). */
function tagStyle(t: Tab): Record<string, string> | undefined {
  return t.tagColor ? { boxShadow: `inset 0 -3px 0 ${t.tagColor}` } : undefined;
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
  const top = (realConn(c).group || "").split("/")[0].trim();
  return (top && settings.clientColors?.[top]) || "";
}

/** 2.3: tinta que se lee encima de un color de cliente (los elegidos a mano pueden ser oscuros). */
export function inkOn(hex: string): string {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return "#111316";
  const [r, g, b] = m.slice(1).map((x) => {
    const v = parseInt(x, 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  // Se elige la que más contraste da: tinta casi negra (L≈0,006) o blanco.
  return (l + 0.05) / 0.056 >= 1.05 / (l + 0.05) ? "#111316" : "#ffffff";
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
