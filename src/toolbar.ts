// Barra de título propia y fila de iconos con tooltip y atajo.
import { fxOn, sweepFrame } from "./effects";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { app } from "./app";
import { hasMacro, isRecording } from "./npp";
import { colorMenus } from "./linemarks";
import { I } from "./icons";
import { isDark, settings, update } from "./settings";
import { contextMenu, iconButton, MenuItem, noticeBadge, noticesPanel, onNotices, popover } from "./ui";
import { renderTaskList, tasksButton } from "./tasks";
import { displayName } from "./names";
import type { Conn } from "./api";
import { clear, h, svg } from "./util";
import { CustomTab, TextTab } from "./workspace";
import { commands, toggleF11 } from "./commands";
import { formatDocument, STRUCTURED } from "./lint";
import { isRunning, outputVisible, RUNNABLE, runActive, stopRun, toggleOutput } from "./runner";
import { transformMenu } from "./transform";
import { restoreWindow, toggleMaximizeSafe } from "./winrescue";
import { autoColor, clientColor, foldAll, inkOn, isFolded, stripClient, toggleFold } from "./group";

/**
 * 1.6: una sola cabecera (opción A): logo, pestañas, «● usuario@ip:puerto» de
 * la sesión activa, llave de Bitwarden, menú ⋯ y botones de ventana.
 */
export function titlebar(): { el: HTMLElement; tabs: HTMLElement; renderWhere: () => void; setTitle: (t: string) => void } {
  const win = getCurrentWindow();
  const tabs = h("div.tb-tabs");
  const plus: HTMLElement = iconButton(I.plus, "Nueva pestaña: terminal, PowerShell, archivo…", null, () => {
    const r = plus.getBoundingClientRect();
    newTabMenu(r.left, r.bottom + 4);
  }, "tb-plus");
  tabs.appendChild(plus);
  // 1.9: ▾ con todas las pestañas cuando no caben.
  const allTabs: HTMLElement = iconButton(I.chevronsDown, "Todas las pestañas", null, () => {
    const r = allTabs.getBoundingClientRect();
    tabsMenu(r.left, r.bottom + 4);
  }, "tb-more");
  const where = h("div.tb-where", { "data-tauri-drag-region": "" });
  // 1.9: tareas en segundo plano y campana de notificaciones.
  const tasks = tasksButton((b) => {
    const list = h("div.pop-list");
    renderTaskList(list);
    popover(b, h("div", null, h("div.pop-head", null, "En segundo plano"), list), 360);
    import("./tasks").then((m) => {
      const off = m.onTasks(() => (list.isConnected ? renderTaskList(list) : off()));
    });
  });
  const bell: HTMLElement = iconButton(I.bell, "Notificaciones", null, () => noticesPanel(bell), "tb-btn.tb-bell");
  const bellN = h("span.bell-n");
  const renderBell = () => {
    const b = noticeBadge();
    bellN.textContent = b.n > 9 ? "9+" : String(b.n);
    bellN.classList.toggle("err", b.error);
    if (b.n) bell.appendChild(bellN);
    else bellN.remove();
  };
  onNotices(renderBell);
  renderBell();
  // 1.7: la llave cambia de color (verde, ámbar sin conexión, rojo bloqueada) y abre un menú.
  const key: HTMLElement = iconButton(I.key, "Bitwarden: desbloquear y ver el estado", null, () => {
    const r = key.getBoundingClientRect();
    import("./bwkey").then((m) => m.keyMenu(r.right - 300, r.bottom + 4));
  }, "tb-btn.tb-key");
  import("./bwkey").then((m) => m.attachKey(key));
  const more: HTMLElement = iconButton(I.more, "Menú", null, () => {
    const r = more.getBoundingClientRect();
    app.toolbar.openMenu(r.right - 300, r.bottom + 4);
  }, "tb-btn");
  // 2.3: modo Presentar (F9). Mientras dura, el mismo botón enseña el tiempo y lo termina.
  const present = h("button.tb-present", { "aria-label": "Presentar", "data-tip": "Presentar: letra grande, sin árbol, avisos callados y datos ficticios", "data-key": "F9", onclick: () => import("./presentar").then((m) => m.togglePresent()) },
    svg(I.present), h("span", null, "Presentar"));
  const maxBtn = h("button", { "aria-label": "Maximizar", onclick: () => toggleMaximizeSafe() }, svg(I.max));
  // 2.1: barra de menús (Archivo, Editar, Buscar, Ver…) solo con un editor de texto delante.
  const menubar = h("nav.tb-menubar", { "aria-label": "Menús" });
  let menubarOn = false;
  const renderMenubar = () => {
    const on = app.ws.active instanceof TextTab;
    menubar.classList.toggle("show", on);
    if (on === menubarOn) return;
    menubarOn = on;
    clear(menubar);
    if (!on) return;
    for (const name of ["Archivo", "Editar", "Buscar", "Ver", "Herramientas"]) {
      const b: HTMLElement = h("button.tb-menu", { type: "button", role: "menuitem", onclick: () => {
        const r = b.getBoundingClientRect();
        const items = app.toolbar.topMenus().find(([n]) => n === name)?.[1] || [];
        contextMenu(r.left, r.bottom + 2, items);
      } }, name);
      menubar.append(b);
    }
  };
  const el = h("header.titlebar", { "data-tauri-drag-region": "" },
    h("div.tb-logo", { "data-tauri-drag-region": "", title: "Drakode" }, svg(I.logo(22))),
    menubar,
    tabs,
    allTabs,
    h("div.tb-drag", { "data-tauri-drag-region": "" }),
    tasks,
    where,
    bell,
    key,
    present,
    more,
    h("div.winbtns", null,
      h("button", { "aria-label": "Minimizar", onclick: () => win.minimize() }, svg(I.min)),
      maxBtn,
      h("button.close", { "aria-label": "Cerrar", onclick: () => win.close() }, svg(I.close)),
    ),
  );
  el.addEventListener("dblclick", (e) => {
    if ((e.target as HTMLElement).hasAttribute("data-tauri-drag-region") || (e.target as HTMLElement).classList.contains("tabbar")) toggleMaximizeSafe();
  });
  let frameColor = "";
  const renderWhere = () => {
    renderMenubar();
    clear(where);
    const t = app.ws.active;
    // 2.1: línea fina arriba con el color del cliente de la pestaña activa.
    // 2.3: también en la página del cliente y en los archivos de su servidor.
    const conn = t?.tabConn() || activeConn();
    const client = conn ? (conn.group || "").split("/")[0].trim() : t && "client" in t ? String((t as { client: string }).client) : "";
    // 2.2 (maqueta v7-3B): borde del panel y de la pestaña activa con el color del cliente.
    const root = document.documentElement;
    const frame = getComputedStyle(root).getPropertyValue("--frame").trim();
    const color = client ? clientColor(conn || app.remote?.conns.find((c) => (c.group || "").split("/")[0].trim() === client) || null) || autoColor(client) : "";
    root.style.setProperty("--client-line", color || "transparent");
    root.style.setProperty("--client-ink", color ? inkOn(color) : "#111316");
    root.classList.toggle("has-client", !!client);
    root.classList.toggle("fx-cut", !!t?.isCut() && fxOn());
    // 2.3.1: el color del otro cliente sale de su pestaña y da la vuelta a la ventana.
    if (color !== frameColor) {
      frameColor = color;
      sweepFrame(frame, color);
    }
    const w = t?.where() || "";
    if (!w) return;
    const live = t!.live();
    where.append(h(`span.dot${live ? ".on" : ""}`, { "aria-label": live ? "Conectada" : "Sin conectar" }), h("span.tb-where-text", { "data-tauri-drag-region": "", title: w }, w));
  };
  // ¿Caben las pestañas? Si no, aparece ▾.
  const fit = () => {
    const bar = tabs.querySelector(".tabbar") as HTMLElement | null;
    allTabs.classList.toggle("show", !!bar && bar.scrollWidth > bar.clientWidth + 2);
  };
  new ResizeObserver(fit).observe(tabs);
  new MutationObserver(fit).observe(tabs, { childList: true, subtree: true });
  return {
    el,
    tabs,
    renderWhere,
    setTitle: (t: string) => {
      document.title = t ? `${t} · Drakode` : "Drakode";
    },
  };
}

/** 1.9: lista de todas las pestañas abiertas (cuando no caben en la barra). 2.0: agrupada por cliente. */
function tabsMenu(x: number, y: number) {
  const items: MenuItem[] = [];
  const all = app.ws.allTabs();
  const byClient = new Map<string, typeof all>();
  for (const t of all) {
    const c = app.ws.clientOf(t);
    byClient.set(c, [...(byClient.get(c) || []), t]);
  }
  for (const [c, tabs] of byClient) {
    if (items.length) items.push({ separator: true, label: "" });
    if (c || byClient.size > 1) items.push({ title: true, label: c ? `${c}${isFolded(c) ? " · plegado" : ""}` : "Sin cliente", swatch: c ? clientColor(tabs[0].tabConn()) || autoColor(c) : undefined });
    for (const t of tabs) {
      const name = t.tabConn() ? stripClient(displayName(t.title()), c) : t.title();
      items.push({ label: `${t === app.ws.active ? "● " : ""}${t.pinned ? "📌 " : ""}${name}${t.subtitle() ? " · " + t.subtitle() : ""}`, action: () => {
        if (c && isFolded(c)) toggleFold(c, app.ws, false);
        app.ws.activate(t);
      } });
    }
  }
  if (!items.length) items.push({ label: "No hay pestañas", disabled: true });
  else items.push({ separator: true, label: "" }, { label: "Plegar todos los grupos", key: "Ctrl+Mayús+G", action: () => foldAll(app.ws, true) });
  contextMenu(x, y, items);
}

/** Menú del «+» de las pestañas. */
export function newTabMenu(x: number, y: number) {
  const conns = app.remote.sshConns();
  contextMenu(x, y, [
    { title: true, label: "Nueva pestaña" },
    { label: "Buscar conexión o pestaña…", key: "Ctrl+K", action: () => import("./palette").then((m) => m.openPalette()) },
    { label: "Terminal PowerShell", key: "Ctrl+Alt+T", action: () => import("./terminal").then((m) => m.openLocalTerminal(app.sidebar.localRoot() || "")) },
    { label: "PowerShell como administrador (ventana aparte)", action: () => import("./sidebar").then((m) => m.powershellAdmin(app.sidebar.localRoot() || "")) },
    ...(conns.length ? [{ separator: true, label: "" }, ...conns.slice(0, 12).map((c) => ({ label: `Terminal · ${displayName(c.name)}`, key: c.host, action: () => import("./terminal").then((m) => m.openTerminal(c.id)) }))] : []),
    { separator: true, label: "" },
    { label: "Nuevo archivo", key: "Ctrl+N", action: () => app.ws.newFile() },
    { label: "Abrir archivo…", key: "Ctrl+O", action: () => commands.openFile() },
    { label: "Abrir carpeta…", key: "Ctrl+Mayús+O", action: () => app.sidebar.pickFolder() },
  ]);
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

export class Toolbar {
  el: HTMLElement;
  /** 1.5.3: lo que no cabe en la barra de arriba va al menú ☰. */
  private menu: MenuItem[] = [];
  constructor() {
    this.el = h("div.toolbar", { role: "toolbar", "aria-label": "Herramientas" });
  }

  /** 2.1: menús de arriba para la barra de menús (solo con un editor de texto delante). */
  topMenus(): [string, MenuItem[]][] {
    this.render();
    const get = (name: string) => this.menu.find((m) => m.label === name)?.items || [];
    const edit = get("Editar");
    const isFind = (m: MenuItem) => /^(✓ )?(Buscar|Reemplazar|Marcar|Marcadores|Ir a)/.test(m.label);
    const out: [string, MenuItem[]][] = [["Archivo", get("Archivo")], ["Editar", edit.filter((m) => !isFind(m))], ["Buscar", edit.filter(isFind)], ["Ver", get("Ver")], ["Herramientas", get("Herramientas")]];
    return out.filter(([, items]) => items.some((i) => !i.separator));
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
    // 1.9: menú corto con submenús (Archivo, Editar, Ver, Herramientas), como WebStorm.
    const file: MenuItem[] = [];
    const edit: MenuItem[] = [];
    const view: MenuItem[] = [];
    const tools: MenuItem[] = [];
    let cur = file;
    const M = (_icon: string, label: string, key: string | null, fn: (b: HTMLElement) => void, pressed?: boolean, disabled?: boolean) => {
      cur.push({ label: `${pressed ? "✓ " : ""}${label}`, key: key || undefined, disabled, action: () => fn(el) });
    };
    const B = M;
    const msep = () => { if (cur.length && !cur[cur.length - 1].separator) cur.push({ separator: true, label: "" }); };
    const below = (_b: HTMLElement): [number, number] => [window.innerWidth - 320, 48];
    // Lo de la pestaña activa (sesión) primero, sin submenú.
    const own = t?.sessionMenu() || [];
    const session = own.length > 0;

    // ----- Archivo
    cur = file;
    M(I.newFile, "Nuevo archivo", "Ctrl+N", () => app.ws.newFile());
    M(I.openFile, "Abrir archivo…", "Ctrl+O", () => commands.openFile());
    M(I.folder, "Abrir carpeta…", "Ctrl+Mayús+O", () => app.sidebar.pickFolder());
    M(I.history, "Abrir rápido (recientes)", "Ctrl+P", () => commands.quickOpen());
    M(I.history, "Cerrados recientemente…", "Ctrl+Mayús+T", () => app.ws.closedMenu(60, 44));
    if (text) {
      msep();
      if (remote) B(I.save, "Guardar y subir al servidor", "Ctrl+S", () => app.ws.save());
      else B(I.save, "Guardar", "Ctrl+S", () => app.ws.save());
      M(I.save, "Guardar como…", "Ctrl+Mayús+S", () => app.ws.save(text, true));
      M(I.save, "Guardar todo", "Ctrl+Alt+S", () => app.ws.saveAll());
      if (text.source.kind !== "untitled") {
        M(I.refresh, text.source.kind === "remote" ? "Recargar desde el servidor" : "Recargar desde el disco", null, () => app.ws.reloadManual(text));
        M(I.openFile, "Imprimir…", null, () => import("./editmenu").then((m) => m.printText(text.title(), text.state.doc.toString())));
      }
    }

    // ----- Editar (solo con un archivo o un registro)
    cur = edit;
    if (!term && !session) {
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
      if (text) {
        msep();
        if (text.source.kind === "local" && RUNNABLE.test(text.source.path)) {
          if (isRunning()) B(I.stop, "Detener", "Mayús+F5", () => stopRun());
          else B(I.run, "Ejecutar el script", "F5", () => runActive());
        }
        if (STRUCTURED.has(text.lang.id)) B(I.format, "Formatear el documento", "Mayús+Alt+F", () => formatDocument(text), undefined, text.readonly);
        B(I.transform, "Convertir texto", null, (b) => transformMenu(...below(b)), undefined, text.readonly);
        // 2.1: como Notepad++: marcar con colores, marcadores, macros y reemplazar en todas.
        const v = () => app.ws.view;
        const npp = (fn: (m: typeof import("./npp"), v: import("@codemirror/view").EditorView) => unknown) => () => { const w = v(); if (w) import("./npp").then((m) => fn(m, w)); };
        const w0 = v();
        if (w0) cur.push(...colorMenus(w0));
        cur.push({ label: "Marcadores", items: [
          { label: "Poner / quitar marcador", key: "Ctrl+F2", action: npp((m, w) => m.toggleBookmark(w)) },
          { label: "Siguiente marcador", key: "F2", action: npp((m, w) => m.nextBookmark(w, 1)) },
          { label: "Marcador anterior", key: "Mayús+F2", action: npp((m, w) => m.nextBookmark(w, -1)) },
          { label: "Copiar las líneas marcadas", action: npp((m, w) => m.bookmarkedLines(w, "copy")) },
          { label: "Borrar las líneas marcadas", disabled: text.readonly, action: npp((m, w) => m.bookmarkedLines(w, "delete")) },
          { label: "Quitar todos los marcadores", key: "Ctrl+Mayús+F2", action: npp((m, w) => m.clearBookmarks(w)) },
        ] });
        cur.push({ label: "Macro", items: [
          { label: isRecording() ? "Parar la grabación de la macro" : "Grabar una macro", key: "Ctrl+Mayús+R", action: () => import("./npp").then((m) => m.toggleRecording()) },
          { label: "Repetir la macro", key: "Ctrl+Mayús+P", disabled: !hasMacro(), action: npp((m, w) => m.playMacro(w)) },
          { label: "Repetir la macro varias veces…", disabled: !hasMacro(), action: npp((m, w) => m.playMacroTimes(w)) },
        ] });
        if (!text.readonly) M(I.replace, "Reemplazar en las pestañas abiertas…", null, () => import("./npp").then((m) => m.replaceInTabs()));
        M(I.snippet, "Fragmentos y plantillas", "Ctrl+Mayús+I", () => app.sidebar.setView("snippets"));
        if (text.source.kind !== "untitled") {
          M(I.compare, "Comparar archivos…", "Ctrl+D", () => commands.compare());
          M(I.history, "Historial local del archivo", "Ctrl+Mayús+H", () => app.ws.toggleHistory(), text.historyOpen);
        }
      }
    }

    // ----- Ver
    cur = view;
    if (text) {
      M(I.wrap, "Ajuste de línea", "Alt+Z", () => commands.toggleWrap(), settings.wrap);
      M(I.eye, "Mostrar espacios y tabulaciones", null, () => commands.toggleWhitespace(), settings.showWhitespace);
      M(I.eye, "Mostrar el fin de línea (CR LF)", null, () => import("./npp").then((m) => m.toggleEol()), !!settings.showEol);
      if (text.lang.id === "markdown") B(I.eye, "Vista previa de Markdown", "Ctrl+Mayús+V", () => commands.toggleMdPreview(), text.mdMode !== "editor");
      if (STRUCTURED.has(text.lang.id) && (text.lang.id === "json" || text.lang.id === "yaml" || text.lang.id === "xml")) B(I.structure, "Vista de estructura", null, () => app.ws.toggleStructure(text), text.structureOpen);
    }
    if (text || log) M(I.panel, "Panel de salida", "Ctrl+J", () => toggleOutput(), outputVisible());
    if (!session) B(I.split, "Dividir el editor", "Ctrl+\\", () => app.ws.toggleSplit(), app.ws.groups.length > 1);
    msep();
    M(I.sidebar, settings.sidebar ? "Esconder el panel lateral" : "Mostrar el panel lateral", "Ctrl+B", () => commands.toggleSidebar());
    if (!session) M(I.focus, term ? "Pantalla completa" : "Modo concentración", "F11", () => toggleF11());
    M(I.present, "Presentar", "F9", () => import("./presentar").then((m) => m.togglePresent()), document.body.classList.contains("pres"));
    M(I.max, "Restaurar el tamaño de la ventana", "Ctrl+Mayús+F11", () => restoreWindow());
    msep();
    M(I.fontSize, "Letra más grande", "Ctrl+más", () => commands.zoomText(1));
    M(I.fontSize, "Letra más pequeña", "Ctrl+menos", () => commands.zoomText(-1));
    M(I.theme, isDark() ? "Tema claro" : "Tema oscuro", null, () => update({ theme: isDark() ? "light" : "dark" }));
    M(I.eye, "Nombres en formato título", null, () => update({ titleCase: !settings.titleCase }), settings.titleCase);

    // ----- Herramientas
    cur = tools;
    M(I.search, "Buscar conexión o pestaña…", "Ctrl+K", () => import("./palette").then((m) => m.openPalette()));
    if (t?.sessionRef()) M(I.split, "Sacar la pestaña a otra ventana", null, () => import("./detach").then((m) => m.detachTab(t)));
    if (text) M(I.format, "Hash del texto (MD5, SHA-1, SHA-256)…", null, () => { const w = app.ws.view; if (w) import("./npp").then((m) => m.hashDialog(w)); });
    M(I.terminal, "Reproducir una grabación…", null, () => import("./recorder").then((m) => m.pickRecording()));
    M(I.history, "Papelera de conexiones…", null, () => import("./trash").then((m) => m.openTrash()));
    msep();
    M(I.save, "Exportar toda la configuración…", null, () => import("./configio").then((m) => m.exportConfig()));
    M(I.openFile, "Importar configuración…", null, () => import("./configio").then((m) => m.importConfig()));
    if (settings.syncDir) M(I.refresh, "Sincronizar con la carpeta compartida", null, () => import("./foldersync").then((m) => m.check("manual")));
    msep();
    M(I.faults, "Informe de errores…", null, () => import("./report").then((m) => m.bugReport()));
    M(I.eye, "Primeros pasos y ayuda rápida", null, () => import("./whatsnew").then((m) => m.showWelcome()));

    const clean = (a: MenuItem[]) => {
      while (a.length && a[a.length - 1].separator) a.pop();
      return a;
    };
    if (own.length) menu.push(...own, { separator: true, label: "" });
    if (clean(file).length) menu.push({ label: "Archivo", items: file });
    if (clean(edit).length) menu.push({ label: "Editar", items: edit });
    menu.push({ label: "Ver", items: clean(view) });
    menu.push({ label: "Herramientas", items: clean(tools) });
    menu.push({ separator: true, label: "" });
    menu.push({ label: "Ajustes", key: "Ctrl+,", action: () => commands.openSettings() });
    menu.push({ label: "Atajos de teclado", key: "F1", action: () => import("./shortcutsheet").then((m) => m.showShortcuts()) });
  }
}
