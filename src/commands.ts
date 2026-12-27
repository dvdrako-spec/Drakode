// Comandos y atajos de teclado.
import { shortcutOverCard } from "./conncard";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { app } from "./app";
import { setMode } from "./chrome";
import { settings, update } from "./settings";
import { closeMenu, isDialogOpen } from "./ui";
import { CustomTab, TextTab } from "./workspace";
import { filesActive } from "./filestab";

export const commands = {
  async openFile() {
    const r = await openDialog({ multiple: true, title: "Abrir archivo" });
    const list = Array.isArray(r) ? r : r ? [r] : [];
    for (const p of list) await app.ws.openLocal(p);
  },
  toggleSidebar() {
    app.sidebar.toggle();
  },
  find(replace: boolean) {
    app.ws.openFind(replace);
  },
  toggleWhitespace() {
    update({ showWhitespace: !settings.showWhitespace });
    app.ws.applySettings();
  },
  /** F3 / Mayús+F3: siguiente / anterior. Sin el panel abierto, busca la palabra seleccionada. */
  findNext(back: boolean) {
    const g = app.ws.focused;
    const v = g.view;
    if (!g.find) app.ws.openFind(false);
    if (back) g.find?.prev();
    else g.find?.next();
    setTimeout(() => v?.focus(), 0);
  },
  toggleWrap() {
    const t = app.ws.active;
    if (t instanceof TextTab && t.lang.id === "markdown") update({ mdWrap: !settings.mdWrap });
    else update({ wrap: !settings.wrap });
    app.ws.applySettings();
  },
  toggleMdPreview() {
    const t = app.ws.active;
    if (t instanceof TextTab && t.lang.id === "markdown") app.ws.setMdMode(t.mdMode === "editor" ? "split" : t.mdMode === "split" ? "preview" : "editor", true);
  },
  setFontSize(n: number) {
    update({ fontSize: Math.max(9, Math.min(32, n)) });
    app.ws.applySettings();
  },
  /** 2.3: Ctrl + / − / 0: en una terminal cambia la suya; en el resto, la del editor. */
  zoomText(d: 1 | -1 | 0) {
    // Presentando se mueve el aumento, no la letra de cada día.
    if (document.body.classList.contains("pres")) return void import("./presentar").then((m) => m.zoomPresent(d));
    if (isTerminal()) update({ termFontSize: d ? Math.max(9, Math.min(32, settings.termFontSize + d)) : 15 });
    else commands.setFontSize(d ? settings.fontSize + d : 14);
  },
  async compare() {
    const t = app.ws.active;
    if (!(t instanceof TextTab)) return;
    const m = await import("./compare");
    const btn = app.toolbar.el.querySelector('[aria-label="Comparar archivos"]') as HTMLElement | null;
    const r = btn?.getBoundingClientRect();
    m.compareMenu(t, r ? r.left : 200, r ? r.bottom + 4 : 80);
  },
  async openSettings(section?: string) {
    const m = await import("./settingsview");
    m.openSettings(section);
  },
  async quickOpen() {
    const m = await import("./quickopen");
    m.quickOpen();
  },
};

function logTab(): any {
  const t = app.ws.active;
  return t instanceof CustomTab && t.type === "log" ? t : null;
}

function activeText(): TextTab | null {
  const t = app.ws.active;
  return t instanceof TextTab ? t : null;
}

function editorNeedsEscape(): boolean {
  const v = app.ws.focused.view;
  if (document.querySelector(".cm-tooltip-autocomplete, .cm-tooltip-lint")) return true;
  return !!v && v.state.selection.ranges.length > 1;
}

function isTerminal() {
  const t = app.ws.active;
  return t instanceof CustomTab && t.type === "terminal";
}

async function duplicateTerminal() {
  const t = app.ws.active as any;
  if (isTerminal() && typeof t.duplicate === "function") await t.duplicate();
}

async function localTerminal() {
  (await import("./terminal")).openLocalTerminal(app.sidebar.localRoot() || "");
}

/** F11: pantalla completa en la terminal; modo concentración en el editor. */
export async function toggleF11() {
  const t = app.ws.active;
  if (t instanceof CustomTab && t.type === "rdp") {
    const rdp = await import("./rdp");
    if (rdp.isRdpFull()) rdp.exitFull();
    else (t as unknown as import("./rdp").RdpTab).fullscreen(false);
    return;
  }
  const term = await import("./terminal");
  if (term.isFull() || (t instanceof CustomTab && t.type === "terminal")) {
    term.setFull(!term.isFull());
    return;
  }
  toggleFocusMode();
}

export function toggleFocusMode() {
  const on = !document.body.classList.contains("focus-mode");
  document.body.classList.toggle("focus-mode", on);
  if (on) {
    import("./ui").then(({ toast }) => toast("Modo concentración: F11 para salir"));
  }
  setTimeout(() => app.ws.groups.forEach((g) => g.view?.requestMeasure()), 50);
}

/** 2.5: Ctrl+Mayús+A, todas las sesiones abiertas a la vez. */
const overview = () => { import("./overview").then((m) => m.toggleOverview()); };

/** 2.0: Ctrl+Mayús+G pliega todos los grupos de pestañas (o los despliega si ya lo estaban). */
function foldAllTabs() {
  import("./group").then((m) => {
    const any = app.ws.allTabs().some((t) => { const c = app.ws.clientOf(t); return c && m.isFolded(c); });
    m.foldAll(app.ws, !any);
  });
}

/** Atajos globales (fase de captura, antes que el editor). */
export function installShortcuts() {
  window.addEventListener("keydown", (e) => {
    shortcutOverCard(e);
    if (isDialogOpen() || document.querySelector(".qo-scrim")) return;
    const ctrl = e.ctrlKey || e.metaKey;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    // 2.3: F9 presenta o termina, esté donde esté el cursor.
    if (k === "F9" && !ctrl && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) import("./presentar").then((m) => m.togglePresent());
      return;
    }
    let handled = true;
    const files = filesActive();
    const inTerm = !!(e.target as HTMLElement)?.closest?.(".xterm");
    const text = activeText();
    const inEditor = !!(e.target as HTMLElement)?.closest?.(".cm-editor");

    // En el escritorio remoto todas las teclas son del equipo remoto, salvo estas.
    if ((e.target as HTMLElement)?.classList?.contains("rdp-canvas")) {
      if (ctrl && k === "Tab") app.ws.cycleTab(e.shiftKey ? -1 : 1);
      else if (ctrl && (k === "PageDown" || k === "PageUp")) app.ws.cycleTab(k === "PageUp" ? -1 : 1, true);
      else if (ctrl && e.shiftKey && k === "F11") import("./winrescue").then((m) => m.restoreWindow());
      else if (k === "F11") toggleF11();
      else if (ctrl && e.shiftKey && k === "w") { if (app.ws.active) app.ws.closeTab(app.ws.active); }
      else if (ctrl && e.shiftKey && !e.altKey && k === "a") overview();
      else return;
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    // Dentro de la terminal casi todas las teclas son del servidor (Ctrl+W, Ctrl+E, Ctrl+R…).
    if (inTerm) {
      if (ctrl && k === "Tab") app.ws.cycleTab(e.shiftKey ? -1 : 1);
      else if (ctrl && !e.shiftKey && (k === "PageDown" || k === "PageUp")) app.ws.cycleTab(k === "PageUp" ? -1 : 1, true);
      else if (ctrl && e.shiftKey && k === "F11") import("./winrescue").then((m) => m.restoreWindow());
      else if (k === "F11") toggleF11();
      else if (ctrl && e.shiftKey && k === "w") { if (app.ws.active) app.ws.closeTab(app.ws.active); }
      else if (ctrl && e.shiftKey && k === "t") app.ws.reopenLast();
      else if (ctrl && e.shiftKey && k === "d") duplicateTerminal();
      else if (ctrl && e.altKey && k === "t") localTerminal();
      // 1.6: Ctrl+B esconde/enseña el árbol también desde la terminal; Ctrl+Mayús+K busca.
      else if (ctrl && !e.shiftKey && !e.altKey && k === "b") commands.toggleSidebar();
      else if (ctrl && e.shiftKey && k === "k") import("./palette").then((m) => m.openPalette());
      else if (ctrl && e.shiftKey && !e.altKey && k === "a") overview();
      else if (ctrl && e.shiftKey && k === "g") foldAllTabs();
      else if (ctrl && !e.altKey && (k === "+" || k === "=")) commands.zoomText(1);
      else if (ctrl && !e.shiftKey && !e.altKey && k === "-") commands.zoomText(-1);
      else if (ctrl && !e.shiftKey && !e.altKey && k === "0") commands.zoomText(0);
      else handled = false;
    } else if (ctrl && e.shiftKey && k === "o") app.sidebar.pickFolder();
    else if (ctrl && e.shiftKey && k === "s") app.ws.save(app.ws.active, true);
    else if (ctrl && e.shiftKey && k === "v") commands.toggleMdPreview();
    else if (ctrl && e.shiftKey && k === "h") app.ws.toggleHistory();
    else if (ctrl && e.shiftKey && k === "l" && logTab()) logTab().focusFilter();
    else if (ctrl && e.shiftKey && k === "t") app.ws.reopenLast();
    else if (ctrl && e.altKey && k === "t") localTerminal();
    else if (ctrl && e.shiftKey && k === "d" && isTerminal()) duplicateTerminal();
    else if (ctrl && e.shiftKey && k === "f") app.sidebar.setView("search");
    else if (ctrl && e.shiftKey && k === "e") app.sidebar.setView("files");
    else if (ctrl && e.shiftKey && k === "i") app.sidebar.setView("snippets");
    else if (ctrl && e.shiftKey && !e.altKey && k === "a") overview();
    // 1.6: Ctrl+K (y Ctrl+Mayús+K) = búsqueda global en pestañas y conexiones (también usuario@ip).
    else if (ctrl && !e.altKey && k === "k") import("./palette").then((m) => m.openPalette());
    else if (e.shiftKey && e.altKey && !ctrl && k === "f" && text) import("./lint").then((m) => m.formatDocument(text));
    else if (ctrl && !e.shiftKey && !e.altKey && k === "n") app.ws.newFile();
    else if (ctrl && !e.shiftKey && k === "o") commands.openFile();
    else if (ctrl && e.altKey && !e.shiftKey && k === "s") app.ws.saveAll();
    else if (ctrl && !e.shiftKey && k === "s") app.ws.save();
    else if (ctrl && !e.shiftKey && k === "p") commands.quickOpen();
    else if (ctrl && !e.shiftKey && k === "w") {
      if (app.ws.active) app.ws.closeTab(app.ws.active);
    } else if (ctrl && k === "Tab") app.ws.cycleTab(e.shiftKey ? -1 : 1);
    else if (ctrl && !e.shiftKey && !inEditor && (k === "PageDown" || k === "PageUp")) app.ws.cycleTab(k === "PageUp" ? -1 : 1, true);
    else if (ctrl && !e.shiftKey && k === "f" && !files) {
      if (logTab()) logTab().focusFilter();
      else if ((app.ws.active as any)?.type === "trace") (app.ws.active as any).focusFilter();
      else commands.find(false);
    } else if (ctrl && !e.shiftKey && k === "h" && !files) commands.find(true);
    else if (ctrl && !e.shiftKey && k === "g" && !files) app.ws.askGoToLine();
    else if (ctrl && e.shiftKey && k === "g") foldAllTabs();
    else if (ctrl && !e.shiftKey && !e.altKey && k === "d" && !files) commands.compare();
    else if (ctrl && !e.shiftKey && k === "j" && text) import("./runner").then((m) => m.toggleOutput());
    else if (ctrl && k === "\\") app.ws.toggleSplit();
    else if (ctrl && !e.shiftKey && k === "e") setMode(files ? "editor" : "remote");
    else if (ctrl && !e.shiftKey && k === "b") commands.toggleSidebar();
    else if (ctrl && k === ",") commands.openSettings();
    else if (ctrl && (k === "+" || k === "=")) commands.zoomText(1);
    else if (ctrl && k === "-") commands.zoomText(-1);
    else if (ctrl && k === "0") commands.zoomText(0);
    else if (e.altKey && !ctrl && k === "z") commands.toggleWrap();
    else if (ctrl && e.shiftKey && k === "F11") import("./winrescue").then((m) => m.restoreWindow());
    else if (k === "F11") toggleF11();
    else if (k === "F1" && !ctrl && !e.shiftKey && !e.altKey) import("./shortcutsheet").then((m) => m.showShortcuts());
    else if (k === "F8" && logTab()) logTab().toggleFaults();
    else if (ctrl && k === "F2" && logTab()) logTab().toggleBookmark();
    else if (k === "F2" && !ctrl && logTab()) logTab().nextBookmark(e.shiftKey ? -1 : 1);
    else if (k === "F5" && !files && text && !ctrl) import("./runner").then((m) => (e.shiftKey ? m.stopRun() : m.runActive()));
    else if (k === "F3" && !ctrl && !files && text) commands.findNext(e.shiftKey);
    // 1.5.3: Esc cierra el buscador, salvo que el editor lo necesite (autocompletar o varios cursores).
    else if (k === "Escape" && !files && app.ws.focused.find && !(inEditor && editorNeedsEscape())) app.ws.closeFind();
    else if (files && app.remote.handleKey(e)) {
      /* gestionado por la vista de archivos */
    } else handled = false;

    if (handled) {
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
    }
  }, true);
}
