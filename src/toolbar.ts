// Barra de título propia y fila de iconos con tooltip y atajo.
import { getCurrentWindow } from "@tauri-apps/api/window";
import { app } from "./app";
import { I } from "./icons";
import { isDark, settings, update } from "./settings";
import { contextMenu, iconButton, MenuItem } from "./ui";
import type { Conn } from "./api";
import { clear, h, svg } from "./util";
import { CustomTab, TextTab } from "./workspace";
import { commands, toggleF11 } from "./commands";
import { formatDocument, STRUCTURED } from "./lint";
import { isRunning, outputVisible, RUNNABLE, runActive, stopRun, toggleOutput } from "./runner";
import { transformMenu } from "./transform";

export function titlebar(): { el: HTMLElement; setTitle: (t: string) => void; center: HTMLElement; ctx: HTMLElement; slot: HTMLElement } {
  const win = getCurrentWindow();
  const title = h("div.title", { "data-tauri-drag-region": "" });
  const center = h("div", { style: { display: "flex", justifyContent: "center" }, "data-tauri-drag-region": "" });
  // 1.5.3: menú (☰) + cliente y sede de la conexión activa, como la barra de JetBrains.
  const ctx = h("div.ctx", { "data-tauri-drag-region": "" });
  const menuBtn = iconButton(I.menu, "Menú", null, () => {
    const r = menuBtn.getBoundingClientRect();
    app.toolbar.openMenu(r.left, r.bottom + 4);
  }, "icon-btn");
  const brand = h("div.brand", { "data-tauri-drag-region": "" }, menuBtn, ctx);
  const slot = h("div", { style: { display: "flex", alignItems: "center" } });
  const maxBtn = h("button", { "aria-label": "Maximizar", onclick: () => win.toggleMaximize() }, svg(I.max));
  const el = h("header.titlebar", { "data-tauri-drag-region": "" },
    brand,
    title,
    center,
    slot,
    h("div.winbtns", null,
      h("button", { "aria-label": "Minimizar", onclick: () => win.minimize() }, svg(I.min)),
      maxBtn,
      h("button.close", { "aria-label": "Cerrar", onclick: () => win.close() }, svg(I.close)),
    ),
  );
  el.addEventListener("dblclick", (e) => {
    if ((e.target as HTMLElement).hasAttribute("data-tauri-drag-region")) win.toggleMaximize();
  });
  return {
    el,
    center,
    ctx,
    slot,
    setTitle: (t: string) => {
      title.textContent = t;
      title.style.visibility = center.childElementCount ? "hidden" : "";
      center.style.flexGrow = center.childElementCount ? "1" : "0";
      title.style.flexGrow = center.childElementCount ? "0" : "1";
      document.title = t ? `${t} · Drakode` : "Drakode";
    },
  };
}

/** Conexión de la pestaña activa (terminal, escritorio remoto, web o archivo del servidor). */
export function activeConn(): Conn | null {
  const t = app.ws.active as any;
  if (!t) return null;
  if (t.conn && typeof t.conn === "object" && "group" in t.conn) return t.conn as Conn;
  if (t instanceof TextTab && t.source.kind === "remote") {
    const id = t.source.connId;
    return app.remote?.conns.find((c) => c.id === id) || null;
  }
  if (t instanceof CustomTab && t.type === "files") return app.remote?.current || null;
  return null;
}

/** Pinta «cliente · sede» de la conexión activa (o solo el logo si no hay). */
export function renderCtx(ctx: HTMLElement): boolean {
  clear(ctx);
  const c = activeConn();
  const parts = (c?.group || "").split("/").map((x) => x.trim()).filter(Boolean);
  const open = () => app.sidebar.setView("conns");
  if (!c) {
    ctx.appendChild(h("span.chip-ctx", { "data-tauri-drag-region": "" }, svg(I.logo(16, 3)), "Drakode"));
    return false;
  }
  const client = parts[0] || c.name;
  const initials = client.split(/[\s_-]+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join("").toUpperCase();
  ctx.appendChild(h("button.chip-ctx.first", { title: "Ver las conexiones", onclick: open }, h("span.badge-ctx", null, initials), client));
  const rest = parts.slice(1).join(" › ");
  if (rest) ctx.appendChild(h("button.chip-ctx.sub", { title: c.group, onclick: open }, svg(I.pinMap), rest));
  ctx.appendChild(h("span.chip-ctx.sub", { "data-tauri-drag-region": "" }, c.name));
  return true;
}

export class Toolbar {
  el: HTMLElement;
  /** 1.5.3: lo que no cabe en la barra de arriba va al menú ☰. */
  private menu: MenuItem[] = [];
  constructor() {
    this.el = h("div.toolbar", { role: "toolbar", "aria-label": "Herramientas" });
  }

  openMenu(x: number, y: number) {
    this.render();
    contextMenu(x, y, this.menu);
  }

  render() {
    const el = this.el;
    clear(el);
    this.menu = [];
    const menu = this.menu;
    const t = app.ws.active;
    const text = t instanceof TextTab ? t : null;
    const log = t instanceof CustomTab && t.type === "log" ? (t as any) : null;
    const term = t instanceof CustomTab && t.type === "terminal";
    const remote = text?.source.kind === "remote";
    // M(): al menú ☰ (con ✓ si está activo). B(): botón visible en la barra.
    const M = (_icon: string, label: string, key: string | null, fn: (b: HTMLElement) => void, pressed?: boolean, disabled?: boolean) => {
      menu.push({ label: `${pressed ? "✓ " : ""}${label}`, key: key || undefined, disabled, action: () => fn(el) });
    };
    const msep = () => { if (menu.length && !menu[menu.length - 1].separator) menu.push({ separator: true, label: "" }); };
    const B = (icon: string, label: string, key: string | null, fn: (b: HTMLElement) => void, pressed?: boolean, disabled?: boolean) => {
      const b: HTMLButtonElement = iconButton(icon, label, key, () => fn(b));
      if (pressed !== undefined) b.setAttribute("aria-pressed", String(pressed));
      if (disabled) b.disabled = true;
      el.appendChild(b);
      return b;
    };
    const below = (b: HTMLElement): [number, number] => {
      const r = b.getBoundingClientRect();
      return [r.left, r.bottom + 4];
    };
    const sep = () => { if (el.lastElementChild && !el.lastElementChild.classList.contains("sep")) el.appendChild(h("span.sep")); };

    M(I.newFile, "Nuevo archivo", "Ctrl+N", () => app.ws.newFile());
    M(I.openFile, "Abrir archivo…", "Ctrl+O", () => commands.openFile());
    M(I.folder, "Abrir carpeta…", "Ctrl+Mayús+O", () => app.sidebar.pickFolder());
    M(I.history, "Abrir rápido (recientes)", "Ctrl+P", () => commands.quickOpen());
    if (remote) B(I.save, "Guardar y subir al servidor", "Ctrl+S", () => app.ws.save(), undefined, !text);
    else B(I.save, "Guardar", "Ctrl+S", () => app.ws.save(), undefined, !text);
    M(I.history, "Cerrados recientemente…", "Ctrl+Mayús+T", () => app.ws.closedMenu(60, 44));
    if (text) M(I.save, "Guardar como…", "Ctrl+Mayús+S", () => app.ws.save(text, true));
    M(I.save, "Guardar todo", "Ctrl+Alt+S", () => app.ws.saveAll());
    msep();
    if (term) {
      const tt = t as any;
      B(I.terminal, "Nueva terminal", null, (b) => contextMenu(...below(b), [
        { label: "Terminal SSH…", action: () => import("./terminal").then((m) => m.openTerminal()) },
        { label: "PowerShell de este equipo", key: "Ctrl+Alt+T", action: () => import("./terminal").then((m) => m.openLocalTerminal(app.sidebar.localRoot() || "")) },
      ]));
      B(I.dup, "Duplicar la sesión", "Ctrl+Mayús+D", () => tt.duplicate?.(), undefined, tt.mode === "tail");
      B(I.search, "Buscar en la terminal", "Ctrl+F", () => tt.openFind?.());
      B(I.save, "Guardar la salida en un archivo", null, () => tt.saveOutput?.());
      B(I.split, "Dividir: terminal y archivos", "Ctrl+\\", () => app.ws.toggleSplit(), app.ws.groups.length > 1);
    } else {
      if (!log) {
        M(I.undo, "Deshacer", "Ctrl+Z", () => app.ws.undo(), undefined, !text || text.readonly);
        M(I.redo, "Rehacer", "Ctrl+Y", () => app.ws.redo(), undefined, !text || text.readonly);
        msep();
      }
      const findOpen = !!app.ws.focused.find;
      B(I.search, "Buscar", "Ctrl+F", () => commands.find(false), findOpen && !!text);
      if (log) {
        B(I.filter, "Filtrar líneas", "Ctrl+Mayús+L", () => log.focusFilter());
        B(I.faults, "Buscar fallos con el perfil del log", "F8", () => log.toggleFaults(), log.faultsOpen);
        B(I.timeline, "Línea de tiempo: errores por hora", null, () => log.toggleTimeline(), log.timelineOpen);
        B(I.bookmark, "Marcadores y notas", "Ctrl+F2", () => log.toggleBookmarks(), log.bookmarksOpen);
        B(I.merge, "Comparar, fusionar y seguir un número", null, (b) => log.moreMenu(...below(b)));
      } else {
        B(I.replace, "Reemplazar", "Ctrl+H", () => commands.find(true), undefined, !!text?.readonly);
        M(I.folderSearch, "Buscar en la carpeta", "Ctrl+Mayús+F", () => app.sidebar.setView("search"));
        if (text) M(I.search, "Buscar en las pestañas abiertas…", null, () => app.ws.searchOpenTabs());
      }
      sep();
      if (text) {
        if (text.source.kind === "local" && RUNNABLE.test(text.source.path)) {
          if (isRunning()) B(I.stop, "Detener", "Mayús+F5", () => stopRun());
          else B(I.run, "Ejecutar el script", "F5", () => runActive());
        }
        if (STRUCTURED.has(text.lang.id)) {
          B(I.format, "Formatear el documento", "Mayús+Alt+F", () => formatDocument(text), undefined, text.readonly);
          if (text.lang.id === "json" || text.lang.id === "yaml" || text.lang.id === "xml") B(I.structure, "Vista de estructura", null, () => app.ws.toggleStructure(text), text.structureOpen);
        }
        B(I.transform, "Convertir texto", null, (b) => transformMenu(...below(b)), undefined, text.readonly);
        msep();
        M(I.snippet, "Fragmentos y plantillas", "Ctrl+Mayús+I", () => app.sidebar.setView("snippets"));
      }
      if (text || log) M(I.panel, "Panel de salida", "Ctrl+J", () => toggleOutput(), outputVisible());
      msep();
      M(I.wrap, "Ajuste de línea", "Alt+Z", () => commands.toggleWrap(), settings.wrap);
      if (text) M(I.eye, "Mostrar espacios y tabulaciones", null, () => commands.toggleWhitespace(), settings.showWhitespace);
      if (text?.lang.id === "markdown") {
        B(I.eye, "Vista previa de Markdown", "Ctrl+Mayús+V", () => commands.toggleMdPreview(), text.mdMode !== "editor");
      }
      B(I.split, "Dividir el editor", "Ctrl+\\", () => app.ws.toggleSplit(), app.ws.groups.length > 1);
      if (text && text.source.kind !== "untitled") {
        M(I.compare, "Comparar archivos…", "Ctrl+D", () => commands.compare());
        M(I.history, "Historial local del archivo", "Ctrl+Mayús+H", () => app.ws.toggleHistory(), text.historyOpen);
        M(I.refresh, text.source.kind === "remote" ? "Recargar desde el servidor" : "Recargar desde el disco", null, () => app.ws.reloadManual(text));
        M(I.openFile, "Imprimir…", null, () => import("./editmenu").then((m) => m.printText(text.title(), text.state.doc.toString())));
      }
    }
    msep();
    M(I.fontSize, "Letra más grande", "Ctrl+más", () => commands.setFontSize(settings.fontSize + 1));
    M(I.fontSize, "Letra más pequeña", "Ctrl+menos", () => commands.setFontSize(settings.fontSize - 1));
    M(I.focus, term ? "Pantalla completa" : "Modo concentración", "F11", () => toggleF11());
    M(I.theme, isDark() ? "Tema claro" : "Tema oscuro", null, () => update({ theme: isDark() ? "light" : "dark" }));
    M(I.sidebar, settings.sidebar ? "Esconder el panel lateral" : "Mostrar el panel lateral", "Ctrl+B", () => commands.toggleSidebar());
    msep();
    M(I.settings, "Ajustes", "Ctrl+,", () => commands.openSettings());
    sep();
    const conn = app.remote?.activeConnLabel();
    if (conn) el.appendChild(h("span.conn-pill", null, h("span.dot.on", { "aria-label": "Conectado" }), conn));
    B(I.servers, "Conexiones: terminal y archivos", "Ctrl+Mayús+K", () => app.sidebar.setView("conns"));
    B(I.settings, "Ajustes", "Ctrl+,", () => commands.openSettings());
  }
}
