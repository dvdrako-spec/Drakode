// Web en una pestaña (1.5): un navegador dentro de Drakode, por el SSH del
// cliente si hace falta, con cookies separadas por cliente, certificados
// autofirmados recordados, descargas y capturas en la carpeta del cliente,
// aviso si la web deja de responder y entrada con el usuario guardado.
import { listen } from "@tauri-apps/api/event";
import { api, Conn } from "./api";
import { app } from "./app";
import { I } from "./icons";
import { extra, settings } from "./settings";
import { ask, contextMenu, isDialogOpen, prompt, toast } from "./ui";
import { errCode, errMsg, h, svg } from "./util";
import { CustomTab, StatusItem } from "./workspace";
import type { SessionRef } from "./tabs";
import { keepWindowMode } from "./winrescue";

interface WebEvent {
  label: string;
  kind: "nav" | "title" | "loaded" | "cert" | "download" | "fullscreen";
  text: string;
  extra: string;
  ok: boolean;
}

const live = new Map<string, WebTab>();
/** Eventos que llegan antes de que web_open responda: se entregan al registrar la pestaña. */
const early = new Map<string, WebEvent[]>();
listen<WebEvent>("web", (e) => {
  // 1.6.2: la página pidió (o dejó) pantalla completa. Tauri lo aplica a toda la
  // ventana; aquí se devuelve la ventana a su modo y la página llena solo su pestaña.
  if (e.payload.kind === "fullscreen") {
    keepWindowMode();
    if (e.payload.ok) toast("La página está en pantalla completa dentro de su pestaña. Esc para salir.", "info", 4000);
    return;
  }
  const t = live.get(e.payload.label);
  if (t) return t.onEvent(e.payload);
  const list = early.get(e.payload.label) || [];
  list.push(e.payload);
  early.set(e.payload.label, list.slice(-20));
});

// Mientras hay un diálogo abierto, el navegador (nativo, siempre encima) se aparta.
document.addEventListener("drakode-overlay", () => live.forEach((t) => t.syncVisible()));

const PING_EVERY = 30_000;

export class WebTab extends CustomTab {
  type = "web" as const;
  el: HTMLElement;
  private slot: HTMLElement;
  private addr: HTMLInputElement;
  private banner: HTMLElement;
  private dot: HTMLElement;
  private reloadBtn: HTMLElement;
  label = "";
  url: string;
  private pageTitle = "";
  private client = "";
  private downloads = "";
  private shown = false;
  private visibleNow = false;
  private ro: ResizeObserver;
  private pingTimer = 0;
  private reloadTimer = 0;
  private reloadSec = 0;
  private fails = 0;
  private downSince = 0;
  private closed = false;

  /** `via`: SSH por el que sale (web de un equipo SSH); sin él, el de la conexión. */
  constructor(public conn: Conn, url?: string, public via?: string) {
    super();
    this.url = url || conn.url || `https://${conn.host}`;
    this.addr = h("input.input.web-addr", { value: this.url, spellcheck: false, "aria-label": "Dirección" }) as HTMLInputElement;
    this.addr.addEventListener("keydown", (e) => {
      if (e.key === "Enter") this.nav("go", this.addr.value.trim());
    });
    this.addr.addEventListener("focus", () => this.addr.select());
    const ib = (icon: string, tip: string, fn: () => void) => h("button.icon-btn", { onclick: fn, "aria-label": tip, "data-tip": tip }, svg(icon));
    this.dot = h("span.dot");
    this.banner = h("div.term-banner.web-banner", { hidden: true });
    this.slot = h("div.web-slot", null, h("div.side-note", null, "Abriendo…"));
    const btn = (label: string, tip: string, fn: () => void) => h("button.btn.small", { onclick: fn, "data-tip": tip }, label);
    this.reloadBtn = h("button.btn.small.web-auto", {
      "data-tip": "Auto-recarga periódica (ideal para consolas MX-ONE/SBC o dashboards)",
      onclick: () => this.openReloadMenu(),
    }, svg(I.clock), h("span", null, "Auto"));
    this.el = h("div.web-tab", null,
      h("div.term-bar.web-bar", null,
        ib(I.back, "Atrás", () => this.nav("back")),
        ib(I.forward, "Adelante", () => this.nav("forward")),
        ib(I.refresh, "Volver a cargar", () => this.nav("reload")),
        this.dot,
        this.addr,
        conn.user ? btn("Entrar", `Rellena el usuario «${conn.user}» y la contraseña en la página y entra`, () => this.login()) : null,
        conn.secretSource === "bitwarden" && conn.secretRef ? btn("2FA", "Copia el código TOTP (2FA) desde Bitwarden", () => import("./bwkey").then((m) => m.copyTotp(conn))) : null,
        this.reloadBtn,
        ib(I.camera, "Captura (solo la web): copia y guarda en Documentos\\Drakode\\capturas\\cliente", () => this.capture()),
        btn("Descargas", "Abre la carpeta de descargas de este cliente", () => this.openDownloads()),
        !extra("f12") ? null : btn("F12", "Herramientas de desarrollador (también con F12 dentro de la página)", () => this.label && api.webDevtools(this.label).catch((e) => toast(errMsg(e), "error")))),
      this.banner,
      this.slot);
    this.ro = new ResizeObserver(() => this.place());
    this.ro.observe(this.slot);
    window.addEventListener("resize", this.onWinResize);
    this.open();
  }

  private setAutoReload(sec: number) {
    clearInterval(this.reloadTimer);
    this.reloadTimer = 0;
    this.reloadSec = sec;
    const lbl = this.reloadBtn.querySelector("span");
    if (lbl) lbl.textContent = sec ? (sec >= 60 ? `${sec / 60}m` : `${sec}s`) : "Auto";
    this.reloadBtn.classList.toggle("on", sec > 0);
    if (sec > 0) {
      this.reloadTimer = window.setInterval(() => {
        if (!document.hidden && this.label && this.shown) this.nav("reload");
      }, sec * 1000);
      toast(`Auto-recarga activada cada ${sec >= 60 ? `${sec / 60} min` : `${sec} s`}`, "info", 2200);
    } else {
      toast("Auto-recarga desactivada", "info", 1800);
    }
    app.ws.renderStatus();
  }

  private openReloadMenu() {
    const r = this.reloadBtn.getBoundingClientRect();
    const opts = [
      { sec: 0, label: "Desactivada" },
      { sec: 30, label: "Cada 30 segundos" },
      { sec: 60, label: "Cada 1 minuto" },
      { sec: 300, label: "Cada 5 minutos" },
    ];
    contextMenu(r.left, r.bottom + 4, [
      { title: true, label: "Auto-recarga de la página" },
      ...opts.map((o) => ({
        label: `${this.reloadSec === o.sec ? "✓ " : ""}${o.label}`,
        action: () => this.setAutoReload(o.sec),
      })),
    ]);
  }

  title() {
    return this.pageTitle ? `${this.pageTitle}` : `Web · ${this.conn.name}`;
  }
  subtitle() {
    return this.conn.name;
  }
  color() {
    return this.downSince ? "#c4302b" : "#0a7d6e";
  }
  key() {
    return `web:${this.conn.id}:${this.via || ""}`;
  }
  icon() {
    return I.web;
  }
  sessionRef(): SessionRef | null {
    return this.conn.temporary ? null : { type: "web", connId: this.conn.id, url: this.addr.value || this.url, via: this.via, title: this.title() };
  }
  tabConn(): Conn | null {
    return this.conn;
  }
  tunnelInfo() {
    const via = this.via || this.conn.via;
    if (!via) return null;
    const v = app.remote.conns.find((c) => c.id === via);
    const ok = !this.downSince && app.remote.connected.has(via);
    return { ok, tip: `Por ${v?.name || "el SSH del cliente"} · ${ok ? "conectado" : "sin conexión"}` };
  }
  reconnect() {
    this.nav("reload");
  }
  live() {
    return !!this.label && !this.downSince;
  }
  where() {
    try {
      return new URL(this.addr.value || this.url).host;
    } catch {
      return this.url;
    }
  }
  sessionMenu() {
    const items = [
      { label: "Volver a cargar", action: () => this.nav("reload") },
      { label: this.reloadSec ? `Desactivar auto-recarga (${this.reloadSec >= 60 ? `${this.reloadSec / 60}m` : `${this.reloadSec}s`})` : "Auto-recarga cada 1 min", action: () => this.setAutoReload(this.reloadSec ? 0 : 60) },
      { label: "Descargas de este cliente", action: () => this.openDownloads() },
    ];
    if (this.conn.user) items.push({ label: `Entrar como ${this.conn.user}`, action: () => this.login() });
    if (this.conn.secretSource === "bitwarden" && this.conn.secretRef) items.push({ label: "Copiar código 2FA (TOTP)", action: () => import("./bwkey").then((m) => m.copyTotp(this.conn)) });
    items.push({ label: "Captura de la página", action: () => this.capture() });
    if (extra("f12")) items.push({ label: "Herramientas de desarrollador (F12)", action: () => { if (this.label) api.webDevtools(this.label).catch((e) => toast(errMsg(e), "error")); } });
    return items;
  }
  status(): StatusItem[] {
    const s: StatusItem[] = [{ text: this.client ? `Cliente: ${this.client}` : "Web" }];
    if (this.conn.via || this.via) s.push({ text: "Por el túnel SSH del cliente" });
    if (this.reloadSec) s.push({ text: `Auto-recarga: ${this.reloadSec >= 60 ? `${this.reloadSec / 60}m` : `${this.reloadSec}s`}` });
    if (this.downSince) s.push({ text: "No responde" });
    return s;
  }
  onShow() {
    this.shown = true;
    this.syncVisible();
    this.place();
  }
  onHide() {
    this.shown = false;
    this.syncVisible();
  }
  dispose() {
    this.closed = true;
    this.ro.disconnect();
    window.removeEventListener("resize", this.onWinResize);
    clearInterval(this.pingTimer);
    clearInterval(this.reloadTimer);
    if (this.label) {
      live.delete(this.label);
      api.webClose(this.label).catch(() => {});
    }
  }

  private onWinResize = () => this.place();

  private rect() {
    const r = this.slot.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  }

  private async open() {
    const viaId = this.via || this.conn.via;
    if (viaId && !(await app.remote.ensureConnected(viaId))) {
      this.slot.replaceChildren(h("div.side-note", null, "No se pudo abrir la conexión SSH por la que va esta web."));
      return;
    }
    // Esperar a que la pestaña tenga sitio en pantalla.
    for (let i = 0; i < 10 && this.slot.clientWidth < 50; i++) await new Promise((r) => setTimeout(r, 30));
    try {
      const r = this.rect();
      const o = await api.webOpen(this.conn.id, this.via ?? null, this.url, settings.webDownloads || "", r, extra("f12"));
      if (this.closed) {
        api.webClose(o.label).catch(() => {});
        return;
      }
      this.label = o.label;
      this.client = o.client;
      this.downloads = o.downloads;
      live.set(o.label, this);
      const pending = early.get(o.label) || [];
      early.delete(o.label);
      pending.forEach((ev) => this.onEvent(ev));
      this.slot.replaceChildren();
      this.visibleNow = true;
      this.syncVisible();
      this.place();
      app.ws.renderStatus();
      this.pingTimer = window.setInterval(() => this.ping(), PING_EVERY);
    } catch (e) {
      this.slot.replaceChildren(h("div.side-note", null, errMsg(e)));
    }
  }

  /** Enseña el navegador solo si la pestaña se ve y no hay un diálogo encima. */
  syncVisible() {
    if (!this.label) return;
    const want = this.shown && this.el.isConnected && !isDialogOpen();
    if (want === this.visibleNow) return;
    this.visibleNow = want;
    api.webVisible(this.label, want).catch(() => {});
    if (want) this.place();
  }

  private place() {
    if (!this.label || !this.el.isConnected || !this.shown) return;
    const r = this.rect();
    if (r.width < 2 || r.height < 2) return;
    api.webBounds(this.label, r).catch(() => {});
  }

  private nav(action: "back" | "forward" | "reload" | "go", url?: string) {
    if (!this.label) return;
    api.webNav(this.label, action, url).catch((e) => toast(errMsg(e), "error"));
  }

  onEvent(e: WebEvent) {
    switch (e.kind) {
      case "nav":
      case "loaded":
        this.url = e.text;
        if (document.activeElement !== this.addr) this.addr.value = e.text;
        this.dot.style.background = /^https:/.test(e.text) ? "var(--ok)" : "var(--muted)";
        break;
      case "title":
        this.pageTitle = e.text.trim().slice(0, 60);
        this.group?.renderTabs();
        break;
      case "cert":
        this.askCert(e.text, ...(e.extra.split("|") as [string, string]));
        break;
      case "download":
        if (e.ok) toast(`Descargado en ${e.text}`, "info", 6000);
        else toast(`No se pudo descargar ${e.extra}`, "error");
        break;
    }
  }

  private async askCert(host: string, fp: string, old: string) {
    const ok = old
      ? await ask(`¡El certificado de ${host} ha cambiado!`,
        `La web presenta un certificado distinto del que se aceptó la otra vez.\n\nAntes: ${old}\nAhora: ${fp}\n\nPuede ser normal (se renovó o se reinstaló el equipo) o alguien intentando suplantarlo. Acéptalo solo si sabes por qué ha cambiado.`,
        [{ label: "Cancelar", value: false, primary: true }, { label: "Aceptar el nuevo", value: true, danger: true }], false)
      : await ask(`Certificado de ${host}`,
        `La web usa un certificado propio (autofirmado), lo normal en equipos como el SBC o la consola de MX-ONE.\n\nHuella SHA-256:\n${fp}\n\nSi lo aceptas, Drakode lo recordará para este equipo y avisará si cambia.`,
        [{ label: "Cancelar", value: false }, { label: "Aceptar y recordar", value: true, primary: true }], false);
    if (ok && this.label) await api.webCertAccept(this.label, host, fp).catch((e) => toast(errMsg(e), "error"));
  }

  private async login() {
    if (!this.label) return;
    try {
      await api.webLogin(this.label, this.conn.user, null);
    } catch (e) {
      if (errCode(e) !== "need_secret") return toast(errMsg(e), "error");
      const p = await prompt(`Entrar en la web de ${this.conn.name}`, `Contraseña de «${this.conn.user}» en la web (se recuerda mientras Drakode esté abierto; no se guarda en disco)`, "", { password: true, okLabel: "Entrar" });
      if (!p) return;
      await api.webLogin(this.label, this.conn.user, p).catch((e2) => toast(errMsg(e2), "error"));
    }
  }

  /** 1.8: la misma captura que terminal y escritorio (portapapeles + Documentos\Drakode\capturas\CLIENTE). */
  private async capture() {
    if (!this.label) return;
    const label = this.label;
    (await import("./capture")).captureSession(this.conn, { kind: "web", label });
  }

  private async openDownloads() {
    if (!this.downloads) return;
    await api.createDir(this.downloads).catch(() => {});
    api.openWithSystem(this.downloads).catch((e) => toast(errMsg(e), "error"));
  }

  /** Aviso si la web deja de responder (dos fallos seguidos) y cuando vuelve. */
  private async ping() {
    // 1.8: con Drakode minimizado no se comprueba (menos consumo).
    if (!this.label || !/^https?:/.test(this.url) || document.hidden) return;
    const ok = await api.webPing(this.conn.id, this.via ?? null, this.url).catch(() => false);
    if (ok) {
      if (this.downSince) toast(`La web de ${this.conn.name} vuelve a responder`);
      this.fails = 0;
      this.downSince = 0;
      this.banner.hidden = true;
    } else if (++this.fails === 2) {
      this.downSince = Date.now();
      const t = new Date().toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
      this.banner.textContent = `La web de ${this.conn.name} no responde desde las ${t}. Se sigue comprobando cada 30 s.`;
      this.banner.hidden = false;
      toast(`La web de ${this.conn.name} no responde`, "error", 6000);
      this.place();
    }
    this.group?.renderTabs();
    app.ws.renderStatus();
  }
}

/** Abre la web de una conexión en una pestaña de Drakode. */
export function openWebTab(c: Conn, url?: string, via?: string) {
  const key = `web:${c.id}:${via || ""}`;
  const existing = app.ws.find(key) as WebTab | undefined;
  if (existing) {
    app.ws.activate(existing);
    if (url && existing.label) api.webNav(existing.label, "go", url).catch(() => {});
    return;
  }
  app.ws.addTab(new WebTab(c, url, via));
}
