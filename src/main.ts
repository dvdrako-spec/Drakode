// Arranque de Drakode: monta la ventana y conecta las piezas.
// Solo los juegos que hacen falta: latino y los marcos de htop o mc.
import "@fontsource/ibm-plex-sans/latin-400.css";
import "@fontsource/ibm-plex-sans/latin-500.css";
import "@fontsource/ibm-plex-sans/latin-600.css";
import "@fontsource/ibm-plex-sans/latin-ext-400.css";
import "@fontsource/ibm-plex-sans/latin-ext-500.css";
import "@fontsource/ibm-plex-sans/latin-ext-600.css";
import "@fontsource/cascadia-mono/latin-400.css";
import "@fontsource/cascadia-mono/latin-600.css";
import "@fontsource/cascadia-mono/latin-ext-400.css";
import "@fontsource/cascadia-mono/latin-ext-600.css";
import "@fontsource/cascadia-mono/extra-400.css";
import "@fontsource/cascadia-mono/extra-600.css";
import "@fontsource/cascadia-mono/symbols2-400.css";
import "@fontsource/cascadia-mono/symbols2-600.css";
import "@fontsource/cascadia-mono/braille-400.css";
import "@fontsource/cascadia-mono/braille-600.css";
import "./tokens.css";
import "./styles.css";
import "./diseno.css";
import "./effects.css";
import "./lienzo.css";
import "./isla.css";
import "./repaso.css";
import "./ayuda.css";
import "./armario.css";
import "./paginas.css";
import "./detalles.css";
import "./rediseno.css";
import "./puente.css";
import "./fuentes";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { listen } from "@tauri-apps/api/event";
import { api } from "./api";
import { app, initApp } from "./app";
import { onRefreshChrome, onSetMode, refreshChrome, setStartupTimes } from "./chrome";
import { installShortcuts } from "./commands";
import { installHistoryPanel } from "./historyview";
import { renderClosed, renderHome, welcome } from "./inicio";
import { RemoteView } from "./remote";
import { bootScene, fxReady } from "./effects";
import { FilesTab, filesActive, openFiles } from "./filestab";
import { flushHistory } from "./cmdhistory";
import { flushSettings, loadSettings, onSettingsChange, onSettingsReset, retrySettings, settings, settingsError } from "./settings";
import { Sidebar } from "./sidebar";
import { titlebar, Toolbar } from "./toolbar";
import { onTunnels, tunnelCount } from "./tunnelspanel";
import { ask, initTooltips, toast } from "./ui";
import { errMsg, h } from "./util";
import { TextTab, Workspace } from "./workspace";

const t0 = performance.now();

// 1.6: los fallos de la interfaz también van al informe de errores.
window.addEventListener("error", (e) => import("./ui").then((m) => m.noteError(`JS: ${e.message} (${e.filename?.split("/").pop()}:${e.lineno})`)));
window.addEventListener("unhandledrejection", (e) => import("./ui").then((m) => m.noteError(`Promesa: ${errMsg(e.reason)}`)));

let jsStart = 0;

async function main() {
  api.startupMs().then((ms) => (jsStart = Math.max(0, ms - Math.round(performance.now() - t0)))).catch(() => {});
  await loadSettings();
  initTooltips();
  // 2.0: cierre por inactividad.
  import("./idle").then((m) => m.startIdle());
  // 2.0: arrastrar y soltar entre elementos de Drakode en Windows (WebView2).
  import("./dndfix").then((m) => m.installDndFix(!!(window as { __DRAKODE_DND__?: boolean }).__DRAKODE_DND__));

  const root = document.getElementById("app")!;
  const tb = titlebar();
  const ws = new Workspace();
  const sidebar = new Sidebar();
  const toolbar = new Toolbar();
  const remote = new RemoteView();
  initApp({ ws, sidebar, toolbar, remote });
  installHistoryPanel();

  const welcomeEl = welcome();
  ws.welcome = welcomeEl;
  const main = h("div.main", null, ws.el, welcomeEl);
  const editorBody = h("div.body", null, sidebar.el, main);
  const bodySlot = h("div", { style: { flexGrow: "1", display: "flex", flexDirection: "column", minHeight: "0" } });
  const statusSlot = h("div");
  const dropOverlay = h("div.drop-overlay", null, "Suelta para abrir");
  root.append(tb.el, bodySlot, statusSlot, dropOverlay);
  // 2.3.1: el logo se dibuja y de él sale la ventana.
  const boot = getCurrentWindow().label === "main" && (await fxReady()) ? bootScene(() => ws.isEmpty()) : null;

  const computeTitle = () => {
    const t = ws.active;
    if (!t) return "";
    let where = "";
    if (t instanceof TextTab && t.source.kind === "remote") where = `${t.source.connName} (servidor)`;
    else if (t instanceof TextTab && t.source.kind === "local" && sidebar.root.kind === "local") where = sidebar.root.path.split(/[\\/]/).filter(Boolean).pop() || "";
    else if (sidebar.root.kind === "remote") where = sidebar.root.connName;
    return `${t.isDirty() ? "● " : ""}${t.title()}${where ? " — " + where : ""}`;
  };
  const syncChrome = () => {
    tb.setTitle(computeTitle());
    tb.renderWhere();
    if (ws.atHome()) renderClosed();
    // El árbol va a la rama de la pestaña abierta.
    document.dispatchEvent(new Event("drakode-tab"));
  };
  document.addEventListener("drakode-home", () => { renderHome().catch(() => {}); });
  onRefreshChrome(() => {
    syncChrome();
    sidebar.render();
  });
  ws.onChange = syncChrome;

  // Cada pestaña que cambia puede cambiar su cliente en la cabecera y el estado de abajo.
  let asked = 0;
  ws.onTabs = () => {
    cancelAnimationFrame(asked);
    asked = requestAnimationFrame(() => {
      tb.pintaClientes();
      if (!(ws.active instanceof TextTab)) ws.renderStatus();
    });
  };
  bodySlot.appendChild(editorBody);
  statusSlot.appendChild(ws.statusbar);
  // «remote» abre la pestaña de archivos; «editor» vuelve a la última pestaña que no sea esa.
  onSetMode((m) => {
    if (m === "remote") {
      openFiles();
      return;
    }
    if (filesActive()) {
      const g = ws.focused;
      const other = g.tabs.filter((t) => !(t instanceof FilesTab)).pop();
      if (other) ws.activate(other);
    }
    ws.groups.forEach((g) => g.view?.requestMeasure());
  });

  onSettingsChange(() => {
    sidebar.setVisible(settings.sidebar);
    refreshChrome();
  });
  // 2.3.1: lo que cambia sin tocarlo aquí se tiene que ver también.
  onSettingsReset((keys) => {
    ws.applySettings();
    sidebar.connsChanged();
    if (keys.includes("idleMinutes")) import("./idle").then((m) => m.startIdle());
    for (const t of ws.allTabs()) (t as { settingsReset?: (k: string[]) => void }).settingsReset?.(keys);
  });
  onTunnels(() => sidebar.setTunnels(tunnelCount()));
  sidebar.setVisible(settings.sidebar);
  // 1.6: abre el último panel (por defecto, Conexiones) sin cambiar si estaba escondido.
  sidebar.setView(settings.sideView || "conns", false).catch(() => {});
  ws.showWelcome();
  refreshChrome();
  installShortcuts();
  const isMain = getCurrentWindow().label === "main";
  const remoteReady = remote.init().catch(() => {});
  // El panel de la última vez se cargó sin conexiones: ahora ya se sabe de quién es cada cosa.
  remoteReady.then(() => sidebar.connsChanged());
  remote.onConnChange = () => {
    sidebar.connsChanged();
    if (ws.atHome()) renderHome().catch(() => {});
    if (isMain) import("./tray").then((m) => m.trayConnsChanged()).catch(() => {});
  };
  if (isMain) remoteReady.then(() => import("./tray").then((m) => m.initTray())).catch(() => {});
  // 1.7: una ventana sacada aparte solo abre la pestaña que se le pasó.
  if (!isMain) {
    document.body.classList.add("detached");
  } else {
    remoteReady.then(() => ws.restoreSession()).then(async () => {
      await ws.offerRecovery().catch(() => {});
      if (ws.isEmpty()) renderClosed();
      // 1.7: novedades tras actualizar, asistente de la primera vez y carpeta compartida.
      import("./whatsnew").then((m) => m.afterStart()).catch(() => {});
    }).catch(() => {});
  }
  // Arrastrar pestañas entre ventanas; lo que nos pasen se abre con las conexiones ya leídas.
  remoteReady.then(async () => {
    (await import("./tabdrag")).installTabDrag();
    await (await import("./detach")).receiveHandoff();
  }).catch(() => {});
  // Otra ventana de Drakode (p. ej. «Abrir con Drakode») nos pasa sus rutas.
  if (isMain) listen<string[]>("open-paths", async (e) => {
    for (const p of e.payload) await openPath(p);
  }).catch(() => {});

  // 2.0: la posición que da Windows al soltar archivos puede venir relativa a la
  // ventana o a la pantalla según la versión de WebView2: se prueban las dos.
  let winPos = { x: 0, y: 0 };
  const elsAt = (pos: { x: number; y: number }): Element[] => {
    const dpr = window.devicePixelRatio || 1;
    const out: Element[] = [];
    const a = document.elementFromPoint(pos.x / dpr, pos.y / dpr);
    if (a) out.push(a);
    const b = document.elementFromPoint((pos.x - winPos.x) / dpr, (pos.y - winPos.y) / dpr);
    if (b && b !== a) out.push(b);
    return out;
  };
  // Arrastrar y soltar: encima de una carpeta del servidor se sube por SFTP; en el resto, se abre.
  const uploadTarget = (pos: { x: number; y: number }) => {
    for (const el of elsAt(pos)) {
      const t = remote.dropTarget(el) || sidebar.dropTarget(el);
      if (t) return t;
    }
    return null;
  };
  // 1.8: soltar encima de una terminal SSH sube a la carpeta en la que está.
  const termTarget = (pos: { x: number; y: number }) => {
    const el = elsAt(pos).find((x) => x.closest(".xterm"));
    if (!el) return null;
    const t = ws.allTabs().find((x) => (x as { type?: string }).type === "terminal" && (x as { el?: HTMLElement }).el?.contains(el)) as import("./terminal").TerminalTab | undefined;
    const dir = t?.dropDir();
    return t && dir ? { t, dir } : null;
  };
  let dropHi: Element | null = null;
  const highlight = (pos: { x: number; y: number } | null) => {
    dropHi?.classList.remove("drop-up");
    dropHi = null;
    if (!pos) return;
    const els = elsAt(pos);
    const el = els.find((x) => x.closest("[data-dir], .tree, .pane")) || els[0];
    const row = el?.closest("[data-dir]") || el?.closest(".tree, .pane");
    if (row) {
      row.classList.add("drop-up");
      dropHi = row;
    }
  };
  getCurrentWebview().onDragDropEvent(async (e) => {
    const p = e.payload;
    if (p.type === "enter") getCurrentWindow().innerPosition().then((q) => (winPos = { x: q.x, y: q.y })).catch(() => {});
    if (p.type === "enter" || p.type === "over") {
      const up = uploadTarget(p.position);
      const tt = up ? null : termTarget(p.position);
      dropOverlay.textContent = up ? `Suelta para subir a ${up.dir}` : tt ? `Suelta para subir a ${tt.t.conn.name}:${tt.dir}` : "Suelta para abrir";
      dropOverlay.classList.toggle("upload", !!up || !!tt);
      dropOverlay.classList.add("show");
      highlight(up ? p.position : null);
    } else if (p.type === "leave") {
      dropOverlay.classList.remove("show");
      highlight(null);
    } else if (p.type === "drop") {
      dropOverlay.classList.remove("show");
      highlight(null);
      const up = uploadTarget(p.position);
      if (up) {
        await remote.uploadPaths(up.connId, p.paths, up.dir);
        sidebar.afterUpload(up.connId);
        return;
      }
      const tt = termTarget(p.position);
      if (tt) return tt.t.dropUpload(p.paths);
      for (const path of p.paths) await openPath(path);
    }
  }).catch(() => {});

  // Cerrar la ventana: preguntar por cambios sin guardar
  const win = getCurrentWindow();
  let closing = false;
  win.onCloseRequested(async (ev) => {
    ev.preventDefault();
    // Dos clics en la X no abren dos preguntas.
    if (closing) return;
    closing = true;
    try {
      // 1.7: se guarda ANTES de preguntar (al cerrar, las pestañas aún están abiertas).
      await ws.saveSessionNow().catch(() => {});
      if (!((await remote.confirmQuit()) && (await ws.confirmQuit()))) return;
      // Los ajustes se guardan con retardo: los últimos no se pierden al salir.
      while (!(await flushSettings())) {
        const r = await ask("Hay cambios en los ajustes sin guardar", `${settingsError()}\n\nSi cierras ahora, se pierden.`, [
          { label: "Cerrar igual", value: "close", danger: true },
          { label: "No cerrar", value: "" },
          { label: "Reintentar", value: "retry", primary: true },
        ], "");
        if (!r) return;
        if (r === "close") break;
        retrySettings();
      }
      await ws.clearDrafts().catch(() => {});
      await flushHistory();
      await win.destroy();
    } catch (e) {
      toast(errMsg(e), "error");
    } finally {
      closing = false;
    }
  });

  window.addEventListener("focus", () => ws.checkExternalChanges());
  // Evita el menú contextual del navegador fuera de campos de texto
  document.addEventListener("contextmenu", (e) => {
    const t = e.target as HTMLElement;
    // 1.5.3: menú propio dentro del editor de texto (no el genérico del navegador).
    const ed = t.closest(".editor-host .cm-editor");
    const v = ed ? ws.groups.find((g) => g.view?.dom === ed)?.view : null;
    if (v) {
      e.preventDefault();
      // Clic derecho fuera de la selección: mueve el cursor allí (como el Bloc de notas).
      const pos = v.posAtCoords({ x: e.clientX, y: e.clientY });
      if (pos !== null && !v.state.selection.ranges.some((r) => pos >= r.from && pos <= r.to)) v.dispatch({ selection: { anchor: pos }, userEvent: "select.pointer" });
      import("./editmenu").then((m) => m.editorMenu(v, e.clientX, e.clientY));
      return;
    }
    if (!t.closest("input, textarea, .cm-content, .md-preview, .log-scroll")) e.preventDefault();
  });
  // Evita que soltar un archivo abra la página
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => e.preventDefault());

  // La ventana nace escondida y se enseña ya pintada (sin parpadeo blanco).
  requestAnimationFrame(() => requestAnimationFrame(async () => {
    if (getCurrentWindow().label === "main") {
      // 1.7: donde estaba la última vez (con un límite: si tarda, se enseña igual).
      await Promise.race([import("./winstate").then((m) => m.restoreBounds()), new Promise((r) => setTimeout(r, 150))]).catch(() => {});
    }
    win.show().catch(() => {}).then(() => boot?.play());
    const ui = Math.round(performance.now() - t0);
    Promise.all([api.startupMs(), api.startupMarks().catch(() => "")]).then(([total, marks]) => {
      setStartupTimes({ total, ui });
      // 1.8: con el detalle (Rust, ventana, primer JS) para saber qué parte tarda.
      api.diagLog(`arranque: ventana lista en ${total} ms (interfaz ${ui} ms; ${marks}${marks ? ", " : ""}js ${jsStart} ms)`).catch(() => {});
    }).catch(() => {});
  }));

  // Primera vez tras el cambio de nombre: se han traído los datos de Nodo.
  api.appPaths().then((p) => {
    if (p.migrated) toast("Drakode es el nuevo nombre de Nodo. Se han copiado tus conexiones, ajustes, fragmentos y registros; las carpetas de Nodo siguen intactas.", "info", 9000);
  }).catch(() => {});

  import("./adminshell").then((m) => m.checkSudo()).catch(() => {});
  if (!isMain) return;
  // 1.7: tamaño, posición y monitor de la última vez.
  import("./winstate").then((m) => m.trackWindow()).catch(() => {});

  // ¿Hay una versión nueva en GitHub? (si está activado; no retrasa el arranque)
  import("./updates").then((m) => m.scheduleUpdateCheck()).catch(() => {});

  // Archivos pasados por línea de comandos («Abrir con Drakode»)
  try {
    for (const p of await api.startupPaths()) await openPath(p);
  } catch {}
}

async function openPath(path: string) {
  try {
    const st = await api.stat(path);
    if (!st.exists) return;
    if (st.dir) await app.sidebar.openLocalFolder(path);
    else await app.ws.openLocal(path);
  } catch (e) {
    toast(errMsg(e), "error");
  }
}

main().catch((e) => {
  console.error(e);
  document.body.textContent = `Error al iniciar Drakode: ${errMsg(e)}`;
});
