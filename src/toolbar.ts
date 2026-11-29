// Barra de título propia y fila de iconos con tooltip y atajo.
import { getCurrentWindow } from "@tauri-apps/api/window";
import { app } from "./app";
import { I } from "./icons";
import { isDark, settings, update } from "./settings";
import { contextMenu, iconButton } from "./ui";
import { clear, h, svg } from "./util";
import { CustomTab, TextTab } from "./workspace";
import { commands, toggleF11 } from "./commands";
import { formatDocument, STRUCTURED } from "./lint";
import { isRunning, outputVisible, RUNNABLE, runActive, stopRun, toggleOutput } from "./runner";
import { transformMenu } from "./transform";

export function titlebar(): { el: HTMLElement; setTitle: (t: string) => void; center: HTMLElement } {
  const win = getCurrentWindow();
  const title = h("div.title", { "data-tauri-drag-region": "" });
  const center = h("div", { style: { display: "flex", justifyContent: "center", flexGrow: "1" }, "data-tauri-drag-region": "" });
  const brand = h("div.brand", { "data-tauri-drag-region": "" },
    svg(I.logo()),
    h("span.name", { "data-tauri-drag-region": "" }, "Drakode"),
    iconButton(I.sidebar, "Plegar o abrir el panel lateral", "Ctrl+B", () => commands.toggleSidebar(), "icon-btn"),
  );
  const maxBtn = h("button", { "aria-label": "Maximizar", onclick: () => win.toggleMaximize() }, svg(I.max));
  const el = h("header.titlebar", { "data-tauri-drag-region": "" },
    brand,
    title,
    center,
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
    setTitle: (t: string) => {
      title.textContent = t;
      title.style.display = center.childElementCount ? "none" : "";
      document.title = t ? `${t} · Drakode` : "Drakode";
    },
  };
}

export class Toolbar {
  el: HTMLElement;
  constructor() {
    this.el = h("div.toolbar", { role: "toolbar", "aria-label": "Herramientas" });
  }

  render() {
    const el = this.el;
    clear(el);
    const t = app.ws.active;
    const text = t instanceof TextTab ? t : null;
    const log = t instanceof CustomTab && t.type === "log" ? (t as any) : null;
    const term = t instanceof CustomTab && t.type === "terminal";
    const remote = text?.source.kind === "remote";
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
    const sep = () => el.appendChild(h("span.sep"));

    B(I.newFile, "Nuevo archivo", "Ctrl+N", () => app.ws.newFile());
    B(I.openFile, "Abrir archivo", "Ctrl+O", () => commands.openFile());
    B(I.folder, "Abrir carpeta", "Ctrl+Mayús+O", () => app.sidebar.pickFolder());
    if (remote) B(I.save, "Guardar y subir al servidor", "Ctrl+S", () => app.ws.save(), undefined, !text);
    else B(I.save, "Guardar", "Ctrl+S", () => app.ws.save(), undefined, !text);
    B(I.history, "Cerrados recientemente", "Ctrl+Mayús+T", (b) => app.ws.closedMenu(...below(b)));
    sep();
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
        B(I.undo, "Deshacer", "Ctrl+Z", () => app.ws.undo(), undefined, !text || text.readonly);
        B(I.redo, "Rehacer", "Ctrl+Y", () => app.ws.redo(), undefined, !text || text.readonly);
        sep();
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
        B(I.folderSearch, "Buscar en la carpeta", "Ctrl+Mayús+F", () => app.sidebar.setView("search"));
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
        B(I.snippet, "Fragmentos y plantillas", "Ctrl+Mayús+I", () => app.sidebar.setView("snippets"));
      }
      if (text || log) B(I.panel, "Panel de salida", "Ctrl+J", () => toggleOutput(), outputVisible());
      sep();
      B(I.wrap, "Ajuste de línea", "Alt+Z", () => commands.toggleWrap(), settings.wrap);
      if (text?.lang.id === "markdown") {
        B(I.eye, "Vista previa de Markdown", "Ctrl+Mayús+V", () => commands.toggleMdPreview(), text.mdMode !== "editor");
      }
      B(I.split, "Dividir el editor", "Ctrl+\\", () => app.ws.toggleSplit(), app.ws.groups.length > 1);
      if (text && text.source.kind !== "untitled") {
        B(I.compare, "Comparar archivos", "Ctrl+D", () => commands.compare());
        B(I.history, "Historial local del archivo", "Ctrl+Mayús+H", () => app.ws.toggleHistory(), text.historyOpen);
      }
    }
    B(I.fontSize, "Tamaño de letra", "Ctrl+más / Ctrl+menos", (b) => {
      contextMenu(...below(b), [11, 12, 13, 14, 15, 16, 18, 20].map((n) => ({
        label: `${n === settings.fontSize ? "✓ " : "   "}${n} px`,
        action: () => commands.setFontSize(n),
      })));
    });
    B(I.focus, term ? "Pantalla completa" : "Modo concentración", "F11", () => toggleF11());
    B(I.theme, "Tema claro / oscuro", null, () => update({ theme: isDark() ? "light" : "dark" }));
    el.appendChild(h("span.grow"));
    const conn = app.remote?.activeConnLabel();
    if (conn) el.appendChild(h("span.conn-pill", null, h("span.dot.on", { "aria-label": "Conectado" }), conn));
    B(I.servers, "Conexiones: terminal y archivos", "Ctrl+Mayús+K", () => app.sidebar.setView("conns"));
    B(I.settings, "Ajustes", "Ctrl+,", () => commands.openSettings());
  }
}
