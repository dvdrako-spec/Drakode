// Terminales como pestañas (1.2):
// - SSH: usa la misma sesión que los archivos (Ctrl+Tab cambia y sigue viva).
// - Local: PowerShell de este equipo.
// - En directo: «tail -F» de un log del servidor, sin descargarlo.
import { writeClip, readClip } from "./clip";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { SerializeAddon } from "@xterm/addon-serialize";
import "@xterm/xterm/css/xterm.css";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api, Conn, LogSpec, TunnelState } from "./api";
import { app } from "./app";
import { I } from "./icons";
import { isDark, onSettingsChange, settings, update } from "./settings";
import { ask, confirm, contextMenu, iconButton, MenuItem, prompt, toast } from "./ui";
import { basename, clear, errMsg, h, joinLocal, svg } from "./util";
import { CustomTab, QuickAction, StatusItem } from "./workspace";
import type { SessionRef } from "./tabs";
import { dangerous, stripPrompt } from "./danger";
import { MORE_RE, OutputHighlighter, palette, splitPrompt } from "./termcolor";
import { markFailed, markOk } from "./connstate";
import { endTask, setTask } from "./tasks";
import { displayName } from "./names";
import { dockChipsFor, ServerCockpit } from "./cockpit";

interface TermEvent { id: number; kind: "data" | "closed"; data: string; code: number | null; dropped: boolean }

export type TermMode = "ssh" | "local" | "tail";

const live = new Map<number, TerminalTab>();
listen<TermEvent>("term", (e) => live.get(e.payload.id)?.onEvent(e.payload));

/** 2.0: Modo Broadcast — escribe a la vez en todas las terminales SSH abiertas. */
let broadcastOn = false;
export function isBroadcast() {
  return broadcastOn;
}
export function setBroadcast(on: boolean) {
  broadcastOn = on;
  for (const t of live.values()) t.syncBroadcastUi();
  if (on) {
    const n = [...live.values()].filter((t) => t.mode === "ssh" && t.state === "open").length;
    toast(`Broadcast activo en ${n} ${n === 1 ? "terminal SSH" : "terminales SSH"} (todo lo que escribas va a todas)`, "info", 4500);
  } else {
    toast("Broadcast desactivado", "info", 1800);
  }
}

function theme() {
  // 2.0: armonizado con la isla Zed/Apple (#11141c) y paleta ANSI de alto contraste.
  return isDark()
    ? { background: "#11141c", foreground: "#e3e6ed", cursor: "#60a5fa", cursorAccent: "#11141c", selectionBackground: "rgba(59, 130, 246, 0.38)", selectionForeground: "#ffffff", selectionInactiveBackground: "rgba(59, 130, 246, 0.2)",
      black: "#1e2330", red: "#f87171", green: "#34d399", yellow: "#fbbf24", blue: "#60a5fa", magenta: "#c084fc", cyan: "#22d3ee", white: "#d1d5db",
      brightBlack: "#64748b", brightRed: "#fca5a5", brightGreen: "#6ee7b7", brightYellow: "#fde68a", brightBlue: "#93c5fd", brightMagenta: "#d8b4fe", brightCyan: "#67e8f9", brightWhite: "#ffffff" }
    : { background: "#ffffff", foreground: "#1d1d1f", cursor: "#0066dc", selectionBackground: "rgba(0, 102, 220, 0.22)", selectionForeground: "#000000", selectionInactiveBackground: "rgba(0, 102, 220, 0.12)", black: "#1d1d1f", brightBlack: "#6e6e73",
      red: "#d93025", brightRed: "#c42b1c", blue: "#0066dc", brightBlue: "#2563eb", cyan: "#0891b2", brightCyan: "#0e7490", magenta: "#9333ea", brightMagenta: "#7e22ce",
      white: "#c7c7cc", brightWhite: "#8e8e93", yellow: "#946200", brightYellow: "#7a5200", green: "#1a7f4b", brightGreen: "#13663b" };
}

function stamp(): string {
  const d = new Date();
  const p = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

/** Carpeta de los registros de sesión. */
export async function sessionLogDir(): Promise<string> {
  if (settings.sessionLogDir.trim()) return settings.sessionLogDir.trim();
  return joinLocal(joinLocal(await api.documentsDir(), "Drakode"), "registros");
}

export const LOCAL_CONN: Conn = { id: "", name: "PowerShell", host: "este equipo", port: 0, user: "", auth: "password", keyPath: "", remoteDir: "", kind: "generic", group: "", commands: [], protocol: "ssh", tunnels: [], jump: "", via: "", url: "", notes: "", production: false };

export class TerminalTab extends CustomTab {
  type = "terminal" as const;
  el: HTMLElement;
  private host: HTMLElement;
  private banner: HTMLElement;
  private findBar: HTMLElement;
  private findInput: HTMLInputElement;
  term: Terminal;
  private fit = new FitAddon();
  private search = new SearchAddon();
  private serializer = new SerializeAddon();
  termId = 0;
  state: "connecting" | "open" | "closed" = "connecting";
  private ro: ResizeObserver;
  private n: number;
  private logFile = "";
  /** Mientras se pega algo que ya se confirmó, no se vuelve a preguntar. */
  private guardOff = false;
  private static count = 0;
  private hl = new OutputHighlighter(palette(isDark()));
  private decoder = new TextDecoder("utf-8");
  private flushTimer: number | undefined;
  /** Último trozo de salida (para detectar «--More--» partido en dos). */
  private tail = "";
  /** 1.7: estado de los túneles de la conexión (indicador en la pestaña). */
  private tunnels: TunnelState[] = [];
  private tunTimer = 0;
  /** 1.7: grabación para reproducir (asciicast). */
  rec: import("./recorder").Recording | null = null;
  /** 2.0: Cockpit en vivo (telemetría, playbooks MX-ONE/Linux y mini-SFTP). */
  private cockpit: ServerCockpit | null = null;
  private dockCwd: HTMLElement | null = null;
  private dockRecBtn: HTMLButtonElement | null = null;
  private dockBroadcastBtn: HTMLButtonElement | null = null;

  constructor(public conn: Conn, public mode: TermMode = "ssh", public tailPath = "", private cwd = "") {
    super();
    this.n = ++TerminalTab.count;
    this.term = new Terminal({
      fontFamily: '"JetBrains Mono Variable", "JetBrains Mono", Consolas, monospace',
      fontSize: settings.fontSize || 13,
      lineHeight: 1.32,
      cursorBlink: mode !== "tail",
      cursorStyle: "bar",
      scrollback: 20000,
      allowProposedApi: true,
      theme: theme(),
      wordSeparator: " ()[]{}',\"`;|<>",
      rightClickSelectsWord: false,
    });
    this.term.loadAddon(this.fit);
    this.term.loadAddon(this.search);
    this.term.loadAddon(this.serializer);
    this.host = h("div.term-host");
    this.banner = h("div.term-banner");
    this.findInput = h("input.input.small", { placeholder: "Buscar en la terminal", "aria-label": "Buscar en la terminal", spellcheck: false }) as HTMLInputElement;
    this.findBar = this.makeFindBar();

    if (mode === "ssh") {
      this.cockpit = new ServerCockpit(conn, {
        runCmd: (cmd, execute) => {
          if (this.state !== "open") return;
          if (execute) {
            if (this.guarded()) this.guardedSend(cmd + "\r");
            else this.send(cmd + "\r");
          } else {
            this.send(cmd);
          }
          this.term.focus();
        },
        getSavedCmds: () => this.cmdList(),
        addSavedCmd: async () => {
          const sel = this.term.getSelection().trim();
          const c = await prompt("Guardar comando", "Comando", sel.includes("\n") ? "" : sel, { okLabel: "Guardar" });
          if (c) {
            await this.saveCmds([...this.cmdList(), c]);
            this.cockpit?.setTab("cmds");
          }
        },
        openSftp: () => import("./filestab").then((m) => m.openFiles(this.conn.id)),
        splitSftp: () => this.splitView(),
        toggleRec: () => (this.rec ? this.stopRecording() : this.startRecording()),
        isRec: () => !!this.rec,
        onLayoutChange: () => {
          requestAnimationFrame(() => this.onResize());
          setTimeout(() => this.onResize(), 200);
        },
      });
      this.dockCwd = h("button.td-cwd", {
        type: "button",
        title: "Abrir carpeta actual en el explorador del Cockpit",
        onclick: () => {
          const d = this.cwdNow();
          this.cockpit?.setOpen(true);
          this.cockpit?.setTab("files");
          if (d) this.cockpit?.syncDir(d);
        },
      }, svg(I.folder), h("span", null, "~"));
      this.dockRecBtn = h("button.td-btn", {
        type: "button",
        title: "Grabar sesión para reproducirla",
        onclick: () => (this.rec ? this.stopRecording() : this.startRecording()),
      }, h("span.td-rec-dot"), "Grabar") as HTMLButtonElement;
      this.dockBroadcastBtn = h("button.td-btn.td-bcast", {
        type: "button",
        title: "Modo Broadcast: enviar lo que escribes a todas las terminales SSH abiertas a la vez",
        onclick: () => setBroadcast(!broadcastOn),
      }, "Broadcast") as HTMLButtonElement;
      const analyzeBtn = h("button.td-btn", {
        type: "button",
        title: "Analizar la selección o las últimas líneas en el Asistente (sin suscripción requerida)",
        onclick: () => {
          const text = this.term.getSelection().trim() || this.screenText(45).trim();
          import("./agenttab").then((m) => m.openAgentWithContext(`${this.conn.name} (${this.conn.host})`, text));
        },
      }, svg(I.bolt), "Analizar");
      const zoom = (delta: number) => {
        const next = Math.max(10, Math.min(24, (this.term.options.fontSize || 13) + delta));
        this.term.options.fontSize = next;
        this.onResize();
        this.term.focus();
      };
      const dock = h("div.term-dock", null,
        this.dockCwd,
        h("div.td-chips", null,
          ...dockChipsFor(conn).map((c) => h("button.td-chip", {
            type: "button",
            title: `Ejecutar «${c.cmd}» (Mayús+clic: escribir sin Intro)`,
            onclick: (e: MouseEvent) => {
              if (this.state !== "open") return;
              if (!e.shiftKey) {
                if (this.guarded()) this.guardedSend(c.cmd + "\r");
                else this.send(c.cmd + "\r");
              } else this.send(c.cmd);
              this.term.focus();
            },
          }, c.label)),
        ),
        h("span.grow"),
        this.dockBroadcastBtn,
        analyzeBtn,
        this.dockRecBtn,
        h("button.td-btn", { type: "button", title: "Reducir fuente", onclick: () => zoom(-1) }, "A-"),
        h("button.td-btn", { type: "button", title: "Aumentar fuente", onclick: () => zoom(1) }, "A+"),
      );
      const termMain = h("div.term-main", null, this.host, dock);
      const stage = h("div.term-stage", null, termMain, this.cockpit.drawerEl);
      this.el = h(`div.term-tab${this.guarded() ? ".is-prod" : ""}`, null, this.cockpit.hudEl, this.banner, this.findBar, stage);
      this.syncBroadcastUi();
    } else {
      this.el = h("div.term-tab", null, this.banner, this.findBar, this.host);
    }
    this.term.open(this.host);
    this.term.onData((d) => this.onInput(d));
    this.term.onBinary((d) => this.send(d));
    this.term.onResize(({ cols, rows }) => {
      if (this.state === "open") api.termResize(this.termId, cols, rows).catch(() => {});
      this.rec?.resize(cols, rows);
      app.ws.renderStatus();
    });
    this.term.attachCustomKeyEventHandler((e) => this.keys(e));
    this.installLinks();
    // Estilo PuTTY: seleccionar copia; clic derecho pega. Ctrl+clic derecho (o ⋯) abre el menú.
    this.host.addEventListener("mouseup", (e) => {
      if (e.button === 0 && settings.puttyMouse && this.term.hasSelection()) {
        writeClip(this.term.getSelection()).catch(() => {});
      }
    });
    this.host.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (settings.puttyMouse && !e.ctrlKey && !e.shiftKey) {
        this.paste();
        return;
      }
      this.menu(e.clientX, e.clientY);
    });
    this.ro = new ResizeObserver(() => this.onResize());
    this.ro.observe(this.host);
    onSettingsChange(() => {
      this.term.options.theme = theme();
      this.hl.palette = palette(isDark());
    });
  }

  title() {
    if (this.mode === "local") return `PowerShell${this.n > 1 ? ` (${this.n})` : ""}`;
    if (this.mode === "tail") return `En directo · ${basename(this.tailPath)}`;
    const same = app.ws.allTabs().filter((t) => t instanceof TerminalTab && t.mode === "ssh" && t.conn.id === this.conn.id);
    const i = same.indexOf(this);
    return `${this.conn.name}${i > 0 ? ` (${i + 1})` : ""}`;
  }
  icon() {
    return this.mode === "local" ? I.powershell : I.terminal;
  }
  live() {
    return this.state === "open";
  }
  quick(): QuickAction[] {
    const out: QuickAction[] = [];
    if (this.mode === "ssh") out.push({ icon: I.bolt, label: "Comandos guardados", run: (b) => this.cmdsPopover(b) });
    out.push({ icon: I.search, label: "Buscar en la terminal", key: "Ctrl+F", run: () => this.openFind() });
    out.push({ icon: I.camera, label: "Captura (solo la sesión): copia y guarda en Documentos\\Drakode\\capturas", run: () => import("./capture").then((m) => m.captureSession(this.conn, { kind: "element", el: this.host })) });
    out.push({ icon: I.split, label: "Dividir la sesión", key: "Ctrl+\\", pressed: app.ws.groups.length > 1, run: () => this.splitView() });
    out.push({ icon: I.focus, label: "Pantalla completa", key: "F11", pressed: isFull(), run: () => setFull(!isFull()) });
    return out;
  }
  sessionMenu(): MenuItem[] {
    const items: MenuItem[] = [
      { label: app.ws.groups.length > 1 ? "Quitar la división" : "Dividir sesión", key: "Ctrl+\\", action: () => this.splitView() },
      { label: isFull() ? "Salir de pantalla completa" : "Pantalla completa", key: "F11", action: () => setFull(!isFull()) },
      { label: "Buscar en terminal", key: "Ctrl+F", action: () => this.openFind() },
    ];
    if (this.mode === "ssh") {
      items.push({ separator: true, label: "" });
      items.push({ label: "Comandos guardados…", action: () => this.cmdsPopover(null) });
      items.push({ label: "Escribir la contraseña (Bitwarden)", key: "Ctrl+Mayús+P", action: () => this.typeSecret() });
      items.push({ label: "Abrir SFTP de esta conexión", key: "Ctrl+E", action: () => import("./filestab").then((m) => m.openFiles(this.conn.id)) });
    }
    if (this.mode !== "tail") items.push({ label: "Duplicar la sesión", key: "Ctrl+Mayús+D", action: () => this.duplicate() });
    items.push({ label: "Guardar la salida en un archivo…", action: () => this.saveOutput() });
    if (this.logFile) items.push({ label: "Abrir el registro de esta sesión", action: () => app.ws.openLocal(this.logFile, { asText: true }) });
    if (this.mode !== "tail") items.push(this.rec
      ? { label: "Parar la grabación y guardarla…", action: () => this.stopRecording() }
      : { label: "Grabar la sesión (para reproducirla)", action: () => this.startRecording() });
    const st = this.state === "open" ? (this.mode === "tail" ? "En directo" : "Conectada") : this.state === "connecting" ? "Conectando…" : "Desconectada";
    items.push({ label: `Detalles: ${this.term.cols} × ${this.term.rows} · ${st}${this.guarded() ? " · PRODUCCIÓN" : ""}`, disabled: true, action: () => {} });
    return items;
  }

  /** Dividida: sola en su grupo pone los archivos de la misma conexión al lado. */
  private async splitView() {
    setFull(false);
    if (app.ws.groups.length > 1) {
      app.ws.toggleSplit();
      return;
    }
    if (this.mode === "ssh" && this.group && this.group.tabs.length === 1) {
      const m = await import("./filestab");
      await m.openFiles(this.conn.id);
    }
    app.ws.splitWith(this);
    app.ws.activate(this);
  }
  subtitle() {
    return this.mode === "tail" ? this.conn.name : "";
  }
  color() {
    if (this.guarded()) return this.state === "open" ? "#c4302b" : "#9a9aa0";
    return this.state === "open" ? (this.mode === "local" ? "#2f6fc2" : "#1a7f4b") : "#9a9aa0";
  }
  badge() {
    if (this.rec) return { text: "● GRAB", tip: "Grabando la sesión para reproducirla (menú ⋯ › Parar la grabación)" };
    const rec = this.state === "open" && !!this.logFile;
    if (this.guarded()) return { text: rec ? "PROD · REC" : "PROD", tip: `Equipo en producción: se pide confirmación antes de comandos peligrosos${rec ? `. Grabando la sesión en ${this.logFile}` : ""}` };
    return rec ? { text: "REC", tip: `Grabando la sesión en ${this.logFile}` } : null;
  }
  /** Conexión marcada «en producción»: se confirman los comandos peligrosos. */
  guarded() {
    return this.mode === "ssh" && !!this.conn.production;
  }
  key() {
    return `term:${this.id}`;
  }

  where(): string {
    if (this.mode === "local") return "PowerShell · este equipo";
    const at = `${this.conn.user ? this.conn.user + "@" : ""}${this.conn.host}:${this.conn.port}`;
    return this.mode === "tail" ? `tail -F ${this.tailPath} · ${at}` : at;
  }

  // ----- 1.7: sesión, cliente, túneles y reconexión -----

  sessionRef(): SessionRef | null {
    if (this.mode === "local") return { type: "pwsh", title: this.title() };
    if (this.mode === "ssh" && !this.conn.temporary) return { type: "term", connId: this.conn.id, title: this.title() };
    return null;
  }
  tabConn(): Conn | null {
    return this.mode === "local" ? null : this.conn;
  }
  tunnelInfo() {
    if (this.mode !== "ssh") return null;
    const jump = this.conn.jump ? app.remote.conns.find((c) => c.id === this.conn.jump) : null;
    if (!this.conn.tunnels?.length && !jump) return null;
    const parts: string[] = [];
    let ok = this.state === "open";
    if (jump) {
      parts.push(`Por ${jump.name} · ${ok ? "conectado" : "sin conexión"}`);
    }
    for (const t of this.conn.tunnels || []) {
      const st = this.tunnels.find((x) => x.label === t.label) || this.tunnels.find((x) => x.port === t.bindPort);
      const up = this.state === "open" && (st ? st.ok : true);
      if (!up) ok = false;
      const name = t.label || (t.kind === "socks" ? `SOCKS ${t.bindPort}` : `${t.bindPort} → ${t.host}:${t.port}`);
      parts.push(`Túnel ${name} · ${up ? "conectado" : st?.error ? `caído (${st.error})` : "caído"}`);
    }
    return { ok, tip: parts.join("\n") };
  }
  reconnect() {
    if (this.mode === "tail" || this.state === "open" || this.state === "connecting") return;
    this.restart();
  }
  private async pollTunnels() {
    clearInterval(this.tunTimer);
    if (this.mode !== "ssh" || !this.conn.tunnels?.length) return;
    const read = async () => {
      if (this.state !== "open" || document.hidden) return;
      const st = await api.tunnelStates(this.conn.id).catch(() => [] as TunnelState[]);
      const changed = JSON.stringify(st) !== JSON.stringify(this.tunnels);
      this.tunnels = st;
      if (changed) this.group?.renderTabs();
    };
    await read();
    this.tunTimer = window.setInterval(read, 20000);
  }

  /**
   * 1.7: suelta la sesión para que otra ventana se la quede (sacar a otra
   * ventana): devuelve lo que hace falta para seguir allí con la misma pantalla.
   */
  release(): { termId: number; logFile: string; screen: string } | null {
    if (this.state !== "open" || !this.termId || this.mode === "tail") return null;
    const out = { termId: this.termId, logFile: this.logFile, screen: this.serializer.serialize({ scrollback: 5000 }) };
    live.delete(this.termId);
    this.termId = 0;
    this.state = "closed";
    return out;
  }

  /** 1.7: se queda con una sesión que soltó otra ventana. */
  adopt(h0: { termId: number; logFile: string; screen: string }) {
    this.term.write(h0.screen);
    this.termId = h0.termId;
    this.logFile = h0.logFile;
    live.set(this.termId, this);
    this.state = "open";
    this.setBanner("", "");
    this.pollTunnels();
    this.cockpit?.start();
    requestAnimationFrame(() => {
      this.onResize();
      api.termResize(this.termId, this.term.cols, this.term.rows).catch(() => {});
    });
    this.group?.renderTabs();
  }

  /** 1.7: escribe la contraseña de la conexión (Bitwarden o la escrita al conectar) sin enseñarla. */
  async typeSecret(): Promise<void> {
    if (this.mode !== "ssh" || this.state !== "open") return;
    const line = this.screenText(2).split("\n").filter((l) => l.trim()).pop() || "";
    if (!/(pass(word|phrase)?|contrase|clave|senha|kennwort)[^\n]*[:>]?\s*$/i.test(line)) {
      const ok = await ask("¿Escribir la contraseña?", `No veo que el equipo esté pidiendo una contraseña ahora mismo:\n\n  ${line.trim().slice(-120) || "(línea vacía)"}\n\nSi la escribo y no la pide, se vería en pantalla.`, [
        { label: "Cancelar", value: false, primary: true },
        { label: "Escribirla igualmente", value: true },
      ], false);
      if (!ok) { this.term.focus(); return; }
    }
    try {
      await api.termTypeSecret(this.termId, this.conn.id, true);
    } catch (e) {
      const { errCode } = await import("./util");
      if (errCode(e) === "locked") {
        const bw = await import("./bwkey");
        if (await bw.unlock()) return this.typeSecret();
      } else toast(errMsg(e), "error", 7000);
    }
    this.term.focus();
  }

  private makeFindBar(): HTMLElement {
    const opts = { caseSensitive: false, regex: false };
    const count = h("span.find-count");
    const decorations = { matchBackground: "#ffd60a66", activeMatchBackground: "#ff9f0a", matchOverviewRuler: "#ffd60a", activeMatchColorOverviewRuler: "#ff9f0a" };
    const go = (back = false) => {
      const q = this.findInput.value;
      if (!q) {
        this.search.clearDecorations();
        count.textContent = "";
        return;
      }
      const o = { ...opts, decorations, incremental: !back };
      const found = back ? this.search.findPrevious(q, o) : this.search.findNext(q, o);
      if (!found) count.textContent = "Sin resultados";
    };
    this.search.onDidChangeResults((r) => {
      if (!this.findInput.value) return;
      count.textContent = r.resultCount ? `${r.resultIndex + 1} de ${r.resultCount}` : "Sin resultados";
    });
    this.findInput.addEventListener("input", () => go());
    this.findInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); go(e.shiftKey); }
      if (e.key === "Escape") { e.preventDefault(); this.closeFind(); }
    });
    const chip = (label: string, k: keyof typeof opts, tip: string) => {
      const b = h("button.chip", { "aria-pressed": "false", "data-tip": tip, onclick: () => { opts[k] = !opts[k]; b.setAttribute("aria-pressed", String(opts[k])); go(); } }, label);
      return b;
    };
    return h("div.term-find", { style: { display: "none" } },
      svg(I.search), this.findInput, chip("Aa", "caseSensitive", "Distinguir mayúsculas"), chip(".*", "regex", "Expresión regular"), count, h("span.grow"),
      iconButton(I.up(12), "Anterior", "Mayús+Intro", () => go(true), "icon-btn"),
      iconButton(I.down(12), "Siguiente", "Intro", () => go(), "icon-btn"),
      iconButton(I.x, "Cerrar", "Esc", () => this.closeFind(), "icon-btn"));
  }

  openFind() {
    this.findBar.style.display = "";
    const sel = this.term.getSelection();
    if (sel && !sel.includes("\n")) this.findInput.value = sel;
    this.findInput.focus();
    this.findInput.select();
    this.onResize();
  }

  closeFind() {
    this.findBar.style.display = "none";
    this.search.clearDecorations();
    this.term.focus();
    this.onResize();
  }

  private setBanner(text: string, kind: "info" | "error" | "" = "info", action?: [string, () => void]) {
    clear(this.banner);
    this.banner.className = `term-banner ${kind}`;
    if (!text) return;
    this.banner.append(h("span.grow", null, text));
    if (action) this.banner.append(h("button.btn.small", { onclick: action[1] }, action[0]));
  }

  private async logSpec(): Promise<LogSpec | null> {
    if (!settings.sessionLog || this.mode === "tail") return null;
    return { dir: await sessionLogDir(), client: this.mode === "local" ? "Este equipo" : this.conn.group || "", host: this.mode === "local" ? "PowerShell" : this.conn.name };
  }

  async start() {
    this.state = "connecting";
    this.setBanner(this.mode === "local" ? "Abriendo PowerShell…" : `Conectando con ${this.conn.host}:${this.conn.port}…`);
    if (this.mode !== "local") {
      const ok = await app.remote.ensureConnected(this.conn.id);
      if (!ok) {
        this.state = "closed";
        markFailed(this.conn.id, "No se ha conectado");
        this.setBanner("No se ha conectado. Pulsa Intro aquí o «Reintentar».", "error", ["Reintentar", () => this.start()]);
        this.group?.renderTabs();
        return;
      }
    }
    try {
      this.fit.fit();
      const log = await this.logSpec();
      let r: { id: number; log: string };
      if (this.mode === "local") r = await api.termOpenLocal(this.term.cols, this.term.rows, this.cwd || app.sidebar.localRoot(), log);
      else if (this.mode === "tail") r = await api.termOpen(this.conn.id, this.term.cols, this.term.rows, `tail -n 500 -F '${this.tailPath.replace(/'/g, "'\\''")}'`, null);
      else r = await api.termOpen(this.conn.id, this.term.cols, this.term.rows, undefined, log);
      this.termId = r.id;
      this.logFile = r.log;
      live.set(this.termId, this);
      this.state = "open";
      endTask(`reconnect-${this.n}`);
      if (this.mode === "ssh") markOk(this.conn.id);
      this.pollTunnels();
      this.cockpit?.start();
      const msg = this.mode === "local" ? "PowerShell de este equipo" : this.mode === "tail" ? `Siguiendo ${this.tailPath} en directo (no se descarga). Ctrl+C lo para.` : `Conectado a ${this.conn.host}:${this.conn.port}`;
      if (this.guarded()) {
        // En producción el aviso se queda visible.
        this.setBanner(`${msg} · EQUIPO EN PRODUCCIÓN: se pide confirmación antes de reboot, rm, kill…${this.logFile ? " · se registra la sesión" : ""}`, "error");
      } else {
        this.setBanner(`${msg}${this.logFile ? " · se registra la sesión" : ""}`, "info");
        setTimeout(() => {
          if (this.state === "open") this.setBanner("", "");
        }, 4000);
      }
      this.term.focus();
    } catch (e) {
      this.state = "closed";
      if (this.mode === "ssh") markFailed(this.conn.id, errMsg(e));
      this.setBanner(errMsg(e), "error", ["Reintentar", () => this.start()]);
    }
    this.group?.renderTabs();
    app.ws.changed();
  }

  private cwdSyncTimer = 0;
  private updateDockCwd() {
    if (!this.dockCwd) return;
    clearTimeout(this.cwdSyncTimer);
    this.cwdSyncTimer = window.setTimeout(() => {
      const d = this.cwdNow();
      const sp = this.dockCwd?.querySelector("span");
      if (sp && d) sp.textContent = d;
    }, 220);
  }

  onEvent(ev: TermEvent) {
    if (ev.kind === "data") {
      const bin = atob(ev.data);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const text = this.decoder.decode(bytes, { stream: true });
      this.rec?.output(text);
      const alt = this.term.buffer.active.type === "alternate";
      if (settings.termHighlight && !alt) {
        this.term.write(this.hl.feed(text));
        clearTimeout(this.flushTimer);
        if (this.hl.pending) this.flushTimer = window.setTimeout(() => this.term.write(this.hl.flush()), 40);
      } else this.term.write(this.hl.flush() + text);
      if (!alt) {
        this.liveColor();
        this.updateDockCwd();
      }
      this.autoMore(text);
    } else {
      clearTimeout(this.flushTimer);
      clearTimeout(this.cwdSyncTimer);
      this.term.write(this.hl.flush());
      live.delete(ev.id);
      this.state = "closed";
      this.cockpit?.stop();
      if (ev.dropped && settings.autoReconnect && this.mode !== "local") {
        this.term.write("\r\n\x1b[33m[se cortó la conexión · reconectando…]\x1b[0m\r\n");
        this.autoReconnect(0);
      } else if (ev.dropped) {
        this.term.write("\r\n\x1b[33m[se cortó la conexión · pulsa Intro para reconectar]\x1b[0m\r\n");
        this.setBanner("Se cortó la conexión con el servidor.", "error", ["Reconectar (Intro)", () => this.restart()]);
      } else if (this.mode === "tail") {
        this.term.write("\r\n\x1b[90m[seguimiento terminado · Intro para volver a empezar]\x1b[0m\r\n");
        this.setBanner("El seguimiento terminó.", "info", ["Volver a empezar", () => this.restart()]);
      } else {
        this.term.write("\r\n\x1b[90m[sesión terminada · pulsa Intro para abrirla otra vez]\x1b[0m\r\n");
        this.setBanner("La sesión de terminal se cerró.", "info", ["Abrir otra vez", () => this.restart()]);
      }
      this.group?.renderTabs();
      app.ws.changed();
    }
  }

  private reconnectTimer: number | undefined;

  /**
   * 1.5: reconexión automática en la misma pestaña (se conserva todo lo que
   * había en pantalla). Reintenta con esperas crecientes; Intro o el botón
   * reintentan ya, y «Dejarlo» para.
   */
  private autoReconnect(attempt: number) {
    const waits = [2, 5, 10, 20, 30, 60, 60, 60];
    clearInterval(this.reconnectTimer);
    if (attempt >= waits.length) {
      endTask(`reconnect-${this.n}`);
      markFailed(this.conn.id, "No se pudo reconectar");
      this.setBanner("No se pudo reconectar. Pulsa Intro para intentarlo otra vez.", "error", ["Reconectar (Intro)", () => this.restart()]);
      return;
    }
    let left = waits[attempt];
    setTask({ id: `reconnect-${this.n}`, label: `Reconectando ${displayName(this.conn.name)}`, detail: `intento ${attempt + 1} de ${waits.length}`, progress: null, cancel: () => {
      clearInterval(this.reconnectTimer);
      endTask(`reconnect-${this.n}`);
    } });
    const show = () => this.setBanner(`Se cortó la conexión. Reconectando en ${left} s (intento ${attempt + 1} de ${waits.length})…`, "error", ["Reconectar ya", () => this.restart()]);
    show();
    this.reconnectTimer = window.setInterval(async () => {
      if (this.state !== "closed") return clearInterval(this.reconnectTimer);
      left--;
      if (left > 0) return show();
      clearInterval(this.reconnectTimer);
      this.term.write("\r\n");
      await this.start();
      if ((this.state as string) !== "open") this.autoReconnect(attempt + 1);
      else this.term.write("\x1b[32m[reconectado]\x1b[0m\r\n");
    }, 1000);
  }

  /** Vuelve a abrir en la misma pestaña (reconecta si la sesión SSH se cayó). */
  private restart() {
    clearInterval(this.reconnectTimer);
    if (this.state === "connecting") return;
    this.term.write("\r\n");
    this.start();
  }

  /** Pasa solo las páginas «--More--» (MX-ONE y, si se quiere, todos los equipos). */
  private autoMore(text: string) {
    if (this.mode !== "ssh" || settings.autoMore === "off") return;
    if (settings.autoMore === "mxone" && this.conn.kind !== "mxone") return;
    this.tail = (this.tail + text).slice(-200);
    const plain = this.tail.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    if (MORE_RE.test(plain)) {
      this.tail = "";
      this.send(" ");
    }
  }

  private typingAt = 0;
  private liveTimer = 0;

  /**
   * 1.8: el comando se colorea MIENTRAS se escribe (no solo al pulsar Intro).
   * Tras el eco del servidor se repinta lo escrito tras el prompt; solo si se
   * acaba de teclear (así no se toca la salida de los programas).
   */
  private liveColor() {
    if (!settings.termHighlight || this.mode === "tail" || Date.now() - this.typingAt > 1200) return;
    clearTimeout(this.liveTimer);
    this.liveTimer = window.setTimeout(() => this.term.write("", () => this.paintCommand()), 25);
  }

  /** Historial de comandos del cliente (Ctrl+Mayús+H). */
  openCmdHistory() {
    if (this.mode !== "ssh") return;
    import("./cmdhistory").then((m) => m.openHistory(this.conn, (cmd, run) => {
      if (this.currentLine().length) this.send("\x15"); // Ctrl+U: vacía la línea
      this.typingAt = Date.now();
      this.send(run ? `${cmd}\r` : cmd);
      this.term.focus();
    }));
  }

  /** Al pulsar Intro, el comando de la línea del prompt se pinta en amarillo. */
  private paintCommand() {
    if (!settings.termHighlight || this.mode === "tail") return;
    const b = this.term.buffer.active;
    if (b.type === "alternate") return;
    const y = b.baseY + b.cursorY;
    const line = b.getLine(y);
    if (!line || line.isWrapped || b.getLine(y + 1)?.isWrapped) return;
    const sp = splitPrompt(line.translateToString(true));
    if (!sp || !sp.command || /[^\x20-\x7e\u00a0-\u024f]/.test(sp.prompt + sp.command)) return;
    const p = palette(isDark());
    this.term.write(`\x1b7\x1b[${sp.prompt.length + 1}G\x1b[1;38;2;${p.command}m${sp.command}\x1b[0m\x1b8`);
  }

  private onInput(d: string) {
    if (this.state === "closed") {
      if (d.includes("\r")) this.restart();
      return;
    }
    if (d === "\r") this.paintCommand();
    // 1.8: historial por cliente (lo escrito en la línea, al pulsar Intro).
    if (this.mode === "ssh" && d.includes("\r")) {
      const line = (this.currentLine() + d.split("\r")[0]).replace(/[\x00-\x1f]/g, "");
      if (line.trim()) import("./cmdhistory").then((m) => m.record(this.conn, line)).catch(() => {});
    }
    this.typingAt = Date.now();
    if (this.guarded() && !this.guardOff && d.includes("\r")) {
      this.guardedSend(d);
      return;
    }
    this.send(d);
  }

  /** La línea que se está escribiendo (lo que hay tras la petición del sistema). */
  private currentLine(): string {
    const buf = this.term.buffer.active;
    let y = buf.cursorY + buf.baseY;
    let text = buf.getLine(y)?.translateToString(true) || "";
    while (y > 0 && buf.getLine(y)?.isWrapped) {
      y--;
      text = (buf.getLine(y)?.translateToString(true) || "") + text;
    }
    return stripPrompt(text);
  }

  /** En producción: antes de mandar un Intro, mira si el comando es peligroso. */
  private async guardedSend(d: string) {
    const parts = d.split("\r");
    // Lo que va antes del primer Intro se suma a lo ya escrito en la línea.
    const lines = [this.currentLine() + parts[0], ...parts.slice(1, -1)];
    const bad = lines.map((l) => [l.trim(), dangerous(l)] as const).filter(([, p]) => p);
    if (!bad.length) return this.send(d);
    const list = bad.map(([l]) => `  ${l}`).join("\n");
    const ok = await ask(`¿Ejecutar en ${this.conn.name}?`, `Este equipo está marcado como EN PRODUCCIÓN y el comando parece peligroso:\n\n${list}\n\nSi no, se queda escrito sin ejecutar para que lo cambies.`, [
      { label: "No ejecutar", value: false, primary: true },
      { label: "Ejecutar", value: true, danger: true },
    ], false);
    if (ok) this.send(d);
    else if (parts[0]) this.send(parts[0]);
    this.term.focus();
  }

  syncBroadcastUi() {
    const on = broadcastOn && this.mode === "ssh";
    this.el?.classList.toggle("is-broadcast", on);
    this.dockBroadcastBtn?.classList.toggle("on", on);
  }

  private send(d: string, fromBroadcast = false) {
    if (this.state !== "open") return;
    api.termWrite(this.termId, d).catch(() => {});
    if (broadcastOn && !fromBroadcast && this.mode === "ssh") {
      for (const other of live.values()) {
        if (other === this || other.mode !== "ssh" || other.state !== "open") continue;
        // En equipos PROD, nunca dejamos pasar un Intro destructivo por broadcast sin confirmación.
        if (other.guarded() && d.includes("\r") && dangerous(other.currentLine() + d.split("\r")[0])) {
          toast(`Broadcast bloqueado en ${other.conn.name} (PRODUCCIÓN)`, "error", 4000);
          continue;
        }
        other.send(d, true);
      }
    }
  }

  /** Prueba automática (1.5.2): escribe una orden como si se tecleara y pulsa Intro. */
  typeLine(cmd: string) {
    this.send(cmd + "\r");
  }

  /** Prueba automática: el texto de las últimas líneas de la pantalla. */
  screenText(lines = 300): string {
    const b = this.term.buffer.active;
    const out: string[] = [];
    for (let y = Math.max(0, b.length - lines); y < b.length; y++) out.push(b.getLine(y)?.translateToString(true) || "");
    return out.join("\n");
  }

  /** Ctrl+C copia si hay selección; Ctrl+V o Ctrl+Mayús+V pegan; Ctrl+F busca. */
  private keys(e: KeyboardEvent): boolean {
    if (e.type !== "keydown") return true;
    const k = e.key.toLowerCase();
    if (e.ctrlKey && k === "c" && (e.shiftKey || this.term.hasSelection())) {
      writeClip(this.term.getSelection()).catch(() => {});
      this.term.clearSelection();
      e.preventDefault();
      return false;
    }
    if (e.ctrlKey && k === "v") {
      e.preventDefault();
      this.paste();
      return false;
    }
    if (e.ctrlKey && !e.shiftKey && !e.altKey && k === "f") {
      e.preventDefault();
      this.openFind();
      return false;
    }
    // 1.7: Ctrl+Mayús+P escribe la contraseña de la conexión (su, sudo, MX-ONE).
    if (e.ctrlKey && e.shiftKey && !e.altKey && k === "h" && this.mode === "ssh") {
      e.preventDefault();
      this.openCmdHistory();
      return false;
    }
    if (e.ctrlKey && e.shiftKey && !e.altKey && k === "p" && this.mode === "ssh") {
      e.preventDefault();
      this.typeSecret();
      return false;
    }
    // Atajos de Drakode que la terminal no debe tragarse.
    if ((e.ctrlKey && e.key === "Tab") || (e.ctrlKey && !e.shiftKey && (e.key === "PageDown" || e.key === "PageUp")) || e.key === "F11" || (e.ctrlKey && e.shiftKey && (k === "w" || k === "t" || k === "d"))) return false;
    return true;
  }

  /** Pegar. Con varias líneas pregunta antes: se ejecutarían nada más pegarlas. */
  async paste() {
    const got = await readClip();
    if (got === null) {
      toast("No se pudo leer el portapapeles. Vuelve a intentarlo (Informe de errores guarda el motivo).", "error");
      return;
    }
    let t = got;
    if (!t) return;
    const lines = t.replace(/\r\n/g, "\n").replace(/\n+$/, "").split("\n");
    if (settings.confirmPaste && lines.length > 1 && this.mode !== "local") {
      const preview = lines.slice(0, 8).join("\n") + (lines.length > 8 ? `\n… (${lines.length - 8} más)` : "");
      const r = await ask(`¿Pegar ${lines.length} líneas en ${this.conn.name}?`, `Cada línea se ejecuta al pegarla:\n\n${preview}`, [
        { label: "Cancelar", value: "no" },
        { label: "Pegar en una línea", value: "one" },
        { label: "Pegar y ejecutar", value: "yes", primary: true },
      ], "no");
      if (r === "no") { this.term.focus(); return; }
      if (r === "one") t = lines.join(" ");
    }
    if (this.guarded()) {
      const bad = lines.filter((l) => dangerous(l));
      if (bad.length) {
        const ok = await ask(`¿Pegar en ${this.conn.name}?`, `Este equipo está marcado como EN PRODUCCIÓN y lo que vas a pegar tiene comandos peligrosos:\n\n${bad.slice(0, 8).map((l) => "  " + l).join("\n")}`, [
          { label: "Cancelar", value: false, primary: true },
          { label: "Pegar igualmente", value: true, danger: true },
        ], false);
        if (!ok) { this.term.focus(); return; }
      }
    }
    this.guardOff = true;
    try {
      this.term.paste(t);
    } finally {
      this.guardOff = false;
    }
    this.term.focus();
  }

  // ----- clic derecho sobre una ruta: abrir en Drakode, buscar fallos, descargar -----

  /** 1.9: carpeta del prompt (para que el SFTP la siga); null si no es una SSH abierta. */
  cwdNow(): string | null {
    return this.mode === "ssh" && this.state === "open" ? this.guessCwd() : null;
  }

  /**
   * 1.9: Ctrl+clic en una IP (abrir la conexión que la tiene, copiarla o crear
   * una) o en una ruta absoluta (abrirla en Archivos).
   */
  private installLinks() {
    const IP = /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/g;
    const PATH = /(?:^|[\s'"=:(])((?:~|\/)[\w.\-@+]*(?:\/[\w.\-@+]+)+\/?)/g;
    this.term.registerLinkProvider({
      provideLinks: (y, cb) => {
        const line = this.term.buffer.active.getLine(y - 1)?.translateToString(true) || "";
        const links: import("@xterm/xterm").ILink[] = [];
        const add = (start: number, text: string, activate: (e: MouseEvent) => void, tip: string) =>
          links.push({
            range: { start: { x: start + 1, y }, end: { x: start + text.length, y } },
            text,
            decorations: { pointerCursor: true, underline: true },
            activate: (e) => {
              if (e.ctrlKey || e.metaKey) activate(e);
            },
            hover: (e) => {
              this.host.title = e.ctrlKey ? "" : tip;
            },
            leave: () => (this.host.title = ""),
          });
        for (const m of line.matchAll(IP)) add(m.index!, m[0], (e) => this.ipMenu(m[0], e), "Ctrl+clic: abrir o copiar esta IP");
        if (this.mode === "ssh") {
          for (const m of line.matchAll(PATH)) {
            const start = m.index! + m[0].indexOf(m[1]);
            add(start, m[1], () => this.openPathInFiles(m[1]), "Ctrl+clic: abrir en Archivos");
          }
        }
        cb(links.length ? links : undefined);
      },
    });
  }

  private ipMenu(ip: string, e: MouseEvent) {
    const matches = app.remote.conns.filter((c) => c.host === ip || c.host.startsWith(ip + ":"));
    const items: MenuItem[] = [];
    if (matches.length) {
      items.push({ label: "Abrir", title: true });
      for (const c of matches.slice(0, 12)) items.push({ label: `${displayName(c.name)} · ${(c.protocol || "ssh").toUpperCase()}`, action: () => import("./connections").then((m) => m.openConn(c)) });
      items.push({ label: "", separator: true });
    }
    items.push({ label: `Copiar ${ip}`, action: () => writeClip(ip) });
    items.push({ label: "Nueva conexión SSH a esta IP…", action: () => app.remote.editConnection(undefined, { host: ip, port: 22, protocol: "ssh", name: ip }) });
    contextMenu(e.clientX, e.clientY, items);
  }

  private async openPathInFiles(p: string) {
    if (p.startsWith("~")) {
      const home = app.remote.homes.get(this.conn.id) || (await api.sftpConnect(this.conn.id).then((r) => r.home).catch(() => ""));
      if (!home) return;
      p = home.replace(/\/$/, "") + p.slice(1);
    }
    let dir = p.replace(/\/$/, "") || "/";
    try {
      const st = await api.sftpStat(this.conn.id, dir);
      if (!st.dir) dir = dir.slice(0, dir.lastIndexOf("/")) || "/";
    } catch {}
    const m = await import("./filestab");
    await m.openFiles(this.conn.id);
    await app.remote.goRemote(dir);
  }

  /** 1.8: carpeta a la que sube un archivo soltado encima (la del prompt). */
  dropDir(): string | null {
    return this.mode === "ssh" && this.state === "open" ? this.guessCwd() : null;
  }

  /** 1.8: soltar archivos del Explorador en la terminal: se suben por SFTP a la carpeta actual. */
  async dropUpload(paths: string[]) {
    let dir = this.guessCwd();
    try {
      const home = (await api.sftpConnect(this.conn.id)).home.replace(/\/$/, "");
      if (dir === "~" || dir.startsWith("~/")) dir = home + dir.slice(1);
    } catch (e) {
      return toast(errMsg(e), "error");
    }
    await app.remote.uploadPaths(this.conn.id, paths, dir || "/");
    this.term.focus();
  }

  private guessCwd(): string {
    const buf = this.term.buffer.active;
    for (let y = buf.cursorY + buf.viewportY; y >= Math.max(0, buf.length - 2000); y--) {
      const line = buf.getLine(y)?.translateToString(true) || "";
      const m = /[@:\s]([~/][^\s>$#]*)\s*[>$#]\s*\S/.exec(line);
      if (m) return m[1];
    }
    return "~";
  }

  private async resolvePath(sel: string): Promise<string | null> {
    let p = sel.trim().replace(/[:,;]+$/, "");
    if (!p) return null;
    if (!p.startsWith("/")) {
      const cwd = this.guessCwd();
      p = `${cwd.replace(/\/$/, "")}/${p}`;
    }
    if (p.startsWith("~")) {
      try {
        const home = (await api.sftpConnect(this.conn.id)).home;
        p = home.replace(/\/$/, "") + p.slice(1);
      } catch {}
    }
    return p;
  }

  private menu(x: number, y: number) {
    const sel = this.term.getSelection().trim();
    const items: MenuItem[] = [];
    if (sel) items.push({ label: "Copiar", key: "Ctrl+C", action: () => writeClip(sel) });
    items.push({ label: "Pegar", key: settings.puttyMouse ? "Clic derecho" : "Ctrl+V", action: () => this.paste() });
    items.push({ label: "Buscar…", key: "Ctrl+F", action: () => this.openFind() });
    if (this.mode === "ssh") items.push({ label: "Historial de comandos del cliente…", key: "Ctrl+Mayús+H", action: () => this.openCmdHistory() });
    if (this.mode === "ssh" && sel && !sel.includes("\n") && sel.length < 400) {
      items.push({ separator: true, label: "" });
      items.push({ title: true, label: basename(sel) });
      const go = async (fn: (p: string) => Promise<unknown>) => {
        const p = await this.resolvePath(sel);
        if (!p) return;
        const st = await api.sftpStat(this.conn.id, p).catch(() => null);
        let path = p;
        if (!st?.exists) {
          const typed = await prompt("Ruta en el servidor", "No la encuentro así; escribe la ruta completa", p, { okLabel: "Abrir" });
          if (!typed) return;
          path = typed;
        }
        try {
          await fn(path);
        } catch (e) {
          toast(errMsg(e), "error");
        }
      };
      items.push({ label: "Abrir en una pestaña de Drakode", action: () => go((p) => app.ws.openRemote(this.conn.id, this.conn.name, p)) });
      items.push({ label: "Ver en directo (tail -F)", action: () => go(async (p) => openTail(this.conn.id, p)) });
      items.push({ label: "Buscar fallos (perfil del log)", action: () => go(async (p) => {
        const m = await import("./logview");
        const t = await m.openLogRemote(this.conn.id, this.conn.name, p);
        if (t) setTimeout(() => t.toggleFaults(true), 300);
      }) });
      items.push({ label: "Descargar a…", action: () => go(async (p) => {
        const dir = await openDialog({ directory: true, title: "Descargar en la carpeta" });
        if (typeof dir !== "string") return;
        await api.transferEnqueue([{ connId: this.conn.id, direction: "down", local: dir, remote: p }]);
        toast(`Descargando ${basename(p)} en ${dir}`);
      }) });
      items.push({ label: "Copiar ruta completa", action: () => go(async (p) => writeClip(p)) });
    }
    items.push({ separator: true, label: "" });
    if (this.mode === "local") items.push(...this.tabMenuExtra());
    if (this.mode !== "tail") items.push({ label: "Duplicar la sesión", key: "Ctrl+Mayús+D", action: () => this.duplicate() });
    items.push({ label: "Guardar la salida en un archivo…", action: () => this.saveOutput() });
    if (this.logFile) items.push({ label: "Abrir el registro de esta sesión", action: () => app.ws.openLocal(this.logFile, { asText: true }) });
    items.push({ label: "Limpiar la pantalla", action: () => this.term.clear() });
    contextMenu(x, y, items);
  }

  /** 1.5.4: en PowerShell, abrir otra como administrador (ventana aparte, con aviso de Windows). */
  tabMenuExtra(): MenuItem[] {
    if (this.mode !== "local") return [];
    const dir = this.cwd || app.sidebar.localRoot() || "";
    return [{ label: "Abrir PowerShell como administrador", action: () => import("./sidebar").then((m) => m.powershellAdmin(dir)) }];
  }

  /** Otra pestaña con la misma conexión (otro canal de la misma sesión SSH). */
  duplicate() {
    if (this.mode === "local") return openLocalTerminal(this.cwd);
    if (this.mode === "tail") return;
    openTerminal(this.conn.id);
  }

  // ----- 1.7: grabar la sesión para reproducirla -----

  async startRecording() {
    const m = await import("./recorder");
    this.rec = new m.Recording(this.term.cols, this.term.rows, this.mode === "local" ? "PowerShell" : this.conn.name);
    this.group?.renderTabs();
    toast("Grabando la sesión. Para pararla: menú ⋯ › Parar la grabación.");
  }

  async stopRecording(closing = false) {
    const r = this.rec;
    if (!r) return;
    this.rec = null;
    this.group?.renderTabs();
    const m = await import("./recorder");
    await m.saveRecording(r, this.mode === "local" ? null : this.conn, closing);
  }

  /** Todo el texto de la terminal a un archivo con la fecha y el nombre del equipo. */
  async saveOutput() {
    const buf = this.term.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < buf.length; i++) lines.push(buf.getLine(i)?.translateToString(true) || "");
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    const safe = (this.mode === "local" ? "PowerShell" : this.conn.name).replace(/[\\/:*?"<>|]+/g, "_");
    const dir = joinLocal(await api.documentsDir(), "Drakode");
    await api.createDir(dir).catch(() => {});
    const path = await saveDialog({ title: "Guardar la salida", defaultPath: joinLocal(dir, `${safe}_${stamp()}.txt`) });
    if (!path) return;
    try {
      await api.writeText(path, lines.join("\n") + "\n", "utf-8", "CRLF");
      toast(`Salida guardada en ${basename(path)}`);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  // ----- comandos guardados -----

  /** 1.6: ventanita «COMANDOS GUARDADOS · EQUIPO» sobre el botón ⚡ (antes era una barra fija). */
  cmdsPopover(anchor: HTMLElement | null) {
    const list = this.cmdList();
    const r = (anchor || this.host).getBoundingClientRect();
    const items: MenuItem[] = [{ title: true, label: `Comandos guardados · ${this.conn.name}` }];
    for (const c of list) {
      items.push({ label: c, action: () => {
        if (this.guarded()) this.guardedSend(c + "\r");
        else this.send(c + "\r");
        this.term.focus();
      } });
    }
    if (!list.length) items.push({ label: "Aún no hay comandos para este equipo", disabled: true, action: () => {} });
    items.push({ separator: true, label: "" });
    items.push({ label: "Escribir la contraseña", key: "Ctrl+Mayús+P", action: () => this.typeSecret() });
    items.push({ label: "Nuevo comando…", action: async () => {
      const sel = this.term.getSelection().trim();
      const c = await prompt("Guardar comando", "Comando", sel.includes("\n") ? "" : sel, { okLabel: "Guardar" });
      if (c) this.saveCmds([...this.cmdList(), c]);
    } });
    if (list.length) {
      items.push({ label: "Escribir sin enviar…", action: () => this.pickCmd((c) => { this.send(c); this.term.focus(); }) });
      items.push({ label: "Quitar un comando…", action: () => this.pickCmd((c) => this.saveCmds(this.cmdList().filter((x) => x !== c))) });
    }
    const x = anchor ? Math.max(8, r.right - 250) : r.right - 340;
    const y = anchor ? r.top - 8 - (items.length * 30 + 16) : r.bottom - 60 - items.length * 30;
    contextMenu(x, Math.max(48, y), items);
  }

  private pickCmd(fn: (c: string) => void) {
    const r = this.host.getBoundingClientRect();
    const list = this.cmdList();
    contextMenu(r.right - 340, Math.max(48, r.bottom - 60 - list.length * 30), [{ title: true, label: "Elige el comando" }, ...list.map((c) => ({ label: c, action: () => fn(c) }))]);
  }

  /** Comandos del equipo: los de la conexión o, si es del árbol común (solo lectura), los míos guardados aparte. */
  private cmdList(): string[] {
    if (this.conn.shared) return settings.sharedCmds?.[this.conn.id] || this.conn.commands || [];
    return this.conn.commands || [];
  }

  private async saveCmds(list: string[]) {
    if (this.conn.shared) {
      update({ sharedCmds: { ...(settings.sharedCmds || {}), [this.conn.id]: list } });
      return;
    }
    this.conn.commands = list;
    try {
      const saved = await api.connSave(this.conn);
      const i = app.remote.conns.findIndex((c) => c.id === saved.id);
      if (i >= 0) app.remote.conns[i] = { ...app.remote.conns[i], commands: saved.commands };
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  // ----- pestaña -----

  onShow() {
    requestAnimationFrame(() => {
      this.onResize();
      this.term.focus();
    });
  }

  onResize() {
    if (!this.host.isConnected || !this.host.clientWidth) return;
    try {
      this.fit.fit();
    } catch {}
  }

  status(): StatusItem[] {
    const items: StatusItem[] = [];
    if (this.mode === "local") items.push({ text: "PowerShell · este equipo" });
    else items.push({ text: `${this.conn.name} · ${this.conn.host}:${this.conn.port}` });
    items.push({ text: this.state === "open" ? (this.mode === "tail" ? "En directo" : "Conectada") : this.state === "connecting" ? "Conectando…" : "Desconectada · Intro para reabrir" });
    if (this.logFile) items.push({ text: "Registrando", tip: this.logFile, onClick: () => app.ws.openLocal(this.logFile, { asText: true }) });
    items.push({ text: `${this.term.cols} × ${this.term.rows}` });
    if (this.guarded()) items.push({ text: "PRODUCCIÓN", tip: "Se pide confirmación antes de comandos peligrosos", strong: true });
    items.push({ text: this.mode === "local" ? "Local" : "SSH", strong: true });
    return items;
  }

  async beforeClose() {
    if (this.state !== "open" || this.mode === "tail") return true;
    return confirm("¿Cerrar la terminal?", this.mode === "local" ? "Se cierra PowerShell." : `Se cierra la sesión de terminal con ${this.conn.name}. Los archivos abiertos de esa conexión siguen conectados.`, "Cerrar");
  }

  dispose() {
    clearInterval(this.reconnectTimer);
    clearInterval(this.tunTimer);
    clearTimeout(this.cwdSyncTimer);
    this.cockpit?.dispose();
    if (this.rec) this.stopRecording(true);
    this.ro.disconnect();
    if (this.termId) {
      live.delete(this.termId);
      api.termClose(this.termId).catch(() => {});
    }
    this.term.dispose();
  }
}

// ----- pantalla completa (F11) -----

let hideTimer = 0;
export function isFull() {
  return document.body.classList.contains("term-full");
}

export function setFull(on: boolean) {
  if (isFull() === on) return;
  document.body.classList.toggle("term-full", on);
  getCurrentWindow().setFullscreen(on).catch(() => {});
  const show = () => {
    document.body.classList.add("show-tabs");
    clearTimeout(hideTimer);
    hideTimer = window.setTimeout(() => document.body.classList.remove("show-tabs"), 3000);
  };
  if (on) {
    show();
    document.addEventListener("mousemove", onMove);
    toast("Pantalla completa: F11 para salir. Ctrl+Tab cambia de pestaña.");
  } else {
    document.removeEventListener("mousemove", onMove);
    document.body.classList.remove("show-tabs");
  }
  function onMove(e: MouseEvent) {
    if (e.clientY < 60) show();
  }
  document.dispatchEvent(new Event("drakode-view-change"));
  setTimeout(() => app.ws.groups.forEach((g) => (g.active as any)?.onResize?.()), 100);
}

export async function openTerminal(connId?: string, group?: import("./workspace").Group) {
  if (!connId) {
    const conns = app.remote.sshConns();
    const r = document.querySelector('[aria-label="Nueva terminal"]')?.getBoundingClientRect();
    contextMenu(r ? r.left : 200, r ? r.bottom + 4 : 120, [
      { title: true, label: "Abrir terminal en…" },
      { label: "PowerShell (este equipo)", key: "Ctrl+Alt+T", action: () => openLocalTerminal() },
      { label: "PowerShell como administrador (ventana aparte)", action: () => import("./sidebar").then((m) => m.powershellAdmin(app.sidebar.localRoot() || "")) },
      ...(conns.length ? [{ separator: true, label: "" }] : []),
      ...conns.map((c) => ({ label: `${c.name}  ·  ${c.host}`, action: () => openTerminal(c.id) })),
      { separator: true, label: "" },
      { label: "Nueva conexión…", action: () => app.remote.editConnection() },
    ]);
    return;
  }
  const c = app.remote.conns.find((x) => x.id === connId);
  if (!c) return;
  if ((c.protocol || "ssh") !== "ssh") {
    (await import("./connections")).openConn(c);
    return;
  }
  const t = new TerminalTab({ ...c, commands: [...(c.commands || [])] });
  app.ws.addTab(t, group);
  await t.start();
  return t;
}

export async function openLocalTerminal(cwd = "") {
  const t = new TerminalTab({ ...LOCAL_CONN }, "local", "", cwd);
  app.ws.addTab(t);
  await t.start();
  return t;
}

/** Ver un log del servidor en directo (tail -F) sin descargarlo. */
export async function openTail(connId: string, path: string) {
  const c = app.remote.conns.find((x) => x.id === connId);
  if (!c) return;
  const t = new TerminalTab({ ...c, commands: [] }, "tail", path);
  app.ws.addTab(t);
  await t.start();
  return t;
}

export function terminalIcon() {
  return svg(I.terminal);
}
