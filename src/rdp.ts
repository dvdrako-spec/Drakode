// Escritorio remoto en una pestaña (1.5), con IronRDP en Rust: sin mstsc.
// La imagen llega por un canal binario (solo los trozos que cambian) y se
// pinta en un <canvas>; ratón y teclado se mandan como códigos de exploración.
import { Channel } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { availableMonitors, getCurrentWindow, PhysicalPosition, PhysicalSize } from "@tauri-apps/api/window";
import { api, Conn, RdpInput } from "./api";
import { app } from "./app";
import { dropScene, flyToTab, fxOn, logoMark } from "./effects";
import { CutStrip, cutTitle } from "./cutstrip";
import { kindSvg } from "./conntype";
import { islaCut, islaDrop, islaFlash, islaPut, islaUncut } from "./isla";
import { stripClient } from "./group";
import { displayName } from "./names";
import { extra, settings } from "./settings";
import { I } from "./icons";
import { readClip } from "./clip";
import { ask, MenuItem, modal, toast } from "./ui";
import { clear, errCode, errMsg, h } from "./util";
import { CustomTab, QuickAction, StatusItem } from "./workspace";
import type { SessionRef } from "./tabs";
let bwMod: typeof import("./bwkey") | null = null;
import("./bwkey").then((m) => (bwMod = m));
import { changed as connChanged, markFailed, markOk } from "./connstate";
import { accessHost, askAccess, offerSave, syncOnce } from "./access";
import { FilesBar, pickText, RdpSound } from "./rdpextra";
import { findRoute, hopConn, hopOf, openHop, otherClient } from "./route";

interface RdpEvent {
  id: number;
  kind: "connected" | "size" | "closed" | "clipboard" | "cursor" | "files" | "fetch";
  width: number;
  height: number;
  text: string;
  dropped: boolean;
}

const live = new Map<number, RdpTab>();
/** Eventos que llegan antes de que la pestaña sepa su id (el «connected» sale
 * antes de que rdp_connect responda): se guardan y se entregan al registrarla. */
const early = new Map<number, RdpEvent[]>();
listen<RdpEvent>("rdp", (e) => {
  const t = live.get(e.payload.id);
  if (t) return t.onEvent(e.payload);
  const list = early.get(e.payload.id) || [];
  list.push(e.payload);
  early.set(e.payload.id, list.slice(-20));
  // Los de sesiones que ya no son de nadie no se guardan para siempre.
  if (early.size > 30) early.delete(early.keys().next().value!);
});

/** Todas las pestañas de escritorio remoto abiertas (para las miniaturas). */
export const rdpTabs = new Set<RdpTab>();

/** KeyboardEvent.code → código de exploración (set 1). 0xE0xx = extendido. */
const SC: Record<string, number> = {
  Escape: 0x01, Digit1: 0x02, Digit2: 0x03, Digit3: 0x04, Digit4: 0x05, Digit5: 0x06, Digit6: 0x07, Digit7: 0x08, Digit8: 0x09, Digit9: 0x0a, Digit0: 0x0b,
  Minus: 0x0c, Equal: 0x0d, Backspace: 0x0e, Tab: 0x0f, KeyQ: 0x10, KeyW: 0x11, KeyE: 0x12, KeyR: 0x13, KeyT: 0x14, KeyY: 0x15, KeyU: 0x16, KeyI: 0x17,
  KeyO: 0x18, KeyP: 0x19, BracketLeft: 0x1a, BracketRight: 0x1b, Enter: 0x1c, ControlLeft: 0x1d, KeyA: 0x1e, KeyS: 0x1f, KeyD: 0x20, KeyF: 0x21, KeyG: 0x22,
  KeyH: 0x23, KeyJ: 0x24, KeyK: 0x25, KeyL: 0x26, Semicolon: 0x27, Quote: 0x28, Backquote: 0x29, ShiftLeft: 0x2a, Backslash: 0x2b, KeyZ: 0x2c, KeyX: 0x2d,
  KeyC: 0x2e, KeyV: 0x2f, KeyB: 0x30, KeyN: 0x31, KeyM: 0x32, Comma: 0x33, Period: 0x34, Slash: 0x35, ShiftRight: 0x36, NumpadMultiply: 0x37, AltLeft: 0x38,
  Space: 0x39, CapsLock: 0x3a, F1: 0x3b, F2: 0x3c, F3: 0x3d, F4: 0x3e, F5: 0x3f, F6: 0x40, F7: 0x41, F8: 0x42, F9: 0x43, F10: 0x44, NumLock: 0x45,
  ScrollLock: 0x46, Numpad7: 0x47, Numpad8: 0x48, Numpad9: 0x49, NumpadSubtract: 0x4a, Numpad4: 0x4b, Numpad5: 0x4c, Numpad6: 0x4d, NumpadAdd: 0x4e,
  Numpad1: 0x4f, Numpad2: 0x50, Numpad3: 0x51, Numpad0: 0x52, NumpadDecimal: 0x53, IntlBackslash: 0x56, F11: 0x57, F12: 0x58, IntlRo: 0x73, IntlYen: 0x7d,
  NumpadEnter: 0xe01c, ControlRight: 0xe01d, NumpadDivide: 0xe035, PrintScreen: 0xe037, AltRight: 0xe038, Home: 0xe047, ArrowUp: 0xe048, PageUp: 0xe049,
  ArrowLeft: 0xe04b, ArrowRight: 0xe04d, End: 0xe04f, ArrowDown: 0xe050, PageDown: 0xe051, Insert: 0xe052, Delete: 0xe053, MetaLeft: 0xe05b,
  MetaRight: 0xe05c, ContextMenu: 0xe05d,
};

export function scancode(code: string): number | undefined {
  return SC[code];
}

/** Escala de Windows (%) a partir de la del monitor: 100, 125, 150, 175, 200… */
function winScale(): number {
  const s = Math.round((window.devicePixelRatio || 1) * 4) * 25;
  return Math.max(100, Math.min(500, s));
}

type Phase = "connecting" | "open" | "closed";

export class RdpTab extends CustomTab {
  type = "rdp" as const;
  el: HTMLElement;
  canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private host: HTMLElement;
  private overlay: HTMLElement;
  rdpId = 0;
  phase: Phase = "connecting";
  private ro: ResizeObserver;
  private resizeTimer = 0;
  private reconnectTimer = 0;
  private attempt = 0;
  /** 2.4: ya se ha buscado otro camino en este intento. */
  private rerouted = false;
  private unhost: () => void;
  private sound = new RdpSound();
  private files: FilesBar;
  /** Esta conexión se abrió con sonido. */
  private hears = false;
  private pending: RdpInput[] = [];
  private flushQueued = false;
  private lastSize = "";
  private userClosed = false;
  /** Turno de conexión: si se pide otra mientras tanto, la anterior ya no cuenta. */
  private seq = 0;
  private stableTimer = 0;
  /** Tamaño del escritorio remoto (en píxeles reales). */
  dw = 0;
  dh = 0;

  constructor(public conn: Conn) {
    super();
    this.canvas = h("canvas.rdp-canvas", { tabindex: "0", "aria-label": `Escritorio remoto de ${conn.name}` }) as HTMLCanvasElement;
    this.ctx = this.canvas.getContext("2d", { alpha: false })!;
    this.overlay = h("div.rdp-overlay");
    this.host = h("div.rdp-host", null, this.canvas, this.overlay);
    // 1.6: sin barra de arriba: el escritorio ocupa todo. Los botones van flotando
    // abajo a la derecha (se ven al acercar el ratón) y en el menú ⋯.
    this.el = h("div.rdp-tab", null, this.host);
    this.files = new FilesBar(this.host, (stop) => api.rdpFetch(this.rdpId, this.conn.id, settings.webDownloads || "", stop));
    this.unhost = accessHost(conn.id, { el: this.host, toggle: (on) => { if (on) this.overlay.hidden = true; } });
    this.bindInput();
    this.ro = new ResizeObserver(() => this.onResize());
    this.ro.observe(this.host);
    rdpTabs.add(this);
    this.connect();
  }

  title() {
    return this.conn.name;
  }
  icon() {
    return I.rdp;
  }
  connKindOf() {
    return "rdp" as const;
  }
  preview() {
    if (!this.canvas.width || !this.canvas.height) return null;
    const c = document.createElement("canvas");
    c.className = "tpeek-img";
    c.width = 280;
    c.height = Math.round((280 * this.canvas.height) / this.canvas.width);
    c.getContext("2d")!.drawImage(this.canvas, 0, 0, c.width, c.height);
    return c;
  }
  sessionRef(): SessionRef | null {
    return this.conn.temporary ? null : { type: "rdp", connId: this.conn.id, title: this.title() };
  }
  tabConn(): Conn | null {
    return this.conn;
  }
  tunnelInfo() {
    const v = hopConn(this.conn);
    if (!v) return null;
    const ok = this.phase === "open" && app.remote.connected.has(v.id);
    return { ok, tip: `Por ${v?.name || "el SSH del cliente"} · ${ok ? "conectado" : "sin conexión"}` };
  }
  reconnect() {
    if (this.phase !== "open" && this.phase !== "connecting") this.reconnectNow();
  }
  live() {
    return this.phase === "open";
  }
  connecting() {
    return this.phase === "connecting";
  }
  where() {
    return `${this.conn.user ? this.conn.user + "@" : ""}${this.conn.host}${this.conn.port && this.conn.port !== 3389 ? ":" + this.conn.port : ""}${hopOf(this.conn) ? " · túnel SSH" : ""}`;
  }
  quick(): QuickAction[] {
    return [
      { icon: I.keyboard, label: "Ctrl+Alt+Supr al equipo remoto", run: () => this.cad() },
      { icon: I.refresh, label: "Reconectar", run: () => this.reconnectNow() },
      { icon: I.camera, label: "Captura (solo el escritorio remoto): copia y guarda en Documentos\\Drakode\\capturas", run: () => import("./capture").then((m) => m.captureSession(this.conn, { kind: "canvas", canvas: this.canvas })) },
      { icon: I.focus, label: "Pantalla completa", key: "F11", run: () => this.fullscreen(false) },
    ];
  }
  sessionMenu(): MenuItem[] {
    const items: MenuItem[] = [
      { label: "Ctrl+Alt+Supr", action: () => this.cad() },
      { label: "Pantalla completa", key: "F11", action: () => this.fullscreen(false) },
      { label: "Todos los monitores", action: () => this.fullscreen(true) },
      { label: "Reconectar", action: () => this.reconnectNow() },
      { label: `${this.lowBw ? "✓ " : ""}Poco ancho de banda (reconecta)`, action: () => {
        this.lowBw = !this.lowBw;
        this.reconnectNow();
      } },
      // 2.5
      { label: "Escribir lo copiado como teclado", disabled: this.phase !== "open", items: [
        { label: "En Windows (cualquier teclado)", action: () => this.typeClip() },
        { label: "En una consola, teclado español", action: () => this.typeClip("es") },
        { label: "En una consola, teclado inglés", action: () => this.typeClip("us") },
      ] },
      { label: "Copiar texto de la pantalla…", disabled: this.phase !== "open", action: () => pickText(this.host, this.canvas, () => this.canvas.focus()) },
      { label: `${this.hears && !this.sound.muted ? "✓ " : ""}Oír el equipo remoto${this.hears || this.phase !== "open" ? "" : " (reconecta)"}`, disabled: this.lowBw, action: () => this.toggleSound() },
      // 2.0: si copiar/pegar se queda pillado, se vuelve a ofrecer el portapapeles al servidor.
      { label: "Reiniciar el portapapeles", action: () => {
        if (this.phase !== "open") return;
        api.rdpClipboard(this.rdpId, true).then(() => toast("Portapapeles enviado de nuevo al equipo remoto", "info", 2000)).catch((e) => toast(errMsg(e), "error"));
      } },
    ];
    // 2.1: credenciales de dentro del escritorio remoto (de la guía CONEXIONES).
    if (this.conn.inner?.length && bwMod) items.push({ label: "Credenciales de dentro", items: bwMod.innerMenu(this.conn) });
    if (extra("thumbs")) items.push({ label: "Miniaturas de las sesiones", action: () => showThumbnails() });
    items.push({ label: `Detalles: ${this.dw ? `${this.dw} × ${this.dh} · ` : ""}${this.phase === "open" ? "Conectado" : this.phase === "connecting" ? "Conectando…" : "Desconectado"}`, disabled: true, action: () => {} });
    return items;
  }
  /** 2.5: suena o no en esta sesión (por defecto, lo de Ajustes). */
  private wantSound = settings.rdpSound !== false;
  private toggleSound() {
    if (this.hears) return this.sound.mute(!this.sound.muted);
    this.wantSound = true;
    this.sound.mute(false);
    if (this.phase === "open") this.reconnectNow();
  }
  /** 2.5: teclea lo copiado, para donde no se puede pegar (la entrada de Windows, una consola). */
  private async typeClip(kb?: "es" | "us") {
    const text = ((await readClip()) || "").replace(/[\r\n]+$/, "");
    if (!text) return toast("No hay texto copiado");
    const { typed } = await import("./rdptype");
    const { keys, lost } = typed(text, kb);
    if (keys.length > 500 && !(await ask("Escribir como teclado", `Son ${keys.length} letras: tarda unos ${Math.ceil(keys.length / 250)} s. Mientras tanto no pulses nada en el equipo remoto.`, [{ label: "Cancelar", value: false }, { label: "Escribir", value: true, primary: true }], false))) return;
    const id = this.rdpId;
    this.canvas.focus();
    this.releaseAll();
    for (let i = 0; i < keys.length; i += 8) {
      if (this.rdpId !== id || this.phase !== "open") return;
      try {
        await api.rdpInput(id, keys.slice(i, i + 8).flat());
      } catch {
        return;
      }
      await new Promise((ok) => setTimeout(ok, 30));
    }
    if (lost) toast(`Ese teclado no puede escribir: ${[...new Set(lost)].join(" ")}`, "error", 7000);
  }
  color() {
    return this.phase === "open" ? "#7b4bc4" : "#9a9aa0";
  }
  key() {
    return `rdp:${this.conn.id}`;
  }
  status(): StatusItem[] {
    const s: StatusItem[] = [{ text: this.phase === "open" ? "Escritorio remoto conectado" : this.phase === "connecting" ? "Conectando…" : "Desconectado" }];
    if (this.dw) s.push({ text: `${this.dw} × ${this.dh}` });
    return s;
  }
  onShow() {
    if (this.phase === "open") {
      api.rdpRedraw(this.rdpId).catch(() => {});
      api.rdpClipboard(this.rdpId).catch(() => {});
    }
    // 2.0: mientras se ve, si se copia algo en este equipo (aunque el foco no
    // cambie) se pasa al servidor. Solo mira el contador de Windows (no abre
    // el portapapeles) y lee el texto cuando cambia.
    clearInterval(this.clipTimer);
    api.clipSeq().then((n) => (this.clipSeqSeen = n)).catch(() => {});
    this.clipTimer = window.setInterval(async () => {
      if (this.phase !== "open" || document.hidden) return;
      const n = await api.clipSeq().catch(() => 0);
      if (n && n !== this.clipSeqSeen) {
        this.clipSeqSeen = n;
        api.rdpClipboard(this.rdpId).catch(() => {});
      }
    }, 1000);
    setTimeout(() => this.canvas.focus(), 0);
    this.onResize();
  }
  focus = () => this.canvas.focus();
  onHide() {
    this.releaseAll();
    clearInterval(this.clipTimer);
  }
  private clipTimer = 0;
  private clipSeqSeen = 0;
  dispose() {
    islaUncut(this);
    this.islaEnd();
    if (fullTab === this) exitFull();
    clearInterval(this.clipTimer);
    this.userClosed = true;
    this.sound.stop();
    this.unhost();
    clearTimeout(this.stableTimer);
    clearTimeout(this.resizeTimer);
    this.dropTimers();
    this.ro.disconnect();
    rdpTabs.delete(this);
    if (this.rdpId) {
      live.delete(this.rdpId);
      api.rdpClose(this.rdpId, this.conn.id, true).catch(() => {});
    }
  }

  // ---------- conexión ----------

  /** Tamaño que se pide al servidor: el del hueco de la pestaña, en píxeles reales. */
  /** 2.0: poco ancho de banda en esta sesión (por defecto, lo de Ajustes). */
  lowBw = !!settings.rdpLowBandwidth;
  private wanted(): { width: number; height: number; scale: number; lowBandwidth: boolean; sound: boolean } {
    const dpr = settings.rdpHiDpi === false ? 1 : window.devicePixelRatio || 1;
    const r = this.host.getBoundingClientRect();
    const width = Math.max(640, Math.round(r.width * dpr)) & ~1;
    const height = Math.max(480, Math.round(r.height * dpr));
    // Con poco ancho de banda tampoco se pide la resolución HiDPI (4 veces menos píxeles a 200 %).
    if (this.lowBw) return { width: Math.round(width / dpr) & ~1, height: Math.round(height / dpr), scale: 100, lowBandwidth: true, sound: false };
    return { width, height, scale: settings.rdpHiDpi === false ? 100 : winScale(), lowBandwidth: false, sound: this.wantSound };
  }

  private shortName = () => stripClient(displayName(this.conn.name), displayName((this.conn.group || "").split("/")[0].trim()));
  private t0 = 0;
  /** 2.6: por dónde va la conexión, en la isla. */
  private islaStep(sub: string, ring: number) {
    if (!this.strip) islaPut({ id: `con:${this.id}`, icon: kindSvg("rdp"), tone: "ok", rank: 7, title: `Conectando con ${this.shortName()}`, short: this.shortName(), sub, ring });
  }
  private islaEnd = () => islaDrop(`con:${this.id}`);

  async connect(password?: string, accept?: string): Promise<void> {
    this.dropTimers();
    clearTimeout(this.stableTimer);
    const seq = ++this.seq;
    const stale = () => seq !== this.seq || this.userClosed;
    this.lastSize = "";
    this.phase = "connecting";
    this.paint();
    if (this.strip) {
      this.strip.say("Volviendo a conectar…", -1);
      islaCut(this, kindSvg("rdp"), this.shortName(), "Volviendo a conectar", ["Ver", () => app.ws.activate(this)]);
    }
    else this.showOverlay(this.attempt ? `Reconectando con ${this.conn.name}… (intento ${this.attempt})` : `Conectando con ${this.conn.name}…`);
    this.t0 = performance.now();
    this.islaStep("Buscando el equipo", 0.2);
    // 2.4: por dónde se llega (directo o por el SSH del cliente).
    const way = await openHop(this.conn);
    if (stale()) return;
    if (way.why) {
      // Reconectando solo: el SSH del cliente también puede tardar en volver.
      if (this.attempt && !/secret|auth|hostkey|locked/.test(way.code)) return this.scheduleReconnect(way.why);
      markFailed(this.conn.id, way.why);
      this.closedOverlay(way.why, ...this.waysOut());
      return;
    }
    // La pestaña recién creada aún no tiene tamaño: se espera a que se pinte.
    for (let i = 0; i < 10 && this.host.clientWidth < 50; i++) await new Promise((r) => setTimeout(r, 30));
    if (stale()) return;
    this.islaStep("Abriendo el escritorio", 0.6);
    const ch = new Channel<ArrayBuffer>();
    ch.onmessage = (buf) => {
      if (!stale()) this.draw(buf);
    };
    const snd = new Channel<ArrayBuffer>();
    snd.onmessage = (buf) => {
      if (!stale()) this.sound.play(buf);
    };
    try {
      const want = this.wanted();
      const id = await api.rdpConnect(this.conn.id, password ?? null, accept ?? null, want, ch, snd);
      if (!stale()) this.hears = want.sound;
      if (stale()) {
        api.rdpClose(id, this.conn.id, this.userClosed).catch(() => {});
        early.delete(id);
        return;
      }
      this.rdpId = id;
      live.set(id, this);
      const pending = early.get(id) || [];
      early.delete(id);
      pending.forEach((ev) => this.onEvent(ev));
      // Solo cuenta como «ha vuelto» si aguanta: si se cae al momento, las
      // esperas siguen creciendo en vez de reintentar cada 2 s sin fin.
      this.stableTimer = window.setTimeout(() => (this.attempt = 0), 30_000);
    } catch (e) {
      if (stale()) return;
      this.islaEnd();
      const code = errCode(e);
      if (code !== "need_secret" && code !== "cert_unknown") markFailed(this.conn.id, errMsg(e));
      if (code === "need_secret" || code === "auth_failed") {
        const again = code === "auth_failed" && !password && (await syncOnce(this.conn));
        if (stale()) return;
        if (again) return this.connect(undefined, accept);
        const a = await askAccess(this.conn, code === "auth_failed");
        if (stale()) return;
        if (a) return this.connect(a === "retry" ? undefined : a.password, accept);
        return this.closedOverlay("Sin contraseña no se puede abrir el escritorio remoto.");
      }
      if (code === "cert_unknown" || code === "cert_changed") {
        const [fp, old, other] = errMsg(e).split("|");
        const ok = await askCert(this.conn, fp, old, other);
        if (stale()) return;
        if (ok) return this.connect(password, fp);
        return this.closedOverlay("Conexión cancelada: no se aceptó el certificado del equipo.");
      }
      if (this.attempt) return this.scheduleReconnect(errMsg(e));
      const { unreachable } = await import("./remote");
      if (unreachable(code, errMsg(e))) {
        if (!this.rerouted) {
          this.rerouted = true;
          const other = await findRoute(this.conn, true);
          if (stale()) return;
          if (other) return this.connect(password, accept);
        }
        return this.closedOverlay(`No llega al equipo ${this.conn.host}:${this.conn.port || 3389}. ¿Está conectada la VPN del cliente? ¿Es correcta la IP? (${errMsg(e)})`, ...this.waysOut());
      }
      this.fallbackMstsc(errMsg(e));
    }
  }

  private waysOut = () => [this.waitBtn()];
  /** 2.4: esperar a que el equipo responda y entonces entrar. */
  private waitBtn(): HTMLElement {
    return h("button.btn.small", { onclick: async () => {
      const w = await import("./waitfor");
      w.waitFor(this.conn, () => {
        if (this.userClosed) return w.openAgain(this.conn);
        app.ws.activate(this);
        this.reconnectNow();
      });
      this.closedOverlay("Esperando a que responda. Se conectará en cuanto lo haga.");
    } }, "Conectar cuando responda");
  }

  reconnectNow() {
    this.dropStrip();
    this.attempt = 0;
    this.rerouted = false;
    if (this.rdpId) {
      live.delete(this.rdpId);
      api.rdpClose(this.rdpId, this.conn.id, false).catch(() => {});
      this.rdpId = 0;
    }
    this.connect();
  }

  /** Reconexión automática con esperas crecientes (como la terminal). */
  private scheduleReconnect(why: string) {
    const waits = [2, 5, 10, 20, 30, 60];
    if (this.userClosed || !settings.autoReconnect || this.attempt >= 8) {
      this.closedOverlay(why);
      return;
    }
    const s = waits[Math.min(this.attempt, waits.length - 1)];
    const first = this.justCut;
    this.justCut = false;
    this.attempt++;
    this.phase = "closed";
    this.paint();
    if (first || this.strip) {
      this.showCut(s, why, first);
      return;
    }
    this.showOverlay(`No responde (${why}). Se vuelve a probar en ${s} s…`, true);
    this.reconnectTimer = window.setTimeout(() => this.connect(), s * 1000);
  }

  /** 2.5: la franja del corte: lo último que se veía sigue detrás, apagado. */
  private strip: CutStrip | null = null;
  private stripTimer = 0;
  private showCut(secs: number, why: string, first: boolean) {
    if (!this.strip) {
      this.strip = new CutStrip(cutTitle(this.shortName(), this.cutAt), { onNow: () => { this.dropTimers(); this.connect(); }, onClose: () => app.ws.closeTab(this) });
      this.strip.el.title = why;
      this.host.append(this.strip.el);
      this.host.classList.add("is-cut");
    }
    this.overlay.hidden = true;
    if (first && this.group?.active === this) dropScene(this.host, true);
    const end = Date.now() + secs * 1000;
    const show = () => {
      const ms = Math.max(0, end - Date.now());
      this.strip?.say(`Se vuelve a probar en ${Math.ceil(ms / 1000)} s.`, ms / (secs * 1000));
      islaCut(this, kindSvg("rdp"), this.shortName(), `Se vuelve a probar en ${Math.ceil(ms / 1000)} s`, ["Ahora", () => { this.dropTimers(); this.connect(); }]);
    };
    show();
    this.dropTimers();
    this.stripTimer = window.setInterval(show, 250);
    this.reconnectTimer = window.setTimeout(() => { this.dropTimers(); this.connect(); }, secs * 1000);
  }
  private dropTimers() {
    clearInterval(this.stripTimer);
    clearTimeout(this.reconnectTimer);
  }
  private dropStrip() {
    this.dropTimers();
    this.strip?.el.remove();
    this.strip = null;
    this.host.classList.remove("is-cut");
  }

  onEvent(e: RdpEvent) {
    switch (e.kind) {
      case "connected":
      case "size": {
        this.phase = "open";
        this.setDesktop(e.width, e.height);
        const back = this.cut;
        this.cut = false;
        this.paint();
        // 2.3.1: el escritorio ya se ve; el logo vuela por encima a su pestaña.
        if (e.kind === "connected" && this.group?.active === this) flyToTab(this.overlay.querySelector(".fx-mark svg"), this.id);
        this.hideOverlay();
        if (e.kind === "connected") {
          // Tras escribir la contraseña el teclado se quedaba sin dueño: lo que se
          // tecleaba no llegaba al equipo hasta hacer clic en su pantalla.
          if (this.group?.active === this && app.ws.active === this && (document.activeElement === document.body || !document.activeElement)) this.canvas.focus();
          this.islaEnd();
          islaUncut(this, this.shortName());
          if (!back) islaFlash({ icon: I.check, tone: "ok", title: `${this.shortName()}, dentro`, sub: `${((performance.now() - this.t0) / 1000).toFixed(1).replace(".", ",")} s` });
          markOk(this.conn.id);
          offerSave(this.conn);
          api.rdpClipboard(this.rdpId).catch(() => {});
          // Si el hueco cambió mientras se conectaba.
          setTimeout(() => this.onResize(), 300);
        }
        break;
      }
      case "closed":
        live.delete(e.id);
        clearTimeout(this.stableTimer);
        this.rdpId = 0;
        this.files.hide();
        this.sound.stop();
        this.phase = "closed";
        this.cut = this.justCut = !!e.dropped && !this.userClosed;
        if (this.cut) this.cutAt = Date.now();
        this.paint();
        if (this.userClosed) return;
        if (e.dropped) this.scheduleReconnect(e.text || "sin respuesta");
        else this.closedOverlay(e.text || "La sesión de escritorio remoto se cerró.");
        break;
      case "clipboard":
        toast(e.text === "image" ? "Imagen copiada en el equipo remoto: ya puedes pegarla aquí" : "Copiado en el equipo remoto: ya puedes pegarlo aquí", "info", 1800);
        break;
      case "files":
        this.files.offered(JSON.parse(e.text));
        break;
      case "fetch":
        this.files.progress(JSON.parse(e.text));
        break;
      case "cursor":
        this.setCursor(e);
        break;
    }
  }

  /** 2.0: cierre por inactividad: corta la sesión y deja la pestaña para reconectar. */
  idleClose() {
    if (!this.rdpId || this.phase !== "open") return;
    this.userClosed = true;
    const id = this.rdpId;
    live.delete(id);
    this.rdpId = 0;
    this.phase = "closed";
    api.rdpClose(id, this.conn.id, true).catch(() => {});
    this.userClosed = false;
    this.closedOverlay("Sesión cerrada por inactividad. Pulsa Reconectar para volver.");
    this.paint();
  }

  private cut = false;
  private cutAt = 0;
  downAt() {
    return this.cut ? this.cutAt : 0;
  }
  /** Se acaba de cortar: el logo se deshace una vez, no en cada reintento. */
  private justCut = false;
  isCut() {
    return this.cut;
  }

  private paint() {
    this.group?.renderTabs();
    app.ws.renderStatus();
    app.ws.changed();
    connChanged();
  }

  private showOverlay(text: string, withCancel = false) {
    this.dropStrip();
    clear(this.overlay);
    this.overlay.append(h("div.rdp-msg", null, fxOn() ? logoMark("draw") : h("div.spinner"), h("div", null, text),
      withCancel ? h("button.btn.small", { onclick: () => { clearTimeout(this.reconnectTimer); this.closedOverlay("Reconexión cancelada."); } }, "Cancelar") : null));
    this.overlay.hidden = false;
  }

  private closedOverlay(text: string, ...extra: HTMLElement[]) {
    this.islaEnd();
    islaUncut(this);
    this.phase = "closed";
    this.dropStrip();
    this.paint();
    clear(this.overlay);
    this.overlay.append(h("div.rdp-msg", null, h("div", null, text),
      h("div", { style: { display: "flex", gap: "8px", justifyContent: "center", flexWrap: "wrap" } },
        h(`button.btn.small${extra.some((x) => x.classList.contains("primary")) ? "" : ".primary"}`, { onclick: () => this.reconnectNow() }, "Volver a conectar"), ...extra)));
    this.overlay.hidden = false;
  }

  /**
   * 1.8: el escritorio integrado no pudo (TLS, protocolo, servidor raro…):
   * se dice por qué y se abre mstsc EN GRANDE por el mismo camino (túnel).
   */
  private async fallbackMstsc(why: string) {
    const btn = h("button.btn.small", { onclick: () => this.launchMstsc() }, "Abrir con mstsc");
    const auto = settings.rdpFallback !== false && !(window as unknown as { __drakodeTest?: boolean }).__drakodeTest;
    this.closedOverlay(auto ? `El escritorio integrado falló: ${why}. Se abre con el Escritorio remoto de Windows (mstsc)…` : `El escritorio integrado falló: ${why}`, btn);
    if (auto) {
      toast(`Escritorio integrado: ${why}. Abriendo mstsc…`, "info", 5000);
      await this.launchMstsc();
    }
  }

  private async launchMstsc() {
    try {
      await (await import("./connections")).openMstsc(this.conn);
    } catch (err) {
      toast(errMsg(err), "error");
    }
  }

  /** Prueba automática (1.5.2): el aviso que se ve encima (error o «Conectando…»). */
  message(): string {
    return this.overlay.hidden ? "" : (this.overlay.textContent || "").replace("Volver a conectar", "").trim();
  }

  private hideOverlay() {
    this.dropStrip();
    this.overlay.hidden = true;
  }

  // ---------- imagen ----------

  private setDesktop(w: number, hgt: number) {
    if (w === this.dw && hgt === this.dh) return;
    const old = this.dw ? this.ctx.getImageData(0, 0, this.dw, this.dh) : null;
    this.dw = w;
    this.dh = hgt;
    this.canvas.width = w;
    this.canvas.height = hgt;
    if (old) this.ctx.putImageData(old, 0, 0);
    this.fitCanvas();
    app.ws.renderStatus();
  }

  /** El lienzo ocupa el hueco manteniendo la proporción (sin deformar). */
  private fitCanvas() {
    if (!this.dw) return;
    const r = this.host.getBoundingClientRect();
    const k = Math.min(r.width / this.dw, r.height / this.dh);
    this.canvas.style.width = `${Math.floor(this.dw * k)}px`;
    this.canvas.style.height = `${Math.floor(this.dh * k)}px`;
    // Centrado puede caer a medio píxel y se ve todo borroso: se lleva al entero.
    const px = (free: number) => (Math.round((free / 2) * devicePixelRatio) / devicePixelRatio - free / 2).toFixed(3);
    this.canvas.style.translate = `${px(r.width - Math.floor(this.dw * k))}px ${px(r.height - Math.floor(this.dh * k))}px`;
  }

  private draw(buf: ArrayBuffer) {
    if (buf.byteLength < 12) return;
    const v = new DataView(buf);
    const x = v.getUint16(0, true), y = v.getUint16(2, true), w = v.getUint16(4, true), hh = v.getUint16(6, true);
    const fw = v.getUint16(8, true), fh = v.getUint16(10, true);
    if (fw !== this.dw || fh !== this.dh) this.setDesktop(fw, fh);
    if (buf.byteLength < 12 + w * hh * 4) return;
    const img = new ImageData(new Uint8ClampedArray(buf, 12, w * hh * 4), w, hh);
    this.ctx.putImageData(img, x, y);
  }

  private setCursor(e: RdpEvent) {
    if (e.text === "default") this.canvas.style.cursor = "default";
    else if (e.text === "none") this.canvas.style.cursor = "none";
    else {
      const m = /^(\d+)x(\d+):(.*)$/.exec(e.text);
      if (!m) return;
      const w = Number(m[1]), hh = Number(m[2]);
      const bin = atob(m[3]);
      const px = new Uint8ClampedArray(bin.length);
      for (let i = 0; i < bin.length; i++) px[i] = bin.charCodeAt(i);
      const c = document.createElement("canvas");
      c.width = w;
      c.height = hh;
      c.getContext("2d")!.putImageData(new ImageData(px, w, hh), 0, 0);
      this.canvas.style.cursor = `url(${c.toDataURL("image/png")}) ${Math.min(e.width, w - 1)} ${Math.min(e.height, hh - 1)}, default`;
    }
  }

  onResize() {
    this.fitCanvas();
    clearTimeout(this.resizeTimer);
    // Resolución dinámica: se pide la nueva cuando se deja de redimensionar.
    this.resizeTimer = window.setTimeout(() => {
      if (this.phase !== "open" || !this.rdpId || !this.el.isConnected || this.host.clientWidth < 50) return;
      const w = this.wanted();
      const k = `${w.width}x${w.height}@${w.scale}`;
      if (k === this.lastSize || (w.width === this.dw && w.height === this.dh)) return;
      this.lastSize = k;
      api.rdpResize(this.rdpId, w.width, w.height, w.scale).catch(() => {});
    }, 400);
  }

  // ---------- ratón y teclado ----------

  private send(ev: RdpInput) {
    if (this.phase !== "open" || !this.rdpId) return;
    // Los movimientos seguidos se juntan en uno.
    const last = this.pending[this.pending.length - 1];
    if (ev.t === "move" && last?.t === "move") this.pending[this.pending.length - 1] = ev;
    else this.pending.push(ev);
    if (!this.flushQueued) {
      this.flushQueued = true;
      requestAnimationFrame(() => {
        this.flushQueued = false;
        const evs = this.pending;
        this.pending = [];
        if (evs.length && this.rdpId) api.rdpInput(this.rdpId, evs).catch(() => {});
      });
    }
  }

  private pos(e: MouseEvent): { x: number; y: number } {
    const r = this.canvas.getBoundingClientRect();
    const x = Math.round(((e.clientX - r.left) / r.width) * this.dw);
    const y = Math.round(((e.clientY - r.top) / r.height) * this.dh);
    return { x: Math.max(0, Math.min(this.dw - 1, x)), y: Math.max(0, Math.min(this.dh - 1, y)) };
  }

  private releaseAll() {
    // Con lo que estuviera esperando: una tecla mandada después se quedaría pulsada.
    const evs = this.pending;
    this.pending = [];
    if (this.phase === "open" && this.rdpId) api.rdpInput(this.rdpId, [...evs, { t: "releaseAll" }]).catch(() => {});
  }

  private bindInput() {
    const c = this.canvas;
    c.addEventListener("pointermove", (e) => this.send({ t: "move", ...this.pos(e) }));
    c.addEventListener("pointerdown", (e) => {
      c.focus();
      c.setPointerCapture(e.pointerId);
      this.send({ t: "move", ...this.pos(e) });
      this.send({ t: "button", b: e.button, down: true });
      e.preventDefault();
    });
    c.addEventListener("pointerup", (e) => {
      this.send({ t: "move", ...this.pos(e) });
      this.send({ t: "button", b: e.button, down: false });
      e.preventDefault();
    });
    c.addEventListener("pointercancel", () => this.releaseAll());
    c.addEventListener("contextmenu", (e) => e.preventDefault());
    c.addEventListener("wheel", (e) => {
      e.preventDefault();
      const vertical = Math.abs(e.deltaY) >= Math.abs(e.deltaX);
      const d = vertical ? e.deltaY : e.deltaX;
      if (!d) return;
      // Una «muesca» de rueda son 120 unidades; arriba es positivo.
      const units = Math.max(-480, Math.min(480, Math.round((e.deltaMode === 1 ? d * 40 : d) * -1.2)));
      this.send({ t: "wheel", vertical, units: vertical ? units : -units });
    }, { passive: false });
    c.addEventListener("keydown", (e) => this.onKey(e, true));
    c.addEventListener("keyup", (e) => this.onKey(e, false));
    c.addEventListener("blur", () => this.releaseAll());
    c.addEventListener("focus", () => {
      if (this.phase === "open") api.rdpClipboard(this.rdpId).catch(() => {});
    });
  }

  private onKey(e: KeyboardEvent, down: boolean) {
    // (Ctrl+Tab, Ctrl+Mayús+W y F11 los atiende Drakode antes: commands.ts.)
    e.preventDefault();
    e.stopPropagation();
    const sc = scancode(e.code);
    if (sc !== undefined) this.send({ t: "key", code: sc, down });
    else if (e.key.length === 1) this.send({ t: "unicode", ch: e.key, down });
  }

  async cad() {
    if (this.phase !== "open") return;
    await api.rdpCad(this.rdpId).catch((e) => toast(errMsg(e), "error"));
    this.canvas.focus();
  }

  fullscreen(all: boolean) {
    enterFull(this, all);
  }
}

// ---------- certificado ----------

export async function askCert(c: Conn, fp: string, old = "", other = ""): Promise<boolean> {
  const hint = other ? `${otherClient(other)}\n\n` : "";
  if (old) {
    return ask(`¡El certificado de «${c.name}» ha cambiado!`,
      `${hint}El equipo ${c.host} presenta un certificado distinto del que se aceptó la otra vez.\n\nAntes: ${old}\nAhora: ${fp}\n\nPuede ser normal (se renovó o se reinstaló el equipo) o alguien intentando suplantarlo. Acéptalo solo si sabes por qué ha cambiado.`,
      [{ label: "Cancelar", value: false, primary: true }, { label: "Aceptar el nuevo", value: true, danger: true }], false);
  }
  return ask(`Certificado de «${c.name}»`,
    `${hint}Es la primera vez que te conectas a ${c.host} por escritorio remoto. Su certificado no está firmado por una autoridad conocida (lo normal en Windows).\n\nHuella SHA-256:\n${fp}\n\nSi lo aceptas, Drakode lo recordará y avisará si cambia.`,
    [{ label: "Cancelar", value: false }, { label: "Aceptar y recordar", value: true, primary: true }], false);
}

// ---------- pantalla completa / varios monitores ----------

let fullTab: RdpTab | null = null;
let saved: { pos: PhysicalPosition; size: PhysicalSize; max: boolean } | null = null;
let exitBtn: HTMLElement | null = null;

export function isRdpFull() {
  return !!fullTab;
}

/** En «Todos los monitores» la ventana se estira a mano, no va en pantalla completa. */
export function isRdpSpanning() {
  return !!fullTab && !!saved;
}

async function enterFull(t: RdpTab, all: boolean) {
  if (fullTab) await exitFull();
  const w = getCurrentWindow();
  fullTab = t;
  document.body.classList.add("term-full", "rdp-full");
  exitBtn = h("button.rdp-exit", { onclick: () => exitFull(), "data-tip": "Salir de pantalla completa (F11)" }, "Salir de pantalla completa");
  document.body.appendChild(exitBtn);
  try {
    if (all) {
      const mons = await availableMonitors();
      if (mons.length < 2) {
        toast("Solo hay un monitor: se usa pantalla completa normal");
        await w.setFullscreen(true);
      } else {
        saved = { pos: await w.outerPosition(), size: await w.outerSize(), max: await w.isMaximized() };
        // Rectángulo que cubre todos los monitores (como «mstsc /span»).
        const x0 = Math.min(...mons.map((m) => m.position.x));
        const y0 = Math.min(...mons.map((m) => m.position.y));
        const x1 = Math.max(...mons.map((m) => m.position.x + m.size.width));
        const y1 = Math.max(...mons.map((m) => m.position.y + m.size.height));
        if (saved.max) await w.unmaximize();
        await w.setPosition(new PhysicalPosition(x0, y0));
        await w.setSize(new PhysicalSize(x1 - x0, y1 - y0));
        toast(`Escritorio remoto en ${mons.length} monitores (${x1 - x0} × ${y1 - y0}). F11 para salir.`);
      }
    } else {
      await w.setFullscreen(true);
    }
  } catch (e) {
    toast(errMsg(e), "error");
  }
  setTimeout(() => {
    t.onResize();
    t.canvas.focus();
  }, 250);
}

export async function exitFull() {
  if (!fullTab) return;
  const t = fullTab;
  fullTab = null;
  document.body.classList.remove("term-full", "rdp-full");
  exitBtn?.remove();
  exitBtn = null;
  const w = getCurrentWindow();
  try {
    if (saved) {
      await w.setPosition(saved.pos);
      await w.setSize(saved.size);
      if (saved.max) await w.maximize();
      saved = null;
    } else await w.setFullscreen(false);
  } catch {
    /* sin permiso o ventana cerrada */
  }
  setTimeout(() => t.onResize(), 250);
}

// ---------- miniaturas ----------

export function showThumbnails() {
  const tabs = [...rdpTabs];
  if (!tabs.length) return toast("No hay ningún escritorio remoto abierto");
  const grid = h("div.rdp-thumbs");
  const items = tabs.map((t) => {
    const c = h("canvas.rdp-thumb-img", { width: 320, height: 200 }) as HTMLCanvasElement;
    const card = h("button.rdp-thumb", { onclick: () => { close(); app.ws.activate(t); } }, c,
      h("div.rdp-thumb-name", null, h("span.dot", { style: { background: t.phase === "open" ? "var(--ok)" : "var(--muted)" } }), t.conn.name));
    grid.appendChild(card);
    return { t, c };
  });
  const paint = () => {
    for (const { t, c } of items) {
      const g = c.getContext("2d")!;
      g.fillStyle = "#1c1c1e";
      g.fillRect(0, 0, c.width, c.height);
      if (t.dw && t.canvas.width) {
        const k = Math.min(c.width / t.dw, c.height / t.dh);
        const w = t.dw * k, hh = t.dh * k;
        g.drawImage(t.canvas, (c.width - w) / 2, (c.height - hh) / 2, w, hh);
      } else {
        g.fillStyle = "#8e8e93";
        g.font = "13px system-ui";
        g.textAlign = "center";
        g.fillText(t.phase === "connecting" ? "Conectando…" : "Desconectado", c.width / 2, c.height / 2);
      }
    }
  };
  paint();
  const timer = window.setInterval(paint, 1000);
  const d = h("div.dialog.wide", null, h("h2", null, `Escritorios remotos abiertos (${tabs.length})`), grid,
    h("div.buttons", null, h("span.grow"), h("button.btn", { onclick: () => close() }, "Cerrar")));
  const closeModal = modal(d, () => close());
  function close() {
    clearInterval(timer);
    closeModal();
  }
}

// ---------- abrir ----------

export function openRdp(c: Conn) {
  const existing = app.ws.find(`rdp:${c.id}`);
  if (existing) return app.ws.activate(existing);
  app.ws.addTab(new RdpTab(c));
}
