// Barra de título propia y fila de iconos con tooltip y atajo.
import { adminLabel } from "./adminshell";
import { fxOn } from "./effects";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { app } from "./app";
import { hasMacro, isRecording } from "./npp";
import { colorMenus } from "./linemarks";
import { I } from "./icons";
import { wrapOn } from "./editorext";
import { isDark, settings, update } from "./settings";
import { contextMenu, iconButton, MenuItem } from "./ui";
import { mountIsla } from "./isla";
import { displayName } from "./names";
import { clear, h, svg } from "./util";
import { CustomTab, TextTab } from "./workspace";
import { commands, toggleF11 } from "./commands";
import { formatDocument, STRUCTURED } from "./lint";
import { isRunning, outputVisible, RUNNABLE, runActive, stopRun, toggleOutput } from "./runner";
import { transformMenu } from "./transform";
import { restoreWindow, toggleMaximizeSafe } from "./winrescue";
import { clientTone, inkOn } from "./clientcolor";
import { autoColor, clientColor } from "./group";
import { tiraClientes } from "./clientes";
import { delante } from "./delante";
import { clienteDe } from "./dequien";
import { openTabsList } from "./tabslist";

/**
 * La cabecera: logo (con los menús), Inicio, los clientes abiertos, la isla, el
 * buscador, la llave de Bitwarden, el tema y los botones de ventana. Las
 * pestañas van dentro de la sesión (tira.ts).
 */
export function titlebar(): { el: HTMLElement; renderWhere: () => void; pintaClientes: () => void; setTitle: (t: string) => void } {
  const win = getCurrentWindow();
  const clientes = tiraClientes();
  // Cuántas pestañas hay; al tocarlo sale la lista para buscarlas y cerrarlas.
  const count = h("span");
  const allTabs: HTMLElement = h("button.tb-more", { type: "button", "aria-label": "Todas las pestañas", "data-tip": "Todas las pestañas: buscar y cerrar", "aria-haspopup": "dialog", "aria-expanded": "false", onclick: () => openTabsList(allTabs) }, count, svg(I.chevronDown));
  const home = iconButton(I.home, "Inicio", null, () => app.ws.goHome(), "tb-btn.tb-home");
  const search = h("button.tb-search", { type: "button", "aria-label": "Buscar equipo o acción", onclick: () => import("./palette").then((m) => m.openPalette()) },
    svg(I.search), h("span", null, "Buscar equipo o acción"), h("kbd", null, "Ctrl+K"));
  const theme = iconButton(I.sun, "Tema claro", null, () => update({ theme: isDark() ? "light" : "dark" }), "tb-btn.tb-theme");
  let shown: boolean | null = null;
  const paintTheme = () => {
    const dark = isDark();
    if (dark === shown) return;
    shown = dark;
    const label = dark ? "Cambiar a tema claro" : "Cambiar a tema oscuro";
    theme.replaceChildren(svg(dark ? I.sun : I.moon));
    theme.setAttribute("aria-label", label);
    theme.dataset.tip = label;
  };
  // 2.6: la isla: lo que está en marcha, los avisos y las sesiones.
  const island = mountIsla();
  // 1.7: la llave cambia de color (verde, ámbar sin conexión, rojo bloqueada) y abre un menú.
  const key: HTMLElement = iconButton(I.key, "Bitwarden: desbloquear y ver el estado", null, () => {
    const r = key.getBoundingClientRect();
    import("./bwkey").then((m) => m.keyMenu(r.right - 300, r.bottom + 4));
  }, "tb-btn.tb-key");
  import("./bwkey").then((m) => m.attachKey(key));
  // 2.3: modo Presentar (F9). Mientras dura, el mismo botón enseña el tiempo y lo termina.
  const present = h("button.tb-present", { "aria-label": "Presentar", "data-tip": "Presentar: letra grande, sin árbol, avisos callados y datos ficticios", "data-key": "F9", onclick: () => import("./presentar").then((m) => m.togglePresent()) },
    svg(I.present), h("span", null, "Presentar"));
  const maxBtn = h("button", { "aria-label": "Maximizar", onclick: () => toggleMaximizeSafe() }, svg(I.max));
  // 2.7: los menús (Archivo, Editar, Buscar, Ver…) salen del logo: en la barra
  // les quitaban a las pestañas más de un cuarto del ancho.
  const logo: HTMLElement = h("button.tb-logo", { type: "button", "aria-label": "Menús: Archivo, Editar, Buscar, Ver y Herramientas", "data-tip": "Menús", "aria-haspopup": "menu", onclick: () => {
    const r = logo.getBoundingClientRect();
    contextMenu(r.left, r.bottom + 4, app.toolbar.logoMenu());
  } }, svg(I.logo(22)), svg(I.chevronDown));
  const el = h("header.titlebar.cabeza", { "data-tauri-drag-region": "" },
    logo,
    home,
    clientes.el,
    allTabs,
    h("div.tb-drag", { "data-tauri-drag-region": "" }),
    island.gap,
    search,
    present,
    key,
    theme,
    h("div.winbtns", null,
      h("button", { "aria-label": "Minimizar", onclick: () => win.minimize() }, svg(I.min)),
      maxBtn,
      h("button.close", { "aria-label": "Cerrar", onclick: () => win.close() }, svg(I.close)),
    ),
  );
  // Como en cualquier ventana, sus botones no se quedan con el teclado: si no, lo que
  // se escribe después de maximizar no llega a la sesión y Intro la vuelve a encoger.
  el.querySelector(".winbtns")!.addEventListener("mousedown", (e) => e.preventDefault());
  el.addEventListener("dblclick", (e) => {
    if ((e.target as HTMLElement).hasAttribute("data-tauri-drag-region") || e.target === clientes.el) toggleMaximizeSafe();
  });
  const pintaClientes = () => {
    clientes.pinta();
    const n = app.ws ? app.ws.allTabs().length : 0;
    allTabs.classList.toggle("show", n > 1);
    if (count.textContent !== String(n)) count.textContent = String(n);
  };
  const renderWhere = () => {
    island.sync();
    app.sidebar?.sync();
    paintTheme();
    pintaClientes();
    home.setAttribute("aria-pressed", String(app.ws.atHome()));
    // El color del cliente que se ve: también en su página y en los archivos de su servidor.
    const { cliente, conn } = delante();
    const root = document.documentElement;
    const color = cliente ? clientColor(conn || app.remote?.conns.find((c) => clienteDe(c) === cliente) || null) || autoColor(cliente) : "";
    root.style.setProperty("--client-line", clientTone(color) || "transparent");
    root.style.setProperty("--client-ink", color ? inkOn(color) : "#111316");
    root.classList.toggle("has-client", !!cliente);
    root.classList.toggle("fx-cut", !!app.ws.active?.isCut() && fxOn());
  };
  // Los nombres se esconden o vuelven según el sitio que quede.
  new ResizeObserver(clientes.mide).observe(el);
  document.fonts?.ready.then(clientes.mide);
  return {
    el,
    renderWhere,
    pintaClientes,
    setTitle: (t: string) => {
      document.title = t ? `${t} · Drakode` : "Drakode";
    },
  };
}

/** Menú del «+» de «Este PC». */
export function newTabMenu(x: number, y: number) {
  const conns = app.remote.sshConns();
  contextMenu(x, y, [
    { title: true, label: "Nueva pestaña" },
    { label: "Buscar conexión o pestaña…", key: "Ctrl+K", action: () => import("./palette").then((m) => m.openPalette()) },
    { label: "Terminal PowerShell", key: "Ctrl+Alt+T", action: () => import("./terminal").then((m) => m.openLocalTerminal(app.sidebar.localRoot() || "")) },
    { label: adminLabel(), action: () => import("./adminshell").then((m) => m.powershellAdmin(app.sidebar.localRoot() || "")) },
    ...(conns.length ? [{ separator: true, label: "" }, ...conns.slice(0, 12).map((c) => ({ label: `Terminal · ${displayName(c.name)}`, key: c.host, action: () => import("./terminal").then((m) => m.openTerminal(c.id)) }))] : []),
    { separator: true, label: "" },
    { label: "Nuevo archivo", key: "Ctrl+N", action: () => app.ws.newFile() },
    { label: "Abrir archivo…", key: "Ctrl+O", action: () => commands.openFile() },
    { label: "Abrir carpeta…", key: "Ctrl+Mayús+O", action: () => app.sidebar.pickFolder() },
  ]);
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

  /** El menú del logo: todo lo que no es de una sesión. */
  logoMenu(): MenuItem[] {
    const top: MenuItem[] = this.topMenus().map(([label, items]) => ({ label, items }));
    const go = (m: Promise<unknown>) => void m;
    return [
      ...top,
      { separator: true, label: "" },
      { label: "Terminal PowerShell", key: "Ctrl+Alt+T", action: () => go(import("./terminal").then((m) => m.openLocalTerminal(app.sidebar.localRoot() || ""))) },
      { label: adminLabel(), action: () => go(import("./adminshell").then((m) => m.powershellAdmin(app.sidebar.localRoot() || ""))) },
      { separator: true, label: "" },
      { label: "Presentar", key: "F9", action: () => go(import("./presentar").then((m) => m.togglePresent())) },
      { label: "Túneles", action: () => go(import("./tunnelspanel").then((m) => m.openTunnels())) },
      { label: "Guía de pruebas", action: () => go(import("./guiapruebas").then((m) => m.openGuide())) },
      { label: "Ajustes", key: "Ctrl+,", action: () => commands.openSettings() },
      { label: "Atajos de teclado", key: "F1", action: () => go(import("./shortcutsheet").then((m) => m.showShortcuts())) },
    ];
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
      M(I.wrap, "Ajuste de línea", "Alt+Z", () => commands.toggleWrap(), wrapOn(text));
      M(I.eye, "Mostrar espacios y tabulaciones", null, () => commands.toggleWhitespace(), settings.showWhitespace);
      M(I.eye, "Mostrar el fin de línea (CR LF)", null, () => import("./npp").then((m) => m.toggleEol()), !!settings.showEol);
      if (text.lang.id === "markdown") B(I.eye, "Markdown: código, dividido o vista", "Ctrl+Mayús+V", () => commands.toggleMdPreview());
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
    M(I.grid, "Sesiones abiertas", "Ctrl+Mayús+A", () => import("./overview").then((m) => m.openOverview()));
    if (t?.sessionRef() || t?.ref()) M(I.split, "Sacar la pestaña a otra ventana", null, () => import("./detach").then((m) => m.detachTab(t)));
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
    if (clean(file).length) menu.push({ label: "Archivo", items: file });
    if (clean(edit).length) menu.push({ label: "Editar", items: edit });
    menu.push({ label: "Ver", items: clean(view) });
    menu.push({ label: "Herramientas", items: clean(tools) });
  }
}
