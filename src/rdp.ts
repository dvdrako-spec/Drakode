// Escritorio remoto en una pestaña (1.5), con IronRDP en Rust: sin mstsc.
// La imagen llega por un canal binario (solo los trozos que cambian) y se
// pinta en un <canvas>; ratón y teclado se mandan como códigos de exploración.
import { Channel } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { availableMonitors, getCurrentWindow, PhysicalPosition, PhysicalSize } from "@tauri-apps/api/window";
import { api, Conn, RdpInput } from "./api";
import { app } from "./app";
import { extra, settings, update } from "./settings";
import { I } from "./icons";
import { ask, contextMenu, MenuItem, modal, prompt, toast } from "./ui";
import { clear, errCode, errMsg, h } from "./util";
import { CustomTab, QuickAction, StatusItem } from "./workspace";
import type { SessionRef } from "./tabs";
import { markFailed, markOk } from "./connstate";

interface RdpEvent {
  id: number;
  kind: "connected" | "size" | "closed" | "clipboard" | "cursor";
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

/** Caché LRU de cursores del servidor (evita crear canvas + PNG en cada movimiento). */
const cursorCache = new Map<string, string>();
const MAX_CURSOR_CACHE = 64;

function cachedCursorUrl(text: string, hx: number, hy: number): string | null {
  const key = `${hx}:${hy}:${text}`;
  const hit = cursorCache.get(key);
  if (hit) {
    // refresca orden LRU
    cursorCache.delete(key);
    cursorCache.set(key, hit);
    return hit;
  }
  const m = /^(\d+)x(\d+):(.*)$/.exec(text);
  if (!m) return null;
  const w = Number(m[1]), hh = Number(m[2]);
  if (!w || !hh || w > 256 || hh > 256) return null;
  const bin = atob(m[3]);
  if (bin.length !== w * hh * 4) return null;
  const px = new Uint8ClampedArray(bin.length);
  for (let i = 0; i < bin.length; i++) px[i] = bin.charCodeAt(i);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = hh;
  const g = c.getContext("2d");
  if (!g) return null;
  g.putImageData(new ImageData(px, w, hh), 0, 0);
  const css = `url(${c.toDataURL("image/png")}) ${Math.min(hx, w - 1)} ${Math.min(hy, hh - 1)}, default`;
  if (cursorCache.size >= MAX_CURSOR_CACHE) {
    const first = cursorCache.keys().next().value;
    if (first !== undefined) cursorCache.delete(first);
  }
  cursorCache.set(key, css);
  return css;
}

export class RdpTab extends CustomTab {
  type = "rdp" as const;
  el: HTMLElement;
  canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private host: HTMLElement;
  private overlay: HTMLElement;
  private hud: HTMLElement;
  private hudMeta: HTMLElement;
  private hudDot: HTMLElement;
  private hudTunnel: HTMLElement;
  private hudPinned = false;
  private viewOnly = false;
  private viewBtn!: HTMLElement;
  rdpId = 0;
  phase: Phase = "connecting";
  private ro: ResizeObserver;
  private resizeTimer = 0;
  private reconnectTimer = 0;
  private attempt = 0;
  /** 1.7: arreglos de Bitwarden ya intentados en esta conexión (para no dar vueltas). */
  private bwTries = 0;
  private pending: RdpInput[] = [];
  private flushQueued = false;
  private lastSize = "";
  private userClosed = false;
  private onVisChange: () => void;
  /** Tamaño del escritorio remoto (en píxeles reales). */
  dw = 0;
  dh = 0;

  constructor(public conn: Conn) {
    super();
    this.canvas = h("canvas.rdp-canvas", { tabindex: "0", "aria-label": `Escritorio remoto de ${conn.name}` }) as HTMLCanvasElement;
    this.ctx = this.canvas.getContext("2d", { alpha: false })!;
    this.overlay = h("div.rdp-overlay");
    this.hudDot = h("span.rdp-hud-dot");
    this.hudMeta = h("span.rdp-hud-meta", null, "Conectando…");
    this.hudTunnel = h("span.rdp-hud-badge", { hidden: !conn.via }, "Túnel SSH");
    this.hud = this.buildHud();
    this.host = h("div.rdp-host", null, this.canvas, this.hud, this.overlay);
    this.el = h("div.rdp-tab", null, this.host);
    this.bindInput();
    this.onVisChange = () => {
      if (document.hidden) this.releaseAll();
    };
    document.addEventListener("visibilitychange", this.onVisChange);
    this.ro = new ResizeObserver(() => this.onResize());
    this.ro.observe(this.host);
    rdpTabs.add(this);
    this.connect();
  }

  private setViewOnly(on: boolean) {
    this.viewOnly = on;
    if (on) this.releaseAll();
    this.el.classList.toggle("is-viewonly", on);
    if (this.viewBtn) {
      this.viewBtn.classList.toggle("warn-on", on);
      const lbl = this.viewBtn.querySelector("span");
      if (lbl) lbl.textContent = on ? "Solo lectura" : "Ver";
    }
    if (on) {
      this.hud.classList.add("pinned");
    } else if (!this.hudPinned) {
      this.hud.classList.remove("pinned");
    }
    app.ws.renderStatus();
    toast(on ? "Modo solo lectura activo: clics y teclas bloqueados" : "Control interactivo restaurado", "info", 2200);
  }

  private sendCombo(codes: number[]) {
    if (this.phase !== "open" || !this.rdpId) return;
    if (this.viewOnly) {
      toast("Modo solo lectura activo: desactívalo para enviar teclas", "info", 2200);
      return;
    }
    const evs: RdpInput[] = [
      ...codes.map((code) => ({ t: "key" as const, code, down: true })),
      ...codes.slice().reverse().map((code) => ({ t: "key" as const, code, down: false })),
    ];
    api.rdpInput(this.rdpId, evs).catch((e) => toast(errMsg(e), "error"));
    this.canvas.focus();
  }

  private buildHud(): HTMLElement {
    const btn = (icon: string, tip: string, fn: (b: HTMLElement) => void, label?: string) => {
      const b = h("button.rdp-hud-btn", { type: "button", "data-tip": tip, onclick: (e: MouseEvent) => { e.stopPropagation(); fn(b); } });
      b.innerHTML = icon;
      if (label) b.appendChild(h("span", null, label));
      return b;
    };
    const resBtn = h("button.rdp-hud-btn.rdp-hud-res", {
      type: "button",
      "data-tip": "Cambiar resolución o escala HiDPI",
      onclick: (e: MouseEvent) => {
        e.stopPropagation();
        const r = resBtn.getBoundingClientRect();
        const setRes = (w: number, hh: number) => {
          if (this.phase !== "open" || !this.rdpId) return;
          const sc = settings.rdpHiDpi === false ? 100 : winScale();
          this.lastSize = `${w}x${hh}@${sc}`;
          api.rdpResize(this.rdpId, w, hh, sc).catch((er) => toast(errMsg(er), "error"));
          this.canvas.focus();
        };
        contextMenu(r.left, r.bottom + 6, [
          { title: true, label: "Resolución remota" },
          { label: "Ajustar a la ventana (Auto)", action: () => { this.lastSize = ""; this.onResize(); this.canvas.focus(); } },
          { label: "1920 × 1080 (Full HD)", action: () => setRes(1920, 1080) },
          { label: "1600 × 900", action: () => setRes(1600, 900) },
          { label: "1366 × 768", action: () => setRes(1366, 768) },
          { label: "1280 × 720 (HD)", action: () => setRes(1280, 720) },
          { separator: true, label: "" },
          {
            label: `${settings.rdpHiDpi === false ? "" : "✓ "}Escala HiDPI automática`,
            action: () => {
              update({ rdpHiDpi: settings.rdpHiDpi === false });
              this.lastSize = "";
              this.onResize();
              this.updateHud();
            },
          },
        ]);
      },
    }, this.hudMeta);
    const keysBtn = btn(I.keyboard, "Enviar combinación de teclas", (b) => {
      const r = b.getBoundingClientRect();
      contextMenu(r.left, r.bottom + 6, [
        { title: true, label: "Atajos al equipo remoto" },
        { label: "Ctrl + Alt + Supr", action: () => this.cad() },
        { label: "Ctrl + Mayús + Esc (Admin. tareas)", action: () => this.sendCombo([0x1d, 0x2a, 0x01]) },
        { label: "Win + R (Ejecutar)", action: () => this.sendCombo([0xe05b, 0x13]) },
        { label: "Win + L (Bloquear equipo)", action: () => this.sendCombo([0xe05b, 0x26]) },
        { label: "Alt + Tab", action: () => this.sendCombo([0x38, 0x0f]) },
        { label: "Tecla Windows (Inicio)", action: () => this.sendCombo([0xe05b]) },
      ]);
    }, "Teclas");
    this.viewBtn = btn(I.eye, "Modo solo lectura: bloquea clics y teclado (ideal para producción)", () => {
      this.setViewOnly(!this.viewOnly);
    }, "Ver");
    const pinBtn = btn(I.pin, "Fijar barra superior", () => {
      this.hudPinned = !this.hudPinned;
      this.hud.classList.toggle("pinned", this.hudPinned || this.viewOnly);
      pinBtn.classList.toggle("on", this.hudPinned);
      this.canvas.focus();
    });
    const bar = h("div.rdp-hud-bar", null,
      h("span.rdp-hud-info", null, this.hudDot, h("span.rdp-hud-name", null, this.conn.name), resBtn, this.hudTunnel),
      h("span.rdp-hud-sep"),
      keysBtn,
      this.viewBtn,
      btn(I.copy, "Sincronizar portapapeles ahora", () => {
        if (this.phase === "open" && this.rdpId) {
          api.rdpClipboard(this.rdpId).then(() => toast("Portapapeles sincronizado", "info", 1500)).catch(() => {});
        }
        this.canvas.focus();
      }),
      btn(I.camera, "Capturar escritorio remoto", () => import("./capture").then((m) => m.captureSession(this.conn, { kind: "canvas", canvas: this.canvas }))),
      btn(I.split, "Miniaturas de escritorios remotos", () => showThumbnails()),
      btn(I.refresh, "Reconectar sesión RDP", () => this.reconnectNow()),
      btn(I.focus, "Pantalla completa (F11)", () => this.fullscreen(false)),
      pinBtn,
    );
    return h("div.rdp-hud", null, h("div.rdp-hud-handle"), bar);
  }

  private updateHud() {
    this.hudDot.classList.toggle("ok", this.phase === "open");
    this.hudDot.classList.toggle("busy", this.phase === "connecting");
    const scale = settings.rdpHiDpi === false ? 100 : winScale();
    if (this.phase === "open") {
      this.hudMeta.textContent = this.dw ? `${this.dw}×${this.dh}${scale > 100 ? ` · ${scale}%` : ""}` : "Conectado";
    } else if (this.phase === "connecting") {
      this.hudMeta.textContent = "Conectando…";
    } else {
      this.hudMeta.textContent = "Desconectado";
    }
    this.hudTunnel.hidden = !this.conn.via;
    if (this.conn.via) {
      const ok = this.phase === "open" && app.remote.connected.has(this.conn.via);
      this.hudTunnel.classList.toggle("ok", ok);
    }
  }

  title() {
    return this.conn.name;
  }
  icon() {
    return I.rdp;
  }
  sessionRef(): SessionRef | null {
    return this.conn.temporary ? null : { type: "rdp", connId: this.conn.id, title: this.title() };
  }
  tabConn(): Conn | null {
    return this.conn;
  }
  tunnelInfo() {
    if (!this.conn.via) return null;
    const v = app.remote.conns.find((c) => c.id === this.conn.via);
    const ok = this.phase === "open" && app.remote.connected.has(this.conn.via);
    return { ok, tip: `Por ${v?.name || "el SSH del cliente"} · ${ok ? "conectado" : "sin conexión"}` };
  }
  reconnect() {
    if (this.phase !== "open" && this.phase !== "connecting") this.reconnectNow();
  }
  live() {
    return this.phase === "open";
  }
  where() {
    return `${this.conn.user ? this.conn.user + "@" : ""}${this.conn.host}${this.conn.port && this.conn.port !== 3389 ? ":" + this.conn.port : ""}${this.conn.via ? " · túnel SSH" : ""}`;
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
      { label: `${this.viewOnly ? "✓ " : ""}Modo solo lectura (bloquear entrada)`, action: () => this.setViewOnly(!this.viewOnly) },
      { label: "Ctrl+Alt+Supr", action: () => this.cad() },
      { label: "Pantalla completa", key: "F11", action: () => this.fullscreen(false) },
      { label: "Todos los monitores", action: () => this.fullscreen(true) },
      { label: "Reconectar", action: () => this.reconnectNow() },
    ];
    if (extra("thumbs")) items.push({ label: "Miniaturas de las sesiones", action: () => showThumbnails() });
    items.push({ label: `Detalles: ${this.dw ? `${this.dw} × ${this.dh} · ` : ""}${this.phase === "open" ? "Conectado" : this.phase === "connecting" ? "Conectando…" : "Desconectado"}`, disabled: true, action: () => {} });
    return items;
  }
  color() {
    return this.phase === "open" ? "#7b4bc4" : "#9a9aa0";
  }
  key() {
    return `rdp:${this.conn.id}`;
  }
  status(): StatusItem[] {
    const s: StatusItem[] = [{ text: this.phase === "open" ? "Escritorio remoto conectado" : this.phase === "connecting" ? "Conectando…" : "Desconectado" }];
    if (this.viewOnly) s.push({ text: "Solo lectura" });
    if (this.dw) s.push({ text: `${this.dw} × ${this.dh}` });
    return s;
  }
  onShow() {
    if (this.phase === "open") {
      api.rdpRedraw(this.rdpId).catch(() => {});
      api.rdpClipboard(this.rdpId).catch(() => {});
    }
    setTimeout(() => this.canvas.focus(), 0);
    this.onResize();
  }
  onHide() {
    this.releaseAll();
  }
  dispose() {
    this.userClosed = true;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.resizeTimer);
    document.removeEventListener("visibilitychange", this.onVisChange);
    this.ro.disconnect();
    rdpTabs.delete(this);
    if (this.rdpId) {
      live.delete(this.rdpId);
      early.delete(this.rdpId);
      api.rdpClose(this.rdpId, this.conn.id, true).catch(() => {});
    }
  }

  // ---------- conexión ----------

  /** Tamaño que se pide al servidor: el del hueco de la pestaña, en píxeles reales. */
  private wanted(): { width: number; height: number; scale: number } {
    const dpr = settings.rdpHiDpi === false ? 1 : window.devicePixelRatio || 1;
    const r = this.host.getBoundingClientRect();
    const width = Math.max(640, Math.round(r.width * dpr)) & ~1;
    const height = Math.max(480, Math.round(r.height * dpr));
    return { width, height, scale: settings.rdpHiDpi === false ? 100 : winScale() };
  }

  async connect(password?: string, accept?: string): Promise<void> {
    clearTimeout(this.reconnectTimer);
    this.phase = "connecting";
    this.paint();
    this.showOverlay(this.attempt ? `Reconectando con ${this.conn.name}… (intento ${this.attempt})` : `Conectando con ${this.conn.name}…`);
    if (this.conn.via && !(await app.remote.ensureConnected(this.conn.via))) {
      this.closedOverlay("No se pudo abrir la conexión SSH por la que va el escritorio remoto.");
      return;
    }
    // La pestaña recién creada aún no tiene tamaño: se espera a que se pinte.
    for (let i = 0; i < 10 && this.host.clientWidth < 50; i++) await new Promise((r) => setTimeout(r, 30));
    const ch = new Channel<ArrayBuffer>();
    ch.onmessage = (buf) => this.draw(buf);
    try {
      const id = await api.rdpConnect(this.conn.id, password ?? null, accept ?? null, this.wanted(), ch);
      if (this.userClosed) {
        api.rdpClose(id, this.conn.id, true).catch(() => {});
        return;
      }
      this.rdpId = id;
      live.set(id, this);
      const pending = early.get(id) || [];
      early.delete(id);
      pending.forEach((ev) => this.onEvent(ev));
      this.attempt = 0;
    } catch (e) {
      const code = errCode(e);
      if (code !== "need_secret" && code !== "cert_unknown") markFailed(this.conn.id, errMsg(e));
      if ((code === "need_secret" || code === "auth_failed") && this.conn.secretSource === "bitwarden" && !password && this.bwTries++ < 3) {
        const bw = await import("./bwkey");
        const r = code === "auth_failed" ? await bw.onAuthFailed(this.conn) : await bw.explainAndFix(this.conn);
        if (r === "retry") return this.connect(undefined, accept);
        if (r === "cancel") return this.closedOverlay("Sin contraseña no se puede abrir el escritorio remoto.");
      }
      if (code === "need_secret" || code === "auth_failed") {
        const p = await prompt(`Escritorio remoto · ${this.conn.name}`,
          code === "auth_failed" ? "El equipo no aceptó el usuario o la contraseña. Vuelve a escribirla:" : `Contraseña de ${this.conn.user || "Windows"}`, "",
          { password: true, okLabel: "Conectar" });
        if (p) return this.connect(p, accept);
        return this.closedOverlay("Sin contraseña no se puede abrir el escritorio remoto.");
      }
      if (code === "cert_unknown" || code === "cert_changed") {
        const [fp, old] = errMsg(e).split("|");
        const ok = await askCert(this.conn, fp, old);
        if (ok) return this.connect(password, fp);
        return this.closedOverlay("Conexión cancelada: no se aceptó el certificado del equipo.");
      }
      if (this.attempt) return this.scheduleReconnect(errMsg(e));
      const { unreachable } = await import("./remote");
      if (unreachable(code, errMsg(e))) return this.closedOverlay(`No llega al equipo ${this.conn.host}:${this.conn.port || 3389}. ¿Está conectada la VPN del cliente? ¿Es correcta la IP? (${errMsg(e)})`);
      this.fallbackMstsc(errMsg(e));
    }
  }

  reconnectNow() {
    this.attempt = 0;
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
    this.attempt++;
    this.phase = "closed";
    this.paint();
    this.showOverlay(`Se cortó la conexión (${why}). Reconectando en ${s} s…`, true);
    this.reconnectTimer = window.setTimeout(() => this.connect(), s * 1000);
  }

  onEvent(e: RdpEvent) {
    switch (e.kind) {
      case "connected":
      case "size":
        this.phase = "open";
        this.setDesktop(e.width, e.height);
        this.hideOverlay();
        this.paint();
        if (e.kind === "connected") {
          markOk(this.conn.id);
          api.rdpClipboard(this.rdpId).catch(() => {});
          // Si el hueco cambió mientras se conectaba.
          setTimeout(() => this.onResize(), 300);
        }
        break;
      case "closed":
        live.delete(e.id);
        this.rdpId = 0;
        this.phase = "closed";
        this.paint();
        if (this.userClosed) return;
        if (e.dropped) this.scheduleReconnect(e.text || "sin respuesta");
        else this.closedOverlay(e.text || "La sesión de escritorio remoto se cerró.");
        break;
      case "clipboard":
        toast("Copiado en el equipo remoto: ya puedes pegarlo aquí", "info", 1800);
        break;
      case "cursor":
        this.setCursor(e);
        break;
    }
  }

  private paint() {
    this.updateHud();
    this.group?.renderTabs();
    app.ws.renderStatus();
    app.ws.changed();
  }

  private showOverlay(text: string, withCancel = false) {
    clear(this.overlay);
    this.overlay.append(h("div.rdp-msg", null, h("div.spinner"), h("div", null, text),
      withCancel ? h("button.btn.small", { onclick: () => { clearTimeout(this.reconnectTimer); this.closedOverlay("Reconexión cancelada."); } }, "Cancelar") : null));
    this.overlay.hidden = false;
  }

  private closedOverlay(text: string, extraBtn?: HTMLElement) {
    this.phase = "closed";
    this.paint();
    clear(this.overlay);
    this.overlay.append(h("div.rdp-msg", null, h("div", null, text),
      h("div", { style: { display: "flex", gap: "8px", justifyContent: "center" } },
        h("button.btn.primary.small", { onclick: () => this.reconnectNow() }, "Volver a conectar"), extraBtn || null)));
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
    this.overlay.hidden = true;
  }

  // ---------- imagen ----------

  private setDesktop(w: number, hgt: number) {
    if (!w || !hgt || (w === this.dw && hgt === this.dh)) return;
    const old = this.dw ? this.ctx.getImageData(0, 0, this.dw, this.dh) : null;
    this.dw = w;
    this.dh = hgt;
    this.canvas.width = w;
    this.canvas.height = hgt;
    if (old) this.ctx.putImageData(old, 0, 0);
    this.fitCanvas();
    this.updateHud();
    app.ws.renderStatus();
  }

  /** El lienzo ocupa el hueco manteniendo la proporción (sin deformar). */
  private fitCanvas() {
    if (!this.dw || !this.dh) return;
    const r = this.host.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    const k = Math.min(r.width / this.dw, r.height / this.dh);
    this.canvas.style.width = `${Math.floor(this.dw * k)}px`;
    this.canvas.style.height = `${Math.floor(this.dh * k)}px`;
  }

  private draw(buf: ArrayBuffer) {
    if (buf.byteLength < 12) return;
    const v = new DataView(buf);
    const x = v.getUint16(0, true), y = v.getUint16(2, true), w = v.getUint16(4, true), hh = v.getUint16(6, true);
    const fw = v.getUint16(8, true), fh = v.getUint16(10, true);
    if (!w || !hh || !fw || !fh) return;
    if (fw !== this.dw || fh !== this.dh) this.setDesktop(fw, fh);
    if (buf.byteLength < 12 + w * hh * 4) return;
    const img = new ImageData(new Uint8ClampedArray(buf, 12, w * hh * 4), w, hh);
    this.ctx.putImageData(img, x, y);
  }

  private setCursor(e: RdpEvent) {
    if (e.text === "default") this.canvas.style.cursor = "default";
    else if (e.text === "none") this.canvas.style.cursor = "none";
    else {
      const css = cachedCursorUrl(e.text, e.width, e.height);
      if (css) this.canvas.style.cursor = css;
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
    if (this.phase !== "open" || !this.rdpId || this.viewOnly) return;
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

  private pos(e: MouseEvent): { x: number; y: number } | null {
    const r = this.canvas.getBoundingClientRect();
    if (!r.width || !r.height || !this.dw || !this.dh) return null;
    const x = Math.round(((e.clientX - r.left) / r.width) * this.dw);
    const y = Math.round(((e.clientY - r.top) / r.height) * this.dh);
    return { x: Math.max(0, Math.min(this.dw - 1, x)), y: Math.max(0, Math.min(this.dh - 1, y)) };
  }

  private releaseAll() {
    if (this.phase === "open" && this.rdpId) api.rdpInput(this.rdpId, [{ t: "releaseAll" }]).catch(() => {});
  }

  private bindInput() {
    const c = this.canvas;
    c.addEventListener("pointermove", (e) => {
      const p = this.pos(e);
      if (p) this.send({ t: "move", ...p });
    });
    c.addEventListener("pointerdown", (e) => {
      c.focus();
      try { c.setPointerCapture(e.pointerId); } catch {}
      const p = this.pos(e);
      if (p) this.send({ t: "move", ...p });
      this.send({ t: "button", b: e.button, down: true });
      e.preventDefault();
    });
    c.addEventListener("pointerup", (e) => {
      const p = this.pos(e);
      if (p) this.send({ t: "move", ...p });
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
    if (this.viewOnly) {
      toast("Modo solo lectura activo: desactívalo para enviar Ctrl+Alt+Supr", "info", 2200);
      return;
    }
    await api.rdpCad(this.rdpId).catch((e) => toast(errMsg(e), "error"));
    this.canvas.focus();
  }

  fullscreen(all: boolean) {
    enterFull(this, all);
  }
}

// ---------- certificado ----------

export async function askCert(c: Conn, fp: string, old?: string): Promise<boolean> {
  if (old) {
    return ask(`¡El certificado de «${c.name}» ha cambiado!`,
      `El equipo ${c.host} presenta un certificado distinto del que se aceptó la otra vez.\n\nAntes: ${old}\nAhora: ${fp}\n\nPuede ser normal (se renovó o se reinstaló el equipo) o alguien intentando suplantarlo. Acéptalo solo si sabes por qué ha cambiado.`,
      [{ label: "Cancelar", value: false, primary: true }, { label: "Aceptar el nuevo", value: true, danger: true }], false);
  }
  return ask(`Certificado de «${c.name}»`,
    `Es la primera vez que te conectas a ${c.host} por escritorio remoto. Su certificado no está firmado por una autoridad conocida (lo normal en Windows).\n\nHuella SHA-256:\n${fp}\n\nSi lo aceptas, Drakode lo recordará y avisará si cambia.`,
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
    const capBtn = h("button.icon-btn", { type: "button", title: "Capturar", onclick: (e: MouseEvent) => {
      e.stopPropagation();
      import("./capture").then((m) => m.captureSession(t.conn, { kind: "canvas", canvas: t.canvas }));
    } });
    capBtn.innerHTML = I.camera;
    const recBtn = h("button.icon-btn", { type: "button", title: "Reconectar", onclick: (e: MouseEvent) => {
      e.stopPropagation();
      t.reconnectNow();
    } });
    recBtn.innerHTML = I.refresh;
    const meta = h("div.rdp-thumb-meta", null,
      t.dw ? `${t.dw}×${t.dh}` : t.phase === "connecting" ? "Conectando…" : "Desconectado",
      t.conn.via ? h("span.rdp-thumb-badge", null, "SSH") : null,
    );
    const card = h("div.rdp-thumb", { tabindex: "0", role: "button", onclick: () => { close(); app.ws.activate(t); } },
      c,
      h("div.rdp-thumb-foot", null,
        h("div.rdp-thumb-title", null,
          h("div.rdp-thumb-name", null, h("span.dot", { style: { background: t.phase === "open" ? "var(--ok)" : "var(--muted)" } }), h("span", null, t.conn.name)),
          meta),
        h("div.rdp-thumb-acts", null, capBtn, recBtn),
      ),
    );
    grid.appendChild(card);
    return { t, c };
  });
  const paint = () => {
    for (const { t, c } of items) {
      const g = c.getContext("2d")!;
      g.fillStyle = "#111318";
      g.fillRect(0, 0, c.width, c.height);
      if (t.dw && t.canvas.width) {
        const k = Math.min(c.width / t.dw, c.height / t.dh);
        const w = t.dw * k, hh = t.dh * k;
        g.drawImage(t.canvas, (c.width - w) / 2, (c.height - hh) / 2, w, hh);
      } else {
        g.fillStyle = "#7d828c";
        g.font = "12px system-ui";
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
