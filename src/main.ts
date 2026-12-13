// Arranque de Drakode: monta la ventana y conecta las piezas.
import "./styles.css";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { listen } from "@tauri-apps/api/event";
import { api } from "./api";
import { app, initApp } from "./app";
import { onRefreshChrome, onSetMode, refreshChrome, setStartupTimes } from "./chrome";
import { commands, installShortcuts } from "./commands";
import { installHistoryPanel } from "./historyview";
import { I } from "./icons";
import { RemoteView } from "./remote";
import { FilesTab, filesActive, openFiles } from "./filestab";
import { loadSettings, onSettingsChange, settings } from "./settings";
import { Sidebar } from "./sidebar";
import { titlebar, Toolbar } from "./toolbar";
import { initTooltips, toast } from "./ui";
import { clear, errMsg, h, svg } from "./util";
import { TextTab, Workspace } from "./workspace";

const closedBlock = h("div.bento-list");
const quickConnsBlock = h("div.bento-list");

function renderClosed() {
  clear(closedBlock);
  const list = app.ws.closed.slice(0, 5);
  if (!list.length) {
    closedBlock.appendChild(h("div.bento-empty", null, "Sin pestañas cerradas recientemente"));
    return;
  }
  closedBlock.append(...list.map((r) => h("button.bento-row", { onclick: () => app.ws.reopen(r), title: r.path },
    h("span.bento-row-name", null, r.title),
    h("span.bento-row-sub", null, r.connName ? `${r.connName} · ${r.path}` : r.path))));
}

function renderQuickConns() {
  clear(quickConnsBlock);
  const conns = app.remote.conns.slice(0, 6);
  if (!conns.length) {
    quickConnsBlock.appendChild(h("div.bento-empty", null, "Crea tu primera conexión SSH o RDP para verla aquí"));
    return;
  }
  for (const c of conns) {
    const p = (c.protocol || "ssh").toUpperCase();
    const live = app.remote.connected.has(c.id);
    quickConnsBlock.appendChild(h("button.bento-row", {
      onclick: () => import("./connections").then((m) => m.openConn(c)),
      title: `${c.user ? c.user + "@" : ""}${c.host}`,
    },
      h(`span.dot${live ? ".on" : ""}`),
      h(`span.bento-proto.${p.toLowerCase()}`, null, p),
      h("span.bento-row-name", null, c.name),
      h("span.bento-row-sub.mono", null, c.host || c.url || "")));
  }
}

function welcome(): HTMLElement {
  const card = (icon: string, title: string, desc: string, key: string, fn: () => void, accent = false) =>
    h(`button.bento-tile${accent ? ".accent" : ""}`, { type: "button", onclick: fn },
      h("div.bento-tile-top", null, h("span.bento-ic", null, svg(icon)), h("kbd.bento-kbd", null, key)),
      h("div.bento-tile-title", null, title),
      h("div.bento-tile-desc", null, desc));
  return h("main.welcome.bento-welcome", null,
    h("div.bento-wrap", null,
      h("div.bento-hero", null,
        h("div.bento-brand", null,
          svg(I.logo(46)),
          h("div", null,
            h("div.bento-h1-row", null, h("h1", null, "Drakode"), h("span.bento-ver", null, "2.0 Preview")),
            h("p", null, "SSH, SFTP, RDP y visor de logs en un solo entorno."),
          ),
        ),
        h("button.bento-spotlight", { type: "button", onclick: () => import("./palette").then((m) => m.openPalette()) },
          svg(I.search),
          h("span", null, "Buscar conexión, escribir usuario@ip o lanzar comando…"),
          h("kbd.bento-kbd", null, "Ctrl K")),
      ),
      h("div.bento-grid", null,
        card(I.sync, "Archivos SFTP", "Doble panel con arrastrar y soltar", "Ctrl E", () => openFiles(), true),
        card(I.spark, "Asistente y diagnóstico", "Analizador MX-ONE/Linux + Ollama gratis", "Ctrl Mayús A", () => import("./agenttab").then((m) => m.openAgentTab())),
        card(I.flask, "Banco de pruebas", "Batería completa con tu Linux SSH", "Ctrl Mayús U", () => import("./teststab").then((m) => m.openTestSuite())),
        card(I.servers, "Nueva conexión", "Añade un servidor SSH, RDP o Web", "Ctrl B", () => app.remote.editConnection()),
        card(I.powershell, "PowerShell local", "Terminal local en pestaña", "Ctrl Alt T", async () => (await import("./terminal")).openLocalTerminal(app.sidebar.localRoot() || "")),
        card(I.folder, "Abrir carpeta", "IDE con Git gutter y LSP integrado", "Ctrl Mayús O", () => app.sidebar.pickFolder()),
      ),
      h("div.bento-cols", null,
        h("section.bento-card", null,
          h("div.bento-card-head", null, h("span", null, "Conexiones rápidas"), h("span.grow"),
            h("button.btn.small", { type: "button", onclick: () => app.sidebar.setView("conns") }, "Ver árbol")),
          quickConnsBlock),
        h("section.bento-card", null,
          h("div.bento-card-head", null, h("span", null, "Cerrados recientemente"), h("span.grow"),
            h("button.btn.small", { type: "button", onclick: () => commands.quickOpen() }, "Ctrl P")),
          closedBlock),
      ),
    ),
  );
}

const t0 = performance.now();

// 1.6: los fallos de la interfaz también van al informe de errores.
window.addEventListener("error", (e) => import("./ui").then((m) => m.noteError(`JS: ${e.message} (${e.filename?.split("/").pop()}:${e.lineno})`)));
window.addEventListener("unhandledrejection", (e) => import("./ui").then((m) => m.noteError(`Promesa: ${errMsg(e.reason)}`)));

let jsStart = 0;

async function main() {
  api.startupMs().then((ms) => (jsStart = Math.max(0, ms - Math.round(performance.now() - t0)))).catch(() => {});
  await loadSettings();
  initTooltips();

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
  const globalStatus = h("footer.gstatus");
  let lastGitDir = "";
  let gitCache: { isRepo: boolean; branch: string; dirty: number } | null = null;
  const refreshGit = (dir: string) => {
    if (dir === lastGitDir) return;
    lastGitDir = dir;
    if (!dir) {
      gitCache = null;
      return;
    }
    api.gitInfo(dir).then((info) => {
      if (lastGitDir === dir) {
        gitCache = info.isRepo ? info : null;
        renderGlobalStatus();
      }
    }).catch(() => {
      if (lastGitDir === dir) gitCache = null;
    });
  };
  const renderGlobalStatus = () => {
    clear(globalStatus);
    const liveN = remote.connected.size;
    const t = ws.active;
    const info = t?.where() || (liveN ? `${liveN} ${liveN === 1 ? "conexión activa" : "conexiones activas"}` : "Listo");
    const isDarkMode = document.documentElement.classList.contains("dark");
    const localRoot = sidebar.localRoot() || "";
    refreshGit(localRoot);
    const gitPill = gitCache?.isRepo
      ? h("span.gs-git", { title: `Repositorio Git · rama ${gitCache.branch}${gitCache.dirty ? ` (${gitCache.dirty} cambios)` : ""}` },
        svg(I.merge), h("span", null, gitCache.branch), gitCache.dirty ? h("span.gs-dirty", null, `${gitCache.dirty}`) : null)
      : null;
    globalStatus.append(
      ...[
        h("span.gs-item", null, h(`span.dot${liveN ? ".on" : ""}`), h("span", null, info)),
        gitPill,
        h("span.grow"),
        h("button.gs-btn", { type: "button", onclick: () => openFiles() }, svg(I.sync), "SFTP"),
        h("button.gs-btn", { type: "button", onclick: () => import("./agenttab").then((m) => m.openAgentTab()) }, svg(I.spark), "Asistente"),
        h("button.gs-btn", { type: "button", onclick: () => import("./teststab").then((m) => m.openTestSuite()) }, svg(I.flask), "Pruebas"),
        h("button.gs-btn", { type: "button", onclick: () => import("./settings").then((m) => m.update({ theme: isDarkMode ? "light" : "dark" })) }, svg(I.theme), isDarkMode ? "Oscuro" : "Claro"),
        h("span.gs-ver", null, "Drakode 2.0 Preview"),
      ].filter((x): x is HTMLElement => !!x),
    );
  };
  const dropOverlay = h("div.drop-overlay", null, "Suelta para abrir");
  root.append(tb.el, bodySlot, statusSlot, globalStatus, dropOverlay);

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
    statusSlot.style.display = ws.active instanceof TextTab && !filesActive() ? "" : "none";
    renderGlobalStatus();
    if (ws.isEmpty()) {
      renderClosed();
      renderQuickConns();
    }
  };
  onRefreshChrome(() => {
    syncChrome();
    sidebar.render();
  });
  ws.onChange = syncChrome;

  // 1.6: las pestañas suben a la barra de título.
  ws.setTabHost(tb.tabs);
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
  sidebar.setVisible(settings.sidebar);
  // 1.6: abre el último panel (por defecto, Conexiones) sin cambiar si estaba escondido.
  sidebar.setView(settings.sideView || "conns", false).catch(() => {});
  ws.showWelcome();
  refreshChrome();
  installShortcuts();
  const isMain = getCurrentWindow().label === "main";
  const remoteReady = remote.init().catch(() => {});
  remote.onConnChange = () => {
    sidebar.connsChanged();
    if (ws.isEmpty()) renderQuickConns();
    renderGlobalStatus();
  };
  // 1.7: una ventana sacada aparte solo abre la pestaña que se le pasó.
  if (!isMain) {
    document.body.classList.add("detached");
    remoteReady.then(() => import("./detach").then((m) => m.receiveHandoff())).catch(() => {});
  } else {
    remoteReady.then(() => ws.restoreSession()).then(async () => {
      await ws.offerRecovery().catch(() => {});
      if (ws.isEmpty()) renderClosed();
      // 1.7: novedades tras actualizar, asistente de la primera vez y carpeta compartida.
      import("./whatsnew").then((m) => m.afterStart()).catch(() => {});
    }).catch(() => {});
  }
  // Otra ventana de Drakode (p. ej. «Abrir con Drakode») nos pasa sus rutas.
  if (isMain) listen<string[]>("open-paths", async (e) => {
    for (const p of e.payload) await openPath(p);
  }).catch(() => {});

  // Arrastrar y soltar: encima de una carpeta del servidor se sube por SFTP; en el resto, se abre.
  const uploadTarget = (pos: { x: number; y: number }) => {
    const dpr = window.devicePixelRatio || 1;
    const el = document.elementFromPoint(pos.x / dpr, pos.y / dpr);
    return remote.dropTarget(el) || sidebar.dropTarget(el);
  };
  // 1.8: soltar encima de una terminal SSH sube a la carpeta en la que está.
  const termTarget = (pos: { x: number; y: number }) => {
    const dpr = window.devicePixelRatio || 1;
    const el = document.elementFromPoint(pos.x / dpr, pos.y / dpr);
    if (!el?.closest(".xterm")) return null;
    const t = ws.allTabs().find((x) => (x as { type?: string }).type === "terminal" && (x as { el?: HTMLElement }).el?.contains(el)) as import("./terminal").TerminalTab | undefined;
    const dir = t?.dropDir();
    return t && dir ? { t, dir } : null;
  };
  let dropHi: Element | null = null;
  const highlight = (pos: { x: number; y: number } | null) => {
    dropHi?.classList.remove("drop-up");
    dropHi = null;
    if (!pos) return;
    const dpr = window.devicePixelRatio || 1;
    const el = document.elementFromPoint(pos.x / dpr, pos.y / dpr);
    const row = el?.closest("[data-dir]") || el?.closest(".tree, .pane");
    if (row) {
      row.classList.add("drop-up");
      dropHi = row;
    }
  };
  getCurrentWebview().onDragDropEvent(async (e) => {
    const p = e.payload;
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
  win.onCloseRequested(async (ev) => {
    ev.preventDefault();
    // 1.7: se guarda ANTES de preguntar (al cerrar, las pestañas aún están abiertas).
    await ws.saveSessionNow();
    const ok = (await remote.confirmQuit()) && (await ws.confirmQuit());
    if (ok) await ws.clearDrafts();
    if (ok) await win.destroy();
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
      if (pos !== null && !v.state.selection.ranges.some((r) => pos >= r.from && pos <= r.to)) v.dispatch({ selection: { anchor: pos } });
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
    win.show().catch(() => {});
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
