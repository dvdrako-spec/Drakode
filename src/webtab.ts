// Web en una pestaña (1.5): un navegador dentro de Drakode, por el SSH del
// cliente si hace falta, con cookies separadas por cliente, certificados
// autofirmados recordados, descargas y capturas en la carpeta del cliente,
// aviso si la web deja de responder y entrada con el usuario guardado.
import { realConn as realConnSync } from "./anon";
import { listen } from "@tauri-apps/api/event";
import { api, Conn } from "./api";
import { app } from "./app";
import { I } from "./icons";
import { extra, settings } from "./settings";
import { P } from "./presentstate";
import { hhmm } from "./connstate";
import { displayName } from "./names";
import { CutStrip } from "./cutstrip";
import { shootWeb } from "./shots";
import { ask, isDialogOpen, toast } from "./ui";
import { errCode, errMsg, h, svg } from "./util";
import { CustomTab, StatusItem } from "./workspace";
import type { SessionRef } from "./tabs";
import { keepWindowMode } from "./winrescue";
import { accessHost, askAccess, offerSave } from "./access";
import { wayOut } from "./mv";
import { destOf, direct, findRoute, hopOf, openHop } from "./route";

interface WebEvent {
  label: string;
  kind: "nav" | "title" | "loaded" | "cert" | "download" | "fullscreen" | "external";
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
  if (early.size > 30) early.delete(early.keys().next().value!);
});

// Mientras hay un diálogo abierto, el navegador (nativo, siempre encima) se aparta.
document.addEventListener("drakode-overlay", () => live.forEach((t) => t.syncVisible()));

const PING_EVERY = 30_000;

function destUrl(url: string): { host: string; port: number } | null {
  try {
    const u = new URL(url);
    return { host: u.hostname.replace(/^\[|\]$/g, ""), port: Number(u.port) || (u.protocol === "http:" ? 80 : 443) };
  } catch {
    return null;
  }
}

const certChecked = new Set<string>();

export class WebTab extends CustomTab {
  type = "web" as const;
  el: HTMLElement;
  private slot: HTMLElement;
  private addr: HTMLInputElement;
  private banner: HTMLElement;
  private dot: HTMLElement;
  label = "";
  url: string;
  private pageTitle = "";
  private client = "";
  private downloads = "";
  private shown = false;
  private visibleNow = false;
  private ro: ResizeObserver;
  private pingTimer = 0;
  private fails = 0;
  private downSince = 0;
  private closed = false;
  private unhost: () => void;
  /** 2.4: se está pidiendo el acceso en la pestaña (la web se aparta). */
  private asking = false;

  /** `via`: SSH por el que sale (web de un equipo SSH); sin él, el de la conexión. */
  constructor(public conn: Conn, url?: string, public via?: string) {
    super();
    // 2.1: en modo demo la conexión enseñada es ficticia: se abre la dirección de verdad.
    const rc = realConnSync(conn);
    this.url = url || rc.url || `https://${rc.host}`;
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
    this.el = h("div.web-tab", null,
      h("div.term-bar.web-bar", null,
        ib(I.back, "Atrás", () => this.nav("back")),
        ib(I.forward, "Adelante", () => this.nav("forward")),
        ib(I.refresh, "Volver a cargar", () => this.nav("reload")),
        this.dot,
        this.addr,
        conn.user ? btn("Entrar", `Rellena el usuario «${conn.user}» y la contraseña en la página y entra`, () => this.login()) : null,
        ib(I.camera, "Captura (solo la web): copia y guarda en Documentos\\Drakode\\capturas\\cliente", () => this.capture()),
        btn("Descargas", "Abre la carpeta de descargas de este cliente", () => this.openDownloads()),
        !extra("f12") ? null : btn("F12", "Herramientas de desarrollador (también con F12 dentro de la página)", () => this.label && api.webDevtools(this.label).catch((e) => toast(errMsg(e), "error")))),
      this.banner,
      this.slot);
    this.unhost = accessHost(conn.id, { el: this.slot, toggle: (on) => {
      this.asking = on;
      this.syncVisible();
    } });
    this.ro = new ResizeObserver(() => this.place());
    this.ro.observe(this.slot);
    window.addEventListener("resize", this.onWinResize);
    this.open();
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
  connKindOf() {
    return "web" as const;
  }
  preview() {
    const d = document.createElement("div");
    d.className = "tpeek-web";
    const u = document.createElement("div");
    u.textContent = this.addr.value || this.url;
    d.append(u);
    return d;
  }
  sessionRef(): SessionRef | null {
    return this.conn.temporary ? null : { type: "web", connId: this.conn.id, url: this.addr.value || this.url, via: this.via, title: this.title() };
  }
  tabConn(): Conn | null {
    return this.conn;
  }
  tunnelInfo() {
    const via = this.via || hopOf(this.conn);
    if (!via) return null;
    const v = app.remote.conns.find((c) => c.id === via);
    const ok = !this.downSince && app.remote.connected.has(via);
    return { ok, tip: `Por ${v?.name || "el SSH del cliente"} · ${ok ? "conectado" : "sin conexión"}` };
  }
  reconnect() {
    if (this.label) this.nav("reload");
    else this.open();
  }
  live() {
    return !!this.label && !this.downSince;
  }
  downAt() {
    return this.downSince;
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
      { label: "Descargas de este cliente", action: () => this.openDownloads() },
    ];
    if (this.conn.user) items.push({ label: `Entrar como ${this.conn.user}`, action: () => this.login() });
    items.push({ label: "Entrar con otro usuario…", action: () => this.login(true) });
    items.push({ label: "Captura de la página", action: () => this.capture() });
    if (extra("f12")) items.push({ label: "Herramientas de desarrollador (F12)", action: () => { if (this.label) api.webDevtools(this.label).catch((e) => toast(errMsg(e), "error")); } });
    return items;
  }
  status(): StatusItem[] {
    const s: StatusItem[] = [{ text: this.client ? `Cliente: ${this.client}` : "Web" }];
    if (this.via || hopOf(this.conn)) s.push({ text: "Por el túnel SSH del cliente" });
    if (this.downSince) s.push({ text: "No responde" });
    return s;
  }
  onShow() {
    this.shown = true;
    this.syncVisible();
    this.place();
    // Un retrato cuando ya ha cargado, para la vista general y Ctrl+Tab.
    clearTimeout(this.shotTimer);
    this.shotTimer = window.setTimeout(() => { if (this.shown && this.visibleNow) shootWeb(this); }, 5000);
  }
  private shotTimer = 0;
  onHide() {
    this.shown = false;
    clearTimeout(this.shotTimer);
    this.syncVisible();
  }
  dispose() {
    this.closed = true;
    this.unhost();
    this.ro.disconnect();
    window.removeEventListener("resize", this.onWinResize);
    clearInterval(this.pingTimer);
    clearTimeout(this.shotTimer);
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

  private opening = false;
  private async open() {
    if (this.opening || this.label || this.closed) return;
    this.opening = true;
    try {
      await this.openNow();
    } finally {
      this.opening = false;
    }
  }

  /** No se ha podido abrir: el motivo y un botón para volver a probar. */
  private failed(why: string) {
    this.slot.replaceChildren(h("div.side-note", null, why, " ", h("button.btn.small", { onclick: () => this.open() }, "Reintentar"),
      h("button.btn.small", { onclick: async () => {
        const w = await import("./waitfor");
        w.waitFor(this.conn, () => {
          if (this.closed) return w.openAgain(this.conn);
          app.ws.activate(this);
          this.open();
        });
        this.slot.replaceChildren(h("div.side-note", null, "Esperando a que responda. Se abrirá en cuanto lo haga."));
      } }, "Abrir cuando responda"), ...(this.via ? [] : wayOut(this.conn, () => this.open()))));
  }

  private async openNow() {
    this.slot.replaceChildren(h("div.side-note", null, "Abriendo…"));
    // 2.4: por dónde se llega (directo, por el SSH del cliente o por la máquina virtual).
    const dest = destUrl(this.url);
    let way = await openHop(this.conn, this.via || "", dest || undefined);
    if (this.closed) return;
    // En directo no contesta: otro camino, si lo hay (si no, que lo diga el navegador).
    if (!way.hop && destOf(this.conn).host === dest?.host && !(await direct(this.conn)) && (await findRoute(this.conn, true))) way = await openHop(this.conn, "", dest);
    if (this.closed) return;
    if (way.why) {
      this.failed(way.why);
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
      clearInterval(this.pingTimer);
      this.pingTimer = window.setInterval(() => this.ping(), PING_EVERY);
    } catch (e) {
      this.failed(errMsg(e));
    }
  }

  private frozen = false;
  private covered = false;
  /** Enseña el navegador solo si la pestaña se ve y no hay un diálogo encima. */
  syncVisible() {
    if (!this.label) return;
    // 2.3: con foco, lupa, lápiz o telón encima se deja una foto de la web y se aparta.
    if (P.cover && !this.frozen && this.shown && this.visibleNow) {
      this.frozen = true;
      const label = this.label;
      const late = new Promise<string>((r) => setTimeout(() => r(""), 1500));
      Promise.race([api.sessionCapture(label, null), late]).catch(() => "").then((png) => {
        if (P.cover && png) {
          this.slot.style.background = `url(data:image/png;base64,${png}) 0 0 / 100% 100% no-repeat`;
        }
        this.covered = P.cover;
        this.syncVisible();
      });
      return;
    }
    if (!P.cover && this.frozen) {
      this.frozen = this.covered = false;
      this.slot.style.background = "";
    }
    const want = this.shown && this.el.isConnected && !isDialogOpen() && !this.covered && !this.asking;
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
        if (e.kind === "loaded") this.checkCertDays(e.text);
        break;
      case "title":
        this.pageTitle = e.text.trim().slice(0, 60);
        this.group?.renderTabs();
        break;
      case "cert":
        this.askCert(e.text, ...(e.extra.split("|") as [string, string, string, string]));
        break;
      case "external":
        toast(`La web abre un programa de Windows (${e.text.split(":")[0]}): se ha pasado a Windows.`, "info", 6000);
        break;
      case "download":
        if (e.ok) toast(`Descargado en ${e.text}`, "info", 6000);
        else toast(`No se pudo descargar ${e.extra}`, "error");
        break;
    }
  }

  /** 2.1: aviso discreto (una vez por equipo y sesión) si el certificado caduca en menos de 30 días. */
  private async checkCertDays(url: string) {
    let key = "";
    try {
      const u = new URL(url);
      if (u.protocol !== "https:") return;
      key = u.host;
    } catch {
      return;
    }
    if (certChecked.has(key)) return;
    certChecked.add(key);
    const days = await api.webCertDays(url).catch(() => null);
    if (days === null || days >= 30) return;
    this.dot.style.background = "var(--warn)";
    this.dot.title = days < 0 ? "El certificado ha caducado" : `El certificado caduca en ${days} días`;
    const name = this.conn.name || key;
    toast(days < 0 ? `El certificado de ${name} caducó hace ${-days} días.` : days === 0 ? `El certificado de ${name} caduca hoy.` : `El certificado de ${name} caduca en ${days} días.`, "info", 7000);
  }

  private async askCert(host: string, fp: string, old: string, uri = "", target = "") {
    const ok = old
      ? await ask(`¡El certificado de ${host} ha cambiado!`,
        `La web presenta un certificado distinto del que se aceptó la otra vez.\n\nAntes: ${old}\nAhora: ${fp}\n\nPuede ser normal (se renovó o se reinstaló el equipo) o alguien intentando suplantarlo. Acéptalo solo si sabes por qué ha cambiado.`,
        [{ label: "Cancelar", value: false, primary: true }, { label: "Aceptar el nuevo", value: true, danger: true }], false)
      : await ask(`Certificado de ${host}`,
        `La web usa un certificado propio (autofirmado), lo normal en equipos como el SBC o la consola de MX-ONE.\n\nHuella SHA-256:\n${fp}\n\nSi lo aceptas, Drakode lo recordará para este equipo y avisará si cambia.`,
        [{ label: "Cancelar", value: false }, { label: "Aceptar y recordar", value: true, primary: true }], false);
    // 2.0: sigue a la página que se cortó (no recarga el login) y en la ventanita donde ocurrió.
    if (ok && this.label) await api.webCertAccept(this.label, host, fp, uri || null, target || null).catch((e) => toast(errMsg(e), "error"));
  }

  /** Rellena usuario y contraseña en la página. `other`: pedirlos aunque haya unos guardados. */
  private async login(other = false) {
    if (!this.label) return;
    let user = this.conn.user;
    if (!other) {
      try {
        await api.webLogin(this.label, user, null);
        return;
      } catch (e) {
        if (errCode(e) !== "need_secret") return toast(errMsg(e), "error");
      }
    }
    const a = await askAccess(this.conn, false, other ? "Se escriben en la página y no se guardan sin preguntarte." : "");
    if (!a || !this.label) return;
    if (a !== "retry") user = a.user;
    try {
      await api.webLogin(this.label, user, a === "retry" ? null : a.password);
      // La página no dice si ha entrado: se pregunta un poco después.
      setTimeout(() => { if (!this.closed) offerSave(this.conn, false); }, 5000);
    } catch (e) {
      toast(errMsg(e), "error");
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
      const strip = new CutStrip(`${displayName(this.conn.name)} no responde desde las ${hhmm(this.downSince)}`, {
        onNow: async () => {
          strip.say("Probando…", -1);
          await this.ping();
          if (this.downSince) strip.say(`Sigue sin responder. Se comprueba cada ${PING_EVERY / 1000} s.`);
        },
        onClose: () => app.ws.closeTab(this),
      });
      strip.say(`Se comprueba cada ${PING_EVERY / 1000} s.`);
      this.banner.className = "term-banner web-banner has-strip";
      this.banner.replaceChildren(strip.el);
      this.banner.hidden = false;
      // La franja ya lo dice si se está viendo.
      if (this.group?.active !== this) toast(`La web de ${this.conn.name} no responde`, "error", 6000);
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
    if (existing.label) {
      if (url) api.webNav(existing.label, "go", url).catch(() => {});
    } else {
      if (url) existing.url = url;
      existing.reconnect();
    }
    return;
  }
  app.ws.addTab(new WebTab(c, url, via));
}
