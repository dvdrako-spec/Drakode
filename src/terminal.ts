// Terminales como pestañas (1.2):
// - SSH: usa la misma sesión que los archivos (Ctrl+Tab cambia y sigue viva).
// - Local: PowerShell de este equipo.
// - En directo: «tail -F» de un log del servidor, sin descargarlo.
import { MONO } from "./fuentes";
import { isMxOne, pcRegen } from "./pcregen";
import { adminLabel } from "./adminshell";
import { writeClip, readClip } from "./clip";
import { type IMarker, Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { SerializeAddon } from "@xterm/addon-serialize";
import "@xterm/xterm/css/xterm.css";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api, Conn, LogSpec, TunnelState } from "./api";
import { app } from "./app";
import { dropScene } from "./effects";
import { I } from "./icons";
import { isDark, onSettingsChange, settings, update } from "./settings";
import { ask, confirm, contextMenu, iconButton, MenuItem, prompt, toast } from "./ui";
import { basename, clear, errMsg, h, isWin, joinLocal, svg } from "./util";
import { CustomTab, QuickAction, StatusItem } from "./workspace";
import type { SessionRef } from "./tabs";
import { previewText } from "./tabs";
import { dangerous, stripPrompt } from "./danger";
import { colorCommand, MORE_RE, OutputHighlighter, palette, splitPrompt } from "./termcolor";
import { hhmm, markFailed, markOk } from "./connstate";
import { accessHost } from "./access";
import { hopConn } from "./route";
import { lasted, plain, tell, TextWatch, Watch } from "./notify";
import { commandName, knownError, yesNo } from "./termhelp";
import { noteAway, isAway, updateAway } from "./away";
import { pend, unpend } from "./pending";
import { rememberDir } from "./lasttime";
import { EXPIRED_RE } from "./passchange";
import { CutStrip, cutTitle } from "./cutstrip";
import { kindSvg } from "./conntype";
import { islaCut, islaDrop, islaFlash, islaPut, islaUncut, islaUnsay } from "./isla";
import { autoColor, clientColor, inkOn, stripClient } from "./group";
import { displayName } from "./names";
import { Blocks } from "./termblocks";
import { findRegex, loosePattern } from "./termfind";
import { bufferLines, LineFilter, openInEditor, Repeats } from "./termread";
import { P } from "./presentstate";
import { ClipReader } from "./osc52";

interface TermEvent { id: number; kind: "data" | "closed"; data: string; code: number | null; dropped: boolean }

export type TermMode = "ssh" | "local" | "tail";

const live = new Map<number, TerminalTab>();
let demo: typeof import("./anon") | null = null;
import("./anon").then((m) => (demo = m));
// Lo que llega de una sesión recién abierta antes de saber su número: se guarda
// y se vuelca al apuntarla (se perdían las primeras líneas del servidor).
let opening = 0;
const early = new Map<number, TermEvent[]>();
listen<TermEvent>("term", (e) => {
  const t = live.get(e.payload.id);
  if (t) t.onEvent(e.payload);
  else if (opening > 0) {
    const l = early.get(e.payload.id) || [];
    if (l.length < 2000) l.push(e.payload);
    early.set(e.payload.id, l);
  }
});

/** 2.3: letra de la terminal (con el aumento de Presentar). */
export const termFont = () => Math.round((settings.termFontSize || 15) * P.zoom);

function theme() {
  // Selección bien visible en los dos temas (en la 1.1 casi no se veía en oscuro).
  return isDark()
    // 1.9: colores de WebStorm (tema Islands oscuro).
    ? { background: "#1b1c1f", foreground: "#cfd2d7", cursor: "#ced0d6", cursorAccent: "#1b1c1f", selectionBackground: "#214283", selectionForeground: "#ffffff", selectionInactiveBackground: "#2b3a55",
      black: "#2b2d30", red: "#e8716b", green: "#7fc48a", yellow: "#d9bb70", blue: "#74abe0", magenta: "#bd96cf", cyan: "#66bcc4", white: "#cfd2d7",
      brightBlack: "#6f737a", brightRed: "#f28b85", brightGreen: "#6aab73", brightYellow: "#e5c07b", brightBlue: "#56a8f5", brightMagenta: "#c77dbb", brightCyan: "#2fc4cf", brightWhite: "#ffffff" }
    // 2.0: modo claro completo (texto #1E1F22, selección #D5E1FF) con los 16 colores legibles sobre blanco.
    : { background: "#ffffff", foreground: "#1e1f22", cursor: "#1e1f22", cursorAccent: "#ffffff", selectionBackground: "#d5e1ff", selectionForeground: "#1e1f22", selectionInactiveBackground: "#e8eaee",
      black: "#1e1f22", red: "#c42b1c", green: "#1a7f4b", yellow: "#946200", blue: "#0a5fcc", magenta: "#8a3fa8", cyan: "#0b7285", white: "#6e6e73",
      brightBlack: "#5f6368", brightRed: "#d93a2b", brightGreen: "#13663b", brightYellow: "#7a5200", brightBlue: "#2f6fe0", brightMagenta: "#a2459c", brightCyan: "#087f8c", brightWhite: "#48484d" };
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

/** Un comando es largo si pasa de aquí. */
const LONG_MS = 60_000;

/** 2.1: salida que marca la pestaña en rojo si no se está viendo. */
const ERR_RE = /\b(error|failed|fail|denied|refused|fatal|critical|panic|alarm)\b|fall[oó]|denegad/i;

/** El equipo está pidiendo una contraseña en la línea del cursor. */
const ASKS_RE = /(pass(word|phrase|code)?|contrase|clave|senha|kennwort)[^\n]*[:>]\s*$/i;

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
  private logFile = "";
  /** Mientras se pega algo que ya se confirmó, no se vuelve a preguntar. */
  private guardOff = false;
  private hl = new OutputHighlighter(palette(isDark()));
  private decoder = new TextDecoder("utf-8");
  private clips = new ClipReader();
  private flushTimer: number | undefined;
  private bannerTimer: number | undefined;
  private disposed = false;
  private unhost: () => void;
  /** Está a la vista contando cómo va la conexión con este equipo. */
  get showsAccess(): string {
    return this.mode === "ssh" ? this.conn.id : "";
  }
  private offSettings: () => void;
  /** Último trozo de salida (para detectar «--More--» partido en dos). */
  private tail = "";
  /** 1.7: estado de los túneles de la conexión (indicador en la pestaña). */
  private tunnels: TunnelState[] = [];
  private tunTimer = 0;
  /** 2.0: lista de pasos mientras conecta. */
  private steps: import("./connsteps").ConnSteps | null = null;
  /** 1.7: grabación para reproducir (asciicast). */
  rec: import("./recorder").Recording | null = null;
  /** 2.3: destacar un comando con un clic. */
  readonly blocks: Blocks;
  /** 2.3.1: palabras repetidas y ver solo las líneas con lo buscado. */
  private repeats: Repeats;
  private filter: LineFilter;
  private setFilter: (on: boolean) => void = () => {};
  private setCount: (text: string) => void = () => {};
  private gl: { dispose(): void } | null = null;

  constructor(public conn: Conn, public mode: TermMode = "ssh", public tailPath = "", private cwd = "", readonly admin = false) {
    super();
    this.term = new Terminal({
      fontFamily: MONO,
      fontSize: termFont(),
      lineHeight: 1.35,
      cursorBlink: mode !== "tail",
      scrollback: 20000,
      allowProposedApi: true,
      // 2.1: marcas de búsqueda en la barra de desplazamiento (decorations del buscador).
      overviewRulerWidth: 8,
      theme: this.colors(),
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
    // 1.6: sin barra de arriba ni de comandos: la sesión ocupa todo. Lo que había
    // está en los botones flotantes (Group.addQuick) y en el menú ⋯ de la barra de título.
    this.el = h("div.term-tab", null, this.banner, this.findBar, this.host);
    this.unhost = accessHost(conn.id, { el: this.el });
    this.term.open(this.host);
    // 2.0: dibujar con la tarjeta gráfica si la hay (más fluido con mucha salida).
    this.useGpu();
    this.blocks = new Blocks(this.term, this.host, (text) => this.openText(text));
    // Al buscar ya se marcan todas: lo repetido es solo para lo que selecciona el ratón.
    this.repeats = new Repeats(this.term, this.host, () => document.activeElement === this.findInput);
    this.filter = new LineFilter(this.term, this.host, {
      cells: (l, into) => this.blocks.cells(l, into),
      count: (t) => this.setCount(t),
      close: () => this.closeFind(),
      type: () => this.findInput.focus(),
      open: (text) => this.openText(text),
    });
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
    this.offSettings = onSettingsChange(() => {
      if (this.disposed) return;
      this.term.options.theme = this.colors();
      this.hl.palette = palette(isDark());
      this.applyFont();
    });
  }

  /**
   * 2.0: terminal acelerado por GPU (WebGL) con respaldo automático: en PCs sin
   * tarjeta de verdad, máquinas virtuales (adaptador básico) o si WebGL falla o
   * se pierde, se queda el dibujo normal. Ajustes › General › Terminal acelerado.
   */
  private async useGpu() {
    if (this.gl || this.disposed) return;
    const mode = settings.termGpu || "auto";
    if (mode === "off") return;
    try {
      if (mode === "auto") {
        const g = await gpuInfo();
        if (g.basic) return;
      }
      if (!document.createElement("canvas").getContext("webgl2")) return;
      const { WebglAddon } = await import("@xterm/addon-webgl");
      if (this.disposed || this.plain) return;
      const gl = new WebglAddon();
      this.gl = gl;
      gl.onContextLoss(() => {
        gl.dispose();
        this.gl = null;
        import("./ui").then((m) => m.noteError("Terminal: se perdió la aceleración gráfica; se sigue sin ella"));
      });
      this.term.loadAddon(gl);
    } catch (e) {
      import("./ui").then((m) => m.noteError(`Terminal: sin aceleración gráfica (${errMsg(e)})`));
    }
  }

  /** 2.3: sin tarjeta gráfica mientras dura la lupa (su dibujo no se puede copiar). */
  private plain = false;
  setPlain(on: boolean) {
    this.plain = on;
    if (on) {
      this.gl?.dispose();
      this.gl = null;
    } else this.useGpu();
  }

  /** 2.3: aplica el tamaño de letra si ha cambiado. */
  applyFont() {
    const n = termFont();
    if (this.term.options.fontSize === n) return;
    this.term.options.fontSize = n;
    this.onResize();
  }

  /** Lo que hay en la línea del cursor hasta el cursor. */
  beforeCursor(): string {
    const b = this.term.buffer.active;
    return b.getLine(b.baseY + b.cursorY)?.translateToString(false, 0, b.cursorX) || "";
  }

  // 2.3: al presentar con datos ficticios, lo que YA estaba en pantalla también
  // cambia. Se guarda lo de verdad y vuelve al terminar, con lo recibido después.
  private held = "";
  private heldTimer = 0;
  private real: { screen: string; raw: string[]; size: number } | null = null;
  async showDemo(on: boolean, conn: Conn | null) {
    const m = await import("./anon");
    await new Promise<void>((r) => this.term.write(this.hl.flush(), r));
    if (this.disposed) return;
    if (conn) this.conn = conn;
    let screen: string;
    if (on) {
      if (this.real) return;
      this.real = { screen: this.serializer.serialize({ scrollback: 5000 }), raw: [], size: 0 };
      screen = m.demoText(this.real.screen);
      this.blocks.mapPrompts(m.demoText);
    } else {
      if (!this.real) return;
      screen = this.real.screen + this.real.raw.join("");
      this.real = null;
      this.blocks.mapPrompts(m.undoText);
    }
    this.held = "";
    clearTimeout(this.heldTimer);
    this.term.reset();
    this.term.write(screen);
    // El aviso de arriba (en producción se queda) también lleva la IP.
    const note = this.banner.querySelector("span");
    if (note?.textContent) note.textContent = on ? m.demoText(note.textContent) : m.undoText(note.textContent);
  }

  title() {
    if (this.mode === "local") {
      const i = app.ws.allTabs().filter((t) => t instanceof TerminalTab && t.mode === "local").indexOf(this);
      return `PowerShell${i > 0 ? ` (${i + 1})` : ""}`;
    }
    if (this.mode === "tail") return `En directo · ${basename(this.tailPath)}`;
    const same = app.ws.allTabs().filter((t) => t instanceof TerminalTab && t.mode === "ssh" && t.conn.id === this.conn.id);
    const i = same.indexOf(this);
    return `${this.conn.name}${i > 0 ? ` (${i + 1})` : ""}`;
  }
  icon() {
    return this.mode === "local" ? I.powershell : I.terminal;
  }
  showsTransfers() {
    return this.mode === "ssh" && app.remote.current?.id === this.conn.id;
  }
  connKindOf() {
    return this.mode === "ssh" ? ("ssh" as const) : null;
  }
  preview() {
    const b = this.term.buffer.active;
    const out: string[] = [];
    for (let y = b.baseY + this.term.rows - 1; y >= 0 && out.length < 14; y--) {
      const l = b.getLine(y)?.translateToString(true) ?? "";
      if (l.trim() || out.length) out.unshift(l.slice(0, 90));
    }
    while (out.length && !out[0].trim()) out.shift();
    return out.length ? previewText(out.join("\n")) : null;
  }
  /** 2.9: en oscuro, el cursor lleva el color del cliente: dice en cuál estás escribiendo. */
  private colors() {
    const base = theme();
    const client = (this.conn.group || "").split("/")[0].trim();
    if (!client || !isDark()) return base;
    const cursor = clientColor(this.conn) || autoColor(client);
    return { ...base, cursor, cursorAccent: inkOn(cursor) };
  }
  live() {
    return this.state === "open";
  }
  connecting() {
    return this.state === "connecting";
  }
  private cut = false;
  private cutAt = 0;
  isCut() {
    return this.cut;
  }
  downAt() {
    return this.cut ? this.cutAt : 0;
  }
  private setCut(on: boolean) {
    if (on && !this.cut) this.cutAt = Date.now();
    this.cut = on;
    this.el.classList.toggle("is-cut", on);
    const id = `corte:${this.id}`;
    if (on) {
      pend({ id, icon: kindSvg("ssh"), tone: "bad", title: `${this.shortName()} sigue cortada`, sub: [this.clientName(), `desde las ${hhmm(this.cutAt)}`].filter(Boolean).join(", "), label: "Reconectar", run: () => { app.ws.activate(this); this.restart(); } });
      noteAway({ key: id, icon: kindSvg("ssh"), tone: "bad", title: `${this.shortName()} se ha cortado`, sub: this.clientName(), action: ["Ver", () => app.ws.activate(this)] });
    } else {
      unpend(id, `${this.longName()} ha vuelto`);
      updateAway(id, (e) => ({ tone: "ok", title: `${this.shortName()} se cortó y ha vuelto`, sub: `estuvo ${lasted(Date.now() - e.at)} fuera` }));
    }
    if (!on) {
      this.strip = null;
      islaUncut(this, this.shortName());
    }
  }
  private clientName = () => displayName((this.conn.group || "").split("/")[0].trim());
  /** «MX-ONE de Hospital Norte». */
  private longName = () => (this.mode === "local" ? "PowerShell" : [this.shortName(), this.clientName()].filter(Boolean).join(" de "));
  private shortName = () => stripClient(displayName(this.conn.name), displayName((this.conn.group || "").split("/")[0].trim()));
  quick(): QuickAction[] {
    const out: QuickAction[] = [];
    if (this.mode === "ssh") out.push({ icon: I.bolt, label: "Comandos guardados", run: (b) => this.cmdsPopover(b) });
    if (this.mode === "ssh" && isMxOne(this.conn)) out.push({ icon: I.download, label: "PC-Regen: recoger los datos y bajar el zip", run: () => this.regen() });
    out.push({ icon: I.search, label: "Buscar en la terminal", key: "Ctrl+F", run: () => this.openFind() });
    out.push({ icon: I.camera, label: "Captura (solo la sesión): copia y guarda en Documentos\\Drakode\\capturas", run: () => import("./capture").then((m) => m.captureSession(this.conn, { kind: "element", el: this.host })) });
    out.push({ icon: I.split, label: "Dividir la sesión", key: "Ctrl+\\", pressed: app.ws.groups.length > 1, run: () => this.splitView() });
    out.push({ icon: I.focus, label: "Pantalla completa", key: "F11", pressed: isFull(), run: () => setFull(!isFull()) });
    return out;
  }
  private regen(other = false) {
    pcRegen(this.conn, other);
    this.term.focus();
  }
  // ----- 2.5: «Avísame» y cambio de contraseña -----
  /** Quien quiera leer la salida según llega (cambio de contraseña). */
  onText: ((text: string) => void) | null = null;
  private watch: Watch | null = null;
  private textWatch: TextWatch | null = null;
  private endTimer = 0;
  atPrompt = () => this.blocks.atPrompt();
  focus = () => this.term.focus();
  /** Escribe en el equipo sin pasar por avisos ni historial. */
  raw(text: string) {
    if (this.state === "open") api.termWrite(this.termId, text).catch(() => {});
  }
  private setWatch(w: Watch | null) {
    this.watch = w;
    this.textWatch = w?.kind === "text" ? new TextWatch(w.text) : null;
    clearTimeout(this.endTimer);
    this.group?.renderTabs();
  }
  private watchItems(): MenuItem[] {
    if (this.watch) return [{ label: this.watch.kind === "end" ? "Ya no avisar al terminar" : `Ya no avisar cuando salga «${this.watch.text}»`, action: () => this.setWatch(null) }];
    if (this.state !== "open") return [];
    return [
      ...(this.mode === "tail" ? [] : [{ label: "Avísame cuando termine", action: () => {
        const busy = !this.atPrompt();
        this.setWatch({ kind: "end", busy, t0: Date.now() });
        toast(busy ? "Te aviso en cuanto termine" : "Te aviso cuando termine el próximo comando");
        this.term.focus();
      } }]),
      { label: "Avísame cuando salga un texto…", action: async () => {
        const text = await prompt("Avísame cuando salga", "Texto (da igual mayúsculas y tildes)", this.term.getSelection().trim().split("\n")[0].slice(0, 80), { okLabel: "Avisar" });
        if (text?.trim()) this.setWatch({ kind: "text", text: text.trim() });
        this.term.focus();
      } },
    ];
  }
  // ----- lo que está corriendo, preguntas y errores conocidos -----
  private run: { cmd: string; t0: number; at: IMarker | undefined } | null = null;
  private settleTimer = 0;
  private question = "";
  private front = () => this.group?.active === this;

  /** La salida se ha parado un momento: ¿ha acabado, pregunta algo? */
  private settled() {
    if (this.disposed || this.state !== "open") return;
    const alt = this.term.buffer.active.type === "alternate";
    const r = this.run;
    if (r && !alt && this.atPrompt()) {
      this.run = null;
      this.finished(r);
      r.at?.dispose();
    }
    this.lookQuestion(alt ? "" : this.beforeCursor().trimEnd());
  }

  private finished(r: NonNullable<TerminalTab["run"]>) {
    const took = Date.now() - r.t0 - 700;
    const out = this.blocks.since(r.at && r.at.line >= 0 ? r.at.line + 1 : 0);
    if (this.mode === "ssh") rememberDir(this.conn, this.promptDir());
    const lastLine = out.filter((l) => l.trim()).pop()?.trim().slice(0, 120) || "";
    const name = commandName(r.cmd);
    if (took >= LONG_MS) {
      noteAway({ key: `fin:${this.id}:${r.t0}`, icon: I.check, tone: "ok", title: `${name} terminó en ${this.shortName()}`, sub: [this.clientName(), lastLine].filter(Boolean).join(", "), action: ["Ver", () => app.ws.activate(this)] });
      if (settings.longDone !== false && !this.front() && !this.watch) {
        const id = `fin:${this.id}`;
        islaPut({ id, icon: I.check, tone: "ok", rank: 5, behind: this, again: true, tall: 12_000, title: `${name} ha terminado en ${this.longName()}`, short: `${name}, terminado`,
          sub: `${lasted(took)}.${lastLine ? ` Última línea: ${lastLine}` : " Sin salida"}`,
          actions: [["Ver", () => app.ws.activate(this), true], ...(out.length ? [["Copiar salida", () => { writeClip(out.join("\n")).then(() => { islaDrop(id); islaFlash({ icon: I.check, tone: "ok", title: "Salida copiada" }); }).catch((e) => toast(errMsg(e), "error")); }] as [string, () => void]] : [])] });
        return;
      }
    }
    if (this.mode !== "ssh" || !this.front()) return;
    const err = knownError(r.cmd, out, this.conn.user);
    if (!err) return;
    const id = `error:${this.id}`;
    const where = [this.shortName(), this.clientName()].filter(Boolean).join(", ");
    islaPut(err.kind === "disk"
      ? { id, icon: I.servers, tone: "bad", rank: 6, front: this, again: true, tall: 15_000, title: "No queda sitio en el disco", sub: where, actions: [["Ver qué lo llena", () => { islaDrop(id); import("./diskview").then((m) => m.openDisk(this.conn)); }, true]] }
      : { id, icon: I.key, tone: "warn", rank: 6, front: this, again: true, tall: 15_000, title: "Hacen falta permisos", sub: where, actions: [["Escribirlo con sudo", () => { islaDrop(id); this.writeCmd(err.command); }, true]] });
  }

  /** Un fragmento: una línea se deja escrita; con varias se pregunta, porque se ejecutarían. */
  async writeSnippet(text: string) {
    const t = text.replace(/\r\n?/g, "\n").replace(/\s+$/, "");
    if (!t) return;
    // Un comando con su comentario encima sigue siendo un comando.
    const cmds = t.split("\n").filter((l) => l.trim() && !/^\s*#/.test(l));
    if (!t.includes("\n")) return this.writeCmd(t);
    if (cmds.length === 1) return this.writeCmd(cmds[0].trim());
    if (this.state !== "open" || !this.atPromptLine()) return void toast("Termina antes lo que está corriendo en la terminal");
    await this.pasteText(t, true);
  }
  selection = () => this.term.getSelection();

  /** Deja un comando escrito en la línea, sin ejecutarlo. */
  private writeCmd(cmd: string) {
    if (this.state !== "open" || !this.atPromptLine()) return void toast("Termina antes lo que está corriendo en la terminal");
    if (this.currentLine().length) this.send("\x15"); // Ctrl+U: vacía la línea
    this.typingAt = Date.now();
    this.send(cmd);
    this.term.focus();
  }
  atPromptLine = () => this.atPrompt() || !!splitPrompt(this.beforeCursor());

  /** Otra pestaña se ha quedado esperando un sí o un no, o la contraseña. */
  private lookQuestion(line: string) {
    const id = `pregunta:${this.id}`;
    const yn = this.mode === "tail" ? null : yesNo(line);
    const pass = !yn && this.mode === "ssh" && ASKS_RE.test(line);
    const q = yn || pass ? line : "";
    if (q === this.question) return;
    this.question = q;
    if (!q) return islaDrop(id);
    const see: [string, () => void, boolean?] = ["Ver", () => app.ws.activate(this)];
    const say = (text: string) => () => {
      // Solo se contesta a lo que se ha leído: si la línea ya es otra, se va a verla.
      if (this.state !== "open" || this.beforeCursor().trimEnd() !== q) {
        app.ws.activate(this);
        return toast("La pregunta ha cambiado: mírala antes de contestar");
      }
      islaDrop(id);
      this.question = "";
      this.raw(`${text}\r`);
    };
    islaPut({ id, icon: kindSvg("ssh"), tone: "warn", rank: 8, behind: this, again: true, tall: 20_000, short: `${this.shortName()} espera`,
      title: yn ? `${this.longName()} espera respuesta` : `${this.longName()} pide la contraseña`, sub: line.trim().slice(-160),
      // En producción se contesta delante de la sesión.
      actions: yn && !this.guarded() ? [[`Sí, ${yn.yes}`, say(yn.yes), true], [`No, ${yn.no}`, say(yn.no)], see] : [[see[0], see[1], true]] });
  }

  /** Mientras no se está: el primer error que sale en cada sesión, con su línea. */
  private awayError() {
    const key = `error:${this.id}`;
    this.term.write("", () => {
      const b = this.term.buffer.active;
      if (this.disposed || b.type === "alternate") return;
      const cur = b.baseY + b.cursorY;
      for (let y = cur; y >= Math.max(0, cur - 200); y--) {
        const text = b.getLine(y)?.translateToString(true).trim() || "";
        if (!ERR_RE.test(text)) continue;
        const at = this.term.registerMarker(y - cur);
        noteAway({ key, icon: I.alert, tone: "bad", title: `Un error nuevo en ${this.shortName()}`, sub: text.slice(0, 120), action: ["Ir a la línea", () => {
          app.ws.activate(this);
          if (at && at.line >= 0) setTimeout(() => this.term.scrollToLine(Math.max(0, at.line - 3)), 80);
        }] });
        return;
      }
    });
  }

  /** Al entrar: la última vez y, si se ha pedido, lo que hay que mirar. */
  private dock: HTMLElement | null = null;
  /** Ya se ha empezado a escribir (las respuestas automáticas de la terminal no cuentan). */
  private typed = false;
  private closeDock() {
    this.dock?.remove();
    this.dock = null;
  }
  private async showDock() {
    const id = this.termId;
    this.typed = false;
    const other = app.ws.allTabs().some((t) => t !== this && t instanceof TerminalTab && t.mode === "ssh" && t.conn.id === this.conn.id && t.live());
    if (other || P.quiet || settings.demoMode) return;
    const m = await import("./lasttime");
    const ok = () => this.termId === id && this.state === "open" && !this.disposed && !this.typed && !this.sawExpired;
    const last = await m.lastTime(this.conn);
    // Espera a que el equipo pida órdenes: antes puede salir un aviso o una pregunta.
    for (let i = 0; i < 20 && ok() && !this.atPrompt(); i++) await new Promise((r) => setTimeout(r, 250));
    if (!ok() || !this.atPrompt()) return;
    const paint = (finds: import("./lasttime").Find[]) => {
      this.closeDock();
      if (!last && !finds.length) return;
      this.dock = m.dockEl(last, finds, {
        type: (cmd) => { this.closeDock(); this.writeCmd(cmd); },
        disk: () => { this.closeDock(); import("./diskview").then((d) => d.openDisk(this.conn)); },
        close: () => { this.closeDock(); this.term.focus(); },
      });
      this.el.append(this.dock);
    };
    paint([]);
    const finds = await m.lookAround(this.conn);
    if (finds.length && ok()) paint(finds);
  }

  private watchOutput(text: string) {
    if (this.mode !== "tail") {
      clearTimeout(this.settleTimer);
      this.settleTimer = window.setTimeout(() => this.settled(), 700);
    }
    // Un momento después, cuando la línea ya está pintada.
    if (isAway() && ERR_RE.test(text)) window.setTimeout(() => { if (!this.disposed) this.awayError(); }, 150);
    this.onText?.(plain(text));
    const w = this.watch;
    if (!w) return;
    if (w.kind === "text") {
      const line = this.textWatch!.feed(text);
      if (!line) return;
      this.setWatch(null);
      tell(this, `Ha salido «${w.text}» en ${displayName(this.conn.name)}`, line.slice(0, 200));
      return;
    }
    // Ha terminado cuando el prompt vuelve y se queda quieto un momento.
    clearTimeout(this.endTimer);
    this.endTimer = window.setTimeout(() => {
      if (this.watch !== w || !w.busy || !this.atPrompt()) return;
      this.setWatch(null);
      tell(this, `Ha terminado en ${displayName(this.conn.name)}`, `Ha tardado ${lasted(Date.now() - w.t0)}`);
    }, 700);
  }

  // Contraseña caducada: el equipo lo dice al entrar.
  private openedAt = 0;
  private sawExpired = false;
  private checkExpired(text: string) {
    if (this.sawExpired || this.mode !== "ssh" || Date.now() - this.openedAt > 20_000 || !EXPIRED_RE.test(plain(text))) return;
    this.sawExpired = true;
    window.setTimeout(() => this.setBanner("La contraseña ha caducado y el equipo pide otra.", "error", ["Cambiarla y guardarla…", () => { this.setBanner("", ""); this.newPassword(true); }]), 300);
  }
  private newPassword(expired: boolean) {
    import("./passchange").then((m) => m.changePassword(this, expired));
  }

  /** Quién más está dentro del equipo, en el mismo aviso de «Conectado». */
  private async showInside(msg: string) {
    if (this.mode !== "ssh" || settings.whoInside === false) return;
    const id = this.termId;
    const all = await api.sshWho(this.conn.id).catch(() => []);
    if (!all.length || this.state !== "open" || this.termId !== id || this.sawExpired) return;
    const m = await import("./admin");
    const who = all.length === 1 ? `También está dentro ${m.whoText(all[0])}` : `También hay ${all.length} sesiones más: ${all.slice(0, 3).map(m.whoText).join(", ")}${all.length > 3 ? "…" : ""}`;
    this.setBanner(`${msg} · ${who}`, this.guarded() ? "error" : "info");
    if (!this.guarded()) this.bannerTimer = window.setTimeout(() => { if (this.state === "open") this.setBanner("", ""); }, 12_000);
  }

  sessionMenu(): MenuItem[] {
    const items: MenuItem[] = [
      { label: app.ws.groups.length > 1 ? "Quitar la división" : "Dividir sesión", key: "Ctrl+\\", action: () => this.splitView() },
      { label: isFull() ? "Salir de pantalla completa" : "Pantalla completa", key: "F11", action: () => setFull(!isFull()) },
      { label: "Buscar en terminal", key: "Ctrl+F", action: () => this.openFind() },
      { label: "Filtrar líneas…", action: () => this.openFind(true) },
      { label: "Destacar el último comando", action: () => { if (!this.blocks.openLast()) toast("Aún no hay ningún comando que destacar"); this.term.focus(); } },
    ];
    if (this.mode === "ssh") {
      items.push({ separator: true, label: "" });
      items.push({ label: "Comandos guardados…", action: () => this.cmdsPopover(null) });
      items.push({ label: "Escribir la contraseña (Bitwarden)", key: "Ctrl+Mayús+P", action: () => this.typeSecret() });
      items.push({ label: "Abrir SFTP de esta conexión", action: () => import("./filestab").then((m) => m.openFiles(this.conn.id)) });
      items.push({ label: "Túneles…", action: () => import("./tunnelspanel").then((m) => m.openTunnels(this.conn)) });
      if (isMxOne(this.conn)) items.push({ label: "PC-Regen", items: [{ label: "Recoger y bajar el zip", action: () => this.regen() }, { label: "Con otros scripts…", action: () => this.regen(true) }] });
    }
    items.push(...this.watchItems());
    if (this.mode === "ssh") {
      if (this.state === "open") items.push({ label: "Cambiar la contraseña…", action: () => (this.atPrompt() || this.sawExpired ? this.newPassword(this.sawExpired && !this.atPrompt()) : toast("Termina antes lo que está corriendo en la terminal")) });
      items.push({ label: "Reiniciar y volver a entrar…", action: () => import("./admin").then((m) => m.rebootAndBack(this.conn)) });
    }
    if (this.mode !== "tail") items.push({ label: "Duplicar la sesión", key: "Ctrl+Mayús+D", action: () => this.duplicate() });
    items.push(this.editorItem());
    items.push({ label: "Guardar la salida en un archivo…", action: () => this.saveOutput() });
    items.push({ label: "Preguntar a la IA (selección o últimas líneas)…", action: () => this.askAI() });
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
    if (this.watch && !this.guarded()) return { text: "AVISO", tip: this.watch.kind === "end" ? "Te avisa cuando termine (menú ⋯)" : `Te avisa cuando salga «${this.watch.text}» (menú ⋯)` };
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
    const jump = hopConn(this.conn);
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
    clearInterval(this.tunTimer);
    if (this.disposed) return;
    this.tunTimer = window.setInterval(read, 20000);
  }

  /**
   * 1.7: suelta la sesión para que otra ventana se la quede (sacar a otra
   * ventana): devuelve lo que hace falta para seguir allí con la misma pantalla.
   */
  async release(): Promise<{ termId: number; logFile: string; screen: string } | null> {
    if (this.state !== "open" || !this.termId || this.mode === "tail") return null;
    const id = this.termId;
    // Lo que diga el equipo desde aquí espera en Rust hasta que otra ventana la recoja.
    if (!(await api.termHold(id, true).then(() => true).catch(() => false))) return null;
    // Lo que ya estaba de camino tiene que estar pintado antes de copiar la pantalla.
    await new Promise((r) => setTimeout(r, 60));
    await new Promise<void>((r) => this.term.write(this.hl.flush(), r));
    if (this.disposed || this.state !== "open" || this.termId !== id) return null;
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
    api.termHold(this.termId, false).catch(() => {});
    this.setBanner("", "");
    this.pollTunnels();
    requestAnimationFrame(() => {
      this.onResize();
      api.termResize(this.termId, this.term.cols, this.term.rows).catch(() => {});
    });
    this.group?.renderTabs();
    // La barra de arriba se pintó antes de tener la sesión: la daba por desconectada.
    app.ws.changed();
  }

  /** 1.7: escribe la contraseña de la conexión (Bitwarden o la escrita al conectar) sin enseñarla. */
  async typeSecret(): Promise<void> {
    if (this.mode !== "ssh" || this.state !== "open") return;
    // La línea del cursor: es donde está la petición (debajo puede quedar texto viejo).
    const b = this.term.buffer.active;
    const line = b.getLine(b.baseY + b.cursorY)?.translateToString(true) || "";
    if (!ASKS_RE.test(line)) {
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
        if (await bw.unlock(bw.ofTeam(this.conn))) return this.typeSecret();
      } else toast(errMsg(e), "error", 7000);
    }
    this.term.focus();
  }

  private makeFindBar(): HTMLElement {
    const opts = { caseSensitive: false, regex: false };
    const count = h("span.find-count");
    const decorations = { matchBackground: "#ffd60a66", activeMatchBackground: "#ff9f0a", matchOverviewRuler: "#ffd60a", activeMatchColorOverviewRuler: "#ff9f0a" };
    this.setCount = (t) => (count.textContent = t);
    const go = (back = false) => {
      const q = this.findInput.value;
      const re = findRegex(q, opts);
      if (this.filter.on) this.filter.set(true, re);
      if (!re) {
        this.search.clearDecorations();
        count.textContent = q ? "Expresión no válida" : "";
        return;
      }
      if (this.filter.on) return;
      // Sin expresión regular, tampoco se miran las tildes (igual que al filtrar).
      const o = { ...opts, regex: true, decorations, incremental: !back };
      const term = opts.regex ? q : loosePattern(q);
      const found = back ? this.search.findPrevious(term, o) : this.search.findNext(term, o);
      if (!found) count.textContent = "Sin resultados";
    };
    this.search.onDidChangeResults((r) => {
      if (!this.findInput.value || this.filter.on) return;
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
    const only = h("button.chip", { "aria-pressed": "false", "data-tip": "Ver solo las líneas con lo buscado", onclick: () => { this.setFilter(!this.filter.on); this.findInput.focus(); } }, "Filtrar");
    const move = [
      iconButton(I.up(12), "Anterior", "Mayús+Intro", () => go(true), "icon-btn"),
      iconButton(I.down(12), "Siguiente", "Intro", () => go(), "icon-btn"),
    ];
    const take = [
      h("button.chip", { "data-tip": "Copiar todas estas líneas", onclick: () => this.filter.copy() }, "Copiar"),
      h("button.chip", { "data-tip": "Abrir estas líneas en una pestaña del editor", onclick: () => this.filter.toEditor() }, "Abrir en el editor"),
    ];
    this.setFilter = (on) => {
      only.setAttribute("aria-pressed", String(on));
      for (const b of move) b.style.display = on ? "none" : "";
      for (const b of take) b.style.display = on ? "" : "none";
      if (on) {
        this.blocks.close();
        this.search.clearDecorations();
        this.term.clearSelection();
      }
      this.filter.set(on, null);
      go();
    };
    for (const b of take) b.style.display = "none";
    return h("div.term-find", { style: { display: "none" } },
      svg(I.search), this.findInput, chip("Aa", "caseSensitive", "Distinguir mayúsculas"), chip(".*", "regex", "Expresión regular"), only, count, h("span.grow"),
      ...take, ...move,
      iconButton(I.x, "Cerrar", "Esc", () => this.closeFind(), "icon-btn"));
  }

  /** filter: directamente solo las líneas con lo buscado. */
  openFind(filter = false) {
    this.findBar.style.display = "";
    this.el.classList.add("finding");
    const sel = this.term.getSelection().trim();
    if (sel && !sel.includes("\n")) this.findInput.value = sel;
    if (filter) this.setFilter(true);
    this.findInput.focus();
    this.findInput.select();
    this.onResize();
  }

  closeFind() {
    this.findBar.style.display = "none";
    this.el.classList.remove("finding");
    // Sin texto, para que quitar el filtro no se ponga a buscar.
    if (this.filter.on) {
      this.findInput.value = "";
      this.setFilter(false);
    }
    this.search.clearDecorations();
    this.term.focus();
    this.onResize();
  }

  private setBanner(text: string, kind: "info" | "error" | "" = "info", action?: [string, () => void]) {
    clearTimeout(this.bannerTimer);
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
    if (this.disposed) return;
    this.state = "connecting";
    this.decoder = new TextDecoder("utf-8");
    if (!this.quiet) this.setBanner(this.admin ? "Confirma el aviso de Windows…" : this.mode === "local" ? "Abriendo PowerShell…" : "");
    if (this.mode !== "local") {
      // 2.0: pasos visibles mientras conecta (túnel → equipo → autenticación → listo).
      if (this.quiet) {
        // Volviendo de un corte: lo dice la franja, sin tapar la sesión.
        this.steps?.dispose();
        this.steps = null;
      } else if (this.mode === "ssh" && !app.remote.connected.has(this.conn.id)) {
        const { ConnSteps } = await import("./connsteps");
        this.steps?.dispose();
        this.steps = new ConnSteps(this.conn, { onRetry: () => this.start(), onCancel: () => app.ws.closeTab(this), tab: this.id, again: this.cut });
        this.el.appendChild(this.steps.el);
        this.steps.start();
      } else this.setBanner(`Conectando con ${this.conn.host}:${this.conn.port}…`);
      app.remote.lastError.delete(this.conn.id);
      const ok = await app.remote.ensureConnected(this.conn.id);
      if (this.disposed) return;
      if (!ok) {
        this.state = "closed";
        markFailed(this.conn.id, "No se ha conectado");
        const err = app.remote.lastError.get(this.conn.id);
        if (this.steps) this.steps.fail(err?.msg || "Cancelado o sin respuesta", err?.code || "");
        else if (!this.quiet) this.setBanner("No se ha conectado. Pulsa Intro aquí o «Reintentar».", "error", ["Reintentar", () => this.start()]);
        this.group?.renderTabs();
        return;
      }
      this.steps?.done();
      this.steps = null;
    }
    let counted = false;
    try {
      this.fit.fit();
      const log = await this.logSpec();
      opening++;
      counted = true;
      let r: { id: number; log: string };
      if (this.mode === "local") r = await api.termOpenLocal(this.term.cols, this.term.rows, this.cwd || app.sidebar.localRoot(), log, this.admin);
      else if (this.mode === "tail") r = await api.termOpen(this.conn.id, this.term.cols, this.term.rows, `tail -n 500 -F '${this.tailPath.replace(/'/g, "'\\''")}'`, null);
      else r = await api.termOpen(this.conn.id, this.term.cols, this.term.rows, undefined, log);
      if (this.disposed) {
        // Se cerró la pestaña mientras se abría: no se deja la sesión colgada.
        api.termClose(r.id).catch(() => {});
        return;
      }
      this.termId = r.id;
      this.logFile = r.log;
      live.set(this.termId, this);
      this.state = "open";
      const back = this.cut;
      this.setCut(false);
      if (this.mode === "ssh") markOk(this.conn.id);
      if (this.mode === "ssh" && !back) this.showDock();
      if (this.backTo) this.goBack();
      this.pollTunnels();
      const msg = this.admin ? "PowerShell como administrador" : this.mode === "local" ? "PowerShell de este equipo" : this.mode === "tail" ? `Siguiendo ${this.tailPath} en directo (no se descarga). Ctrl+C lo para.` : `${back ? "Conexión recuperada" : "Conectado"} a ${this.conn.host}:${this.conn.port}`.replace("recuperada a", "recuperada con");
      if (this.guarded()) {
        // En producción el aviso se queda visible.
        this.setBanner(`${msg} · EQUIPO EN PRODUCCIÓN: se pide confirmación antes de reboot, rm, kill…${this.logFile ? " · se registra la sesión" : ""}`, "error");
      } else if (this.mode === "ssh" && !back && !this.logFile) {
        // «Conectado a…» ya lo dicen la isla y la barra.
        this.setBanner("", "");
      } else {
        this.setBanner(`${msg}${this.logFile ? " · se registra la sesión" : ""}`, "info");
        this.bannerTimer = window.setTimeout(() => {
          if (this.state === "open") this.setBanner("", "");
        }, 4000);
      }
      this.openedAt = Date.now();
      this.sawExpired = false;
      this.showInside(msg + (this.guarded() ? " · EQUIPO EN PRODUCCIÓN" : ""));
      if (this.group?.active === this) this.term.focus();
      const first = early.get(this.termId);
      early.delete(this.termId);
      first?.forEach((ev) => this.onEvent(ev));
    } catch (e) {
      if (this.disposed) return;
      this.state = "closed";
      if (this.mode === "ssh") markFailed(this.conn.id, errMsg(e));
      this.setBanner(errMsg(e), "error", ["Reintentar", () => this.start()]);
    } finally {
      if (counted && --opening === 0) early.clear();
    }
    this.group?.renderTabs();
    app.ws.changed();
  }

  onEvent(ev: TermEvent) {
    if (ev.kind === "data") {
      const bin = atob(ev.data);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const got = this.clips.feed(this.decoder.decode(bytes, { stream: true }));
      for (const c of got.copies) this.copyFromHost(c);
      let text = got.text;
      // 2.1: modo demo: IP, clientes y usuarios conocidos cambiados también en la salida.
      if (this.real) {
        this.real.raw.push(text);
        this.real.size += text.length;
        while (this.real.size > 4_000_000 && this.real.raw.length > 1) this.real.size -= this.real.raw.shift()!.length;
      }
      if (settings.demoMode && demo) {
        // Una IP o un nombre partido en dos trozos se vería: lo último sin acabar espera un momento.
        text = this.held + text;
        this.held = "";
        clearTimeout(this.heldTimer);
        const cut = text.includes("\n") ? /[\w.@:-]+$/.exec(text) : null;
        if (cut && cut[0].length < 200) {
          this.held = cut[0];
          text = text.slice(0, cut.index);
          this.heldTimer = window.setTimeout(() => {
            const rest = this.held;
            this.held = "";
            if (rest && !this.disposed) this.term.write(this.hl.flush() + demo!.demoText(rest));
          }, 60);
        }
        text = demo.demoText(text);
      }
      this.watchOutput(text);
      this.checkExpired(text);
      this.rec?.output(text);
      const alt = this.term.buffer.active.type === "alternate";
      if (settings.termHighlight && !alt) {
        this.term.write(this.hl.feed(text));
        clearTimeout(this.flushTimer);
        if (this.hl.pending) this.flushTimer = window.setTimeout(() => this.term.write(this.hl.flush()), 40);
      } else this.term.write(this.hl.flush() + text);
      if (!alt) this.liveColor();
      this.checkAsk();
      this.autoMore(text);
      if (this.group?.active !== this) this.noteActivity(ERR_RE.test(text));
    } else {
      clearTimeout(this.flushTimer);
      this.clips.reset();
      this.term.write(this.hl.flush());
      live.delete(ev.id);
      this.state = "closed";
      this.run = null;
      this.lookQuestion("");
      this.closeDock();
      if (this.watch) {
        this.setWatch(null);
        tell(this, `Se ha cerrado la sesión de ${displayName(this.conn.name)}`, "Estaba pendiente de avisarte.");
      }
      this.checkAsk();
      if (ev.dropped && this.mode !== "local") {
        this.setCut(true);
        this.backTo = this.promptDir();
        if (this.group?.active === this) dropScene(this.el, settings.autoReconnect);
      }
      if (ev.dropped && settings.autoReconnect && this.mode !== "local") {
        this.term.write("\r\n\x1b[33m[se cortó la conexión · reconectando…]\x1b[0m\r\n");
        this.autoReconnect(0);
      } else if (ev.dropped) {
        this.term.write("\r\n\x1b[33m[se cortó la conexión · pulsa Intro para reconectar]\x1b[0m\r\n");
        this.showCut("Pulsa Intro o «Reconectar» para volver.");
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

  /** 2.4: carpeta en la que se estaba al cortarse («~/x» o absoluta), según el último prompt. */
  private backTo = "";
  private promptDir(): string {
    const b = this.term.buffer.active;
    if (this.mode !== "ssh" || b.type === "alternate") return "";
    for (let y = b.cursorY + b.baseY, n = 0; y >= 0 && n < 400; y--, n++) {
      const m = /^[[(]?[\w.-]+@[\w.-]+[: ]\s*([~/][^\s>$#\])]*)[\])]?\s*[>$#]/.exec(b.getLine(y)?.translateToString(true) || "");
      if (m) return m[1] === "~" ? "" : m[1];
    }
    return "";
  }
  /** Vuelve a ella cuando el equipo ya espera órdenes, si no se ha empezado a escribir. */
  private goBack() {
    const dir = this.backTo;
    this.backTo = "";
    const t0 = Date.now();
    const id = this.termId;
    const look = () => {
      if (this.termId !== id || this.state !== "open" || this.typingAt > t0 || Date.now() - t0 > 15_000) return;
      // El aviso «[reconectado]» puede quedar debajo del prompt.
      const b = this.term.buffer.active;
      let y = b.baseY + b.cursorY;
      while (y > 0 && /^(\[reconectado\])?\s*$/.test(b.getLine(y)?.translateToString(true) || "")) y--;
      if (!/^[[(]?[\w.-]+@[\w.-]+[: ].*[>$#]\s*$/.test(b.getLine(y)?.translateToString(true) || "")) return void setTimeout(look, 300);
      const q = (x: string) => `'${x.replace(/'/g, "'\\''")}'`;
      this.send(` cd ${dir.startsWith("~/") ? `~/${q(dir.slice(2))}` : q(dir)}\r`);
    };
    setTimeout(look, 300);
  }

  /** 2.4: el equipo pide una contraseña (sudo, su…): un botón para escribirla. */
  private askTimer = 0;
  private askBtn: HTMLElement | null = null;
  private checkAsk() {
    if (this.mode !== "ssh") return;
    clearTimeout(this.askTimer);
    this.askTimer = window.setTimeout(() => {
      const want = this.state === "open" && !this.disposed && ASKS_RE.test(this.beforeCursor());
      if (want === !!this.askBtn) return;
      this.askBtn?.remove();
      this.askBtn = null;
      if (!want) return;
      this.askBtn = h("button.ask-pass", { type: "button", "data-tip": "Ctrl+Mayús+P", onmousedown: (e: Event) => e.preventDefault(), onclick: () => {
        this.askBtn?.remove();
        this.askBtn = null;
        this.typeSecret();
      } }, svg(I.key), "Escribir la contraseña");
      this.el.appendChild(this.askBtn);
    }, 120);
  }

  private reconnectTimer: number | undefined;
  /** 2.5: la franja del corte, encima de la sesión. */
  private strip: CutStrip | null = null;
  /** Se está volviendo de un corte: sin la pantalla de los pasos. */
  private quiet = false;
  /** «Probar ahora» durante la cuenta atrás. */
  private tryNow: (() => void) | null = null;

  /** Pone la franja en el sitio del aviso y dice en qué está. */
  private showCut(note: string, part: number | null = null, label = "Reconectar") {
    if (!this.strip) {
      this.strip = new CutStrip(cutTitle(this.shortName(), this.cutAt || Date.now()), { onNow: () => this.restart(), onClose: () => app.ws.closeTab(this) });
    }
    if (!this.strip.el.isConnected) {
      this.setBanner("", "");
      this.banner.className = "term-banner has-strip";
      this.banner.append(this.strip.el);
    }
    this.strip.say(note, part, label);
    // 2.6: si se está en otra pestaña, lo cuenta la isla.
    islaCut(this, kindSvg("ssh"), this.shortName(), part === null ? "Hace falta que la abras tú" : note.replace(", en la misma carpeta", "").replace(/\.$/, ""),
      part === null ? ["Ver", () => app.ws.activate(this)] : ["Ahora", () => this.restart()]);
  }

  /**
   * 1.5: reconexión automática en la misma pestaña (se conserva todo lo que
   * había en pantalla). Reintenta con esperas crecientes; Intro o el botón
   * reintentan ya.
   */
  private autoReconnect(attempt: number) {
    const waits = [2, 5, 10, 20, 30, 60, 60, 60];
    clearInterval(this.reconnectTimer);
    this.tryNow = null;
    if (attempt >= waits.length) {
      markFailed(this.conn.id, "No se pudo reconectar");
      this.showCut("Se ha probado varias veces y no contesta. Pulsa Intro para volver a intentarlo.");
      return;
    }
    const end = Date.now() + waits[attempt] * 1000;
    const where = this.backTo ? ", en la misma carpeta" : "";
    const show = () => {
      const ms = Math.max(0, end - Date.now());
      this.showCut(`Se vuelve a probar en ${Math.ceil(ms / 1000)} s${where}.`, ms / (waits[attempt] * 1000), "Probar ahora");
      return ms;
    };
    const run = async () => {
      clearInterval(this.reconnectTimer);
      this.tryNow = null;
      if (this.state !== "closed" || this.disposed) return;
      this.showCut(`Volviendo a conectar${where}…`, -1, "Probar ahora");
      this.term.write("\r\n");
      this.quiet = true;
      await this.start().finally(() => (this.quiet = false));
      if (this.disposed) return;
      // Si lo que falta es la contraseña o aceptar la huella, reintentar solo
      // volvería a preguntar una y otra vez: se espera a que lo pida la persona.
      const why = app.remote.lastError.get(this.conn.id)?.code || "";
      if ((this.state as string) === "open") this.term.write("\x1b[32m[reconectado]\x1b[0m\r\n");
      else if (/secret|auth|hostkey|locked/.test(why)) this.showCut("Para volver hace falta la contraseña o aceptar la huella.");
      else this.autoReconnect(attempt + 1);
    };
    this.tryNow = run;
    show();
    this.reconnectTimer = window.setInterval(() => {
      if (this.state !== "closed") return clearInterval(this.reconnectTimer);
      if (show() <= 0) run();
    }, 250);
  }

  /** Vuelve a abrir en la misma pestaña (reconecta si la sesión SSH se cayó). */
  private restart() {
    if (this.tryNow) return this.tryNow();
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

  /** El comando de la línea del prompt se colorea por partes (al escribir y al pulsar Intro). */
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
    // 2.1: por partes (comando, opciones, rutas, comillas…), no todo amarillo.
    this.term.write(`\x1b7\x1b[${sp.prompt.length + 1}G${colorCommand(sp.command, p)}\x1b8`);
  }

  private onInput(d: string) {
    if (this.state === "closed") {
      if (d.includes("\r")) this.restart();
      return;
    }
    if (!/^\x1b\[[?>\d;]*[cRnIO]$/.test(d)) {
      this.typed = true;
      this.closeDock();
    }
    if (d.includes("\r")) {
      const cmd = this.blocks.mark();
      islaDrop(`error:${this.id}`);
      if (cmd && this.mode !== "tail") this.run = { cmd, t0: Date.now(), at: this.term.registerMarker(0) };
      if (this.watch?.kind === "end" && !this.watch.busy) Object.assign(this.watch, { busy: true, t0: Date.now() });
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

  private send(d: string) {
    if (this.state !== "open") return;
    api.termWrite(this.termId, d).catch(() => {});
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
    // Con el filtro delante no se ve la terminal: nada de lo que se teclee va al equipo.
    if (this.filter.visible) {
      if (e.key === "Escape") {
        e.preventDefault();
        this.closeFind();
      } else if (!["Control", "Shift", "Alt", "Meta", "AltGraph"].includes(e.key)) this.findInput.focus();
      return false;
    }
    // 2.3: con un comando destacado, Esc lo cierra y las flechas pasan a otro.
    if (this.blocks.key(e)) {
      e.preventDefault();
      return false;
    }
    const k = e.key.toLowerCase();
    if (e.ctrlKey && k === "c" && (e.shiftKey || this.term.hasSelection())) {
      // Ctrl+Mayús+C sin nada seleccionado no vacía el portapapeles.
      if (this.term.hasSelection()) writeClip(this.term.getSelection()).catch(() => {});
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
    if ((e.ctrlKey && e.key === "Tab") || (e.ctrlKey && !e.shiftKey && (e.key === "PageDown" || e.key === "PageUp")) || e.key === "F11" || e.key === "F9" || (e.ctrlKey && e.shiftKey && (k === "w" || k === "t" || k === "d" || k === "g"))) return false;
    return true;
  }

  /**
   * Un programa del equipo copia por su cuenta (Claude Code, tmux, vim). Solo
   * desde la pestaña que se está viendo y con Drakode delante: una sesión de
   * fondo no puede cambiar el portapapeles. Un archivo que se sigue, tampoco.
   */
  private async copyFromHost(text: string) {
    if (this.mode === "tail" || this.disposed || this.group?.active !== this || !document.hasFocus()) return;
    const ok = await writeClip(isWin ? text.replace(/\r?\n/g, "\r\n") : text);
    if (ok) toast(`Copiado desde ${this.shortName()}`, "info", 2000);
    else toast("No se pudo copiar al portapapeles. Vuelve a intentarlo.", "error");
  }

  /** Pegar. Con varias líneas pregunta antes: se ejecutarían nada más pegarlas. */
  async paste() {
    const got = await readClip();
    if (got === null) {
      toast("No se pudo leer el portapapeles. Vuelve a intentarlo (Informe de errores guarda el motivo).", "error");
      return;
    }
    if (got) await this.pasteText(got);
  }

  private async pasteText(t: string, always = false) {
    const lines = t.replace(/\r\n/g, "\n").replace(/\n+$/, "").split("\n");
    if (lines.length > 1 && (always || (settings.confirmPaste && this.mode !== "local"))) {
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
    for (let y = buf.cursorY + buf.baseY; y >= Math.max(0, buf.length - 2000); y--) {
      const line = buf.getLine(y)?.translateToString(true) || "";
      const m = /[@:\s]([~/][^\s>$#]*)\s*[>$#]/.exec(line);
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
    items.push({ label: "Filtrar líneas…", action: () => this.openFind(true) });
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
    items.push(this.editorItem());
    items.push({ label: "Guardar la salida en un archivo…", action: () => this.saveOutput() });
    items.push({ label: "Preguntar a la IA (selección o últimas líneas)…", action: () => this.askAI() });
    if (this.logFile) items.push({ label: "Abrir el registro de esta sesión", action: () => app.ws.openLocal(this.logFile, { asText: true }) });
    items.push({ label: "Limpiar la pantalla", action: () => this.term.clear() });
    contextMenu(x, y, items);
  }

  /** 2.1: texto anonimizado con lo seleccionado o las últimas 40 líneas, para una IA. */
  askAI() {
    const sel = this.term.getSelection();
    const b = this.term.buffer.active;
    const lines: string[] = [];
    for (let y = Math.max(0, b.baseY + b.cursorY - 40); y <= b.baseY + b.cursorY; y++) lines.push(b.getLine(y)?.translateToString(true) || "");
    const context = sel || lines.join("\n").replace(/\n{3,}/g, "\n\n");
    import("./aiprompt").then((m) => m.askAI({ what: this.mode === "local" ? "Comandos en PowerShell de Windows" : "Comandos en la terminal SSH", context, conn: this.mode === "ssh" ? this.conn : null }));
  }

  /** 2.1: arriba del clic derecho de la pestaña SSH: archivos y túneles. */
  tabMenuTop(): MenuItem[] {
    if (this.mode !== "ssh") return [];
    return [
      { label: "Abrir en Archivos (SFTP)", action: () => import("./filestab").then((m) => m.openFiles(this.conn.id)) },
      { label: this.conn.tunnels?.length ? `Túneles (${this.conn.tunnels.length})…` : "Túneles…", action: () => import("./tunnelspanel").then((m) => m.openTunnels(this.conn)) },
      { label: "Abrir la web de gestión", action: () => import("./connections").then((m) => m.mgmtWebItem(this.conn).action?.()) },
    ];
  }

  /** 1.5.4: en PowerShell, abrir otra como administrador (ventana aparte, con aviso de Windows). */
  tabMenuExtra(): MenuItem[] {
    if (this.mode !== "local") return [];
    const dir = this.cwd || app.sidebar.localRoot() || "";
    return [{ label: `Abrir ${adminLabel()}`, action: () => import("./adminshell").then((m) => m.powershellAdmin(dir)) }];
  }

  /** Otra pestaña con la misma conexión (otro canal de la misma sesión SSH). */
  duplicate() {
    if (this.mode === "local") return openLocalTerminal(this.cwd, this.admin);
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

  /** 2.3.1: un texto de esta terminal en una pestaña del editor. */
  private openText(text: string, atEnd = false) {
    const now = new Date().toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
    openInEditor(`Salida de ${this.mode === "local" ? "PowerShell" : displayName(this.conn.name)} ${now}`, text, atEnd);
  }

  /** 2.3.1: la salida (o las líneas seleccionadas) al editor. */
  private editorItem(): MenuItem {
    const sel = this.term.getSelection().trimEnd();
    if (sel.includes("\n")) return { label: "Abrir la selección en el editor", action: () => this.openText(sel) };
    return { label: "Abrir la salida en el editor", action: () => this.openText(bufferLines(this.term.buffer.active).map((l) => l.text).join("\n"), true) };
  }

  /** Todo el texto de la terminal a un archivo con la fecha y el nombre del equipo. */
  async saveOutput() {
    const lines = bufferLines(this.term.buffer.active).map((l) => l.text);
    const safe = (this.mode === "local" ? "PowerShell" : this.conn.name).replace(/[\\/:*?"<>|]+/g, "_");
    // 2.5: en la carpeta de su cliente, para verla en su página.
    const dir = await (await import("./material")).clientDir("salidas", this.mode === "local" ? "Este equipo" : (this.conn.group || "").split("/")[0].trim() || this.conn.name);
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
    try {
      // Sobre la conexión como está ahora: esta copia es de cuando se abrió la pestaña.
      const cur = app.remote.conns.find((c) => c.id === this.conn.id) || this.conn;
      const saved = await api.connSave({ ...cur, commands: list });
      this.conn.commands = list;
      const i = app.remote.conns.findIndex((c) => c.id === saved.id);
      if (i >= 0) app.remote.conns[i] = { ...app.remote.conns[i], commands: saved.commands };
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  // ----- pestaña -----

  onShow() {
    islaDrop(`fin:${this.id}`);
    requestAnimationFrame(() => {
      this.onResize();
      if (this.filter.visible) this.findInput.focus();
      else this.term.focus();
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
    islaUncut(this);
    for (const k of ["fin", "error", "pregunta"]) islaDrop(`${k}:${this.id}`);
    unpend(`corte:${this.id}`);
    clearTimeout(this.settleTimer);
    this.disposed = true;
    this.unhost();
    clearTimeout(this.askTimer);
    clearTimeout(this.endTimer);
    this.offSettings();
    clearInterval(this.reconnectTimer);
    clearInterval(this.tunTimer);
    clearTimeout(this.flushTimer);
    clearTimeout(this.bannerTimer);
    clearTimeout(this.liveTimer);
    this.repeats.dispose();
    this.filter.dispose();
    this.steps?.dispose();
    if (this.rec) this.stopRecording(true);
    this.ro.disconnect();
    if (this.termId) {
      live.delete(this.termId);
      api.termClose(this.termId).catch(() => {});
    }
    this.term.dispose();
  }
}

let gpuCache: Promise<{ name: string; basic: boolean }> | null = null;
function gpuInfo() {
  if (!gpuCache) gpuCache = api.gpuInfo().catch(() => ({ name: "", basic: true }));
  return gpuCache;
}

// ----- pantalla completa (F11) -----

const FULL_HINT = "Modo enfoque: acerca el ratón arriba para ver las pestañas. Esc o F11 para salir.";
let hideTimer = 0;
export function isFull() {
  return document.body.classList.contains("term-full");
}

export function setFull(on: boolean) {
  // 2.0: modo enfoque recordado por pestaña.
  const cur = app.ws.active as (import("./tabs").Tab & { focusMode?: boolean }) | null;
  if (cur) cur.focusMode = on;
  if (isFull() === on) return;
  document.body.classList.toggle("term-full", on);
  getCurrentWindow().setFullscreen(on).catch(() => {});
  if (on) {
    document.addEventListener("mousemove", onFullMove);
    document.addEventListener("keydown", onFullKey, true);
    toast(FULL_HINT);
  } else {
    document.removeEventListener("mousemove", onFullMove);
    document.removeEventListener("keydown", onFullKey, true);
    document.body.classList.remove("show-tabs");
    islaUnsay(FULL_HINT);
  }
  document.dispatchEvent(new Event("drakode-view-change"));
  setTimeout(() => app.ws.groups.forEach((g) => (g.active as any)?.onResize?.()), 100);
}

/** 2.0: al cambiar de pestaña, entra o sale del modo enfoque según lo que tenía cada una. */
export function syncFull(t: import("./tabs").Tab) {
  const want = !!(t as { focusMode?: boolean }).focusMode && t instanceof TerminalTab;
  if (want !== isFull()) {
    setFull(want);
    if (!want) (t as { focusMode?: boolean }).focusMode = false;
  }
}

function showTabs() {
  document.body.classList.add("show-tabs");
  clearTimeout(hideTimer);
}
function hideTabsSoon() {
  clearTimeout(hideTimer);
  hideTimer = window.setTimeout(() => {
    if (!document.querySelector(".titlebar:hover, .menu")) document.body.classList.remove("show-tabs");
  }, 600);
}
/** Las pestañas aparecen al acercar el ratón al borde de arriba (6 px). */
function onFullMove(e: MouseEvent) {
  if (e.clientY <= 6) showTabs();
  else if (document.body.classList.contains("show-tabs") && e.clientY > 60) hideTabsSoon();
}
/** Esc sale (salvo si un programa de pantalla completa como vi, less o mc está usando la terminal). */
function onFullKey(e: KeyboardEvent) {
  if (e.key !== "Escape" || e.ctrlKey || e.altKey || e.shiftKey) return;
  const t = app.ws.active;
  if (t instanceof TerminalTab && t.term.buffer.active.type === "alternate" && !document.body.classList.contains("show-tabs")) return;
  if (document.querySelector(".menu, .modal, .qo-scrim, .tr-view:focus, .term-find[style=''] input:focus")) return;
  e.preventDefault();
  e.stopPropagation();
  setFull(false);
}

export async function openTerminal(connId?: string, group?: import("./workspace").Group) {
  if (!connId) {
    const conns = app.remote.sshConns();
    const r = document.querySelector('[aria-label="Nueva terminal"]')?.getBoundingClientRect();
    contextMenu(r ? r.left : 200, r ? r.bottom + 4 : 120, [
      { title: true, label: "Abrir terminal en…" },
      { label: "PowerShell (este equipo)", key: "Ctrl+Alt+T", action: () => openLocalTerminal() },
      { label: adminLabel(), action: () => import("./adminshell").then((m) => m.powershellAdmin(app.sidebar.localRoot() || "")) },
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

export async function openLocalTerminal(cwd = "", admin = false) {
  const t = new TerminalTab({ ...LOCAL_CONN, ...(admin ? { name: "PowerShell (admin)" } : {}) }, "local", "", cwd, admin);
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
