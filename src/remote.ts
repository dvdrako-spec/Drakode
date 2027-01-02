// Archivos remotos: conexiones SFTP, dos paneles tipo WinSCP y cola de transferencias.
import { migas } from "./migas";
import { writeClip } from "./clip";
import { setTransferFrac } from "./transferprog";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api, Conn, emptyConn, Entry, Progress, SshHost, TransferReq } from "./api";
import { app } from "./app";
import { setMode } from "./chrome";
import { I } from "./icons";
import { islaFlash } from "./isla";
import { noteAway, updateAway } from "./away";
import { pend, unpend } from "./pending";
import { extra, settings, update } from "./settings";
import { ask, confirm, contextMenu, iconButton, MenuItem, modal, prompt, toast } from "./ui";
import { fileIcon, folderIcon } from "./fileicon";
import { displayName } from "./names";
import { hasWildcards, nameFilter } from "./namefilter";
import { endTask, setTask } from "./tasks";
import { markFailed, markOk } from "./connstate";
import { askAccess, offerSave, syncOnce } from "./access";
import { findRoute, hopOf, loadRoutes, retireMachine, whyNot, otherClient } from "./route";
import { askSudo, baseId, canAdmin, denied, isAdmin, openFileAdmin, openFolderAdmin } from "./admin";
import { basename, clear, dirname, errCode, errMsg, fmtDate, fmtSize, h, joinLocal, joinRemote, remoteParent, svg } from "./util";

interface PaneState {
  side: "local" | "remote";
  path: string;
  entries: Entry[];
  sel: Set<string>;
  anchor: string;
  el: HTMLElement;
  list: HTMLElement;
  pathInput: HTMLInputElement;
  crumbs: HTMLElement;
  filterInput: HTMLInputElement;
  /** Filtro por nombre (en minúsculas). */
  filter: string;
  /** Firma de lo leído (para no repintar si no cambió nada). */
  sig: string;
  /** Turno de lectura: una respuesta lenta no pisa a la carpeta que se pidió después. */
  gen: number;
  /** Última carpeta que se leyó bien y de qué conexión ("" = este equipo). */
  okPath: string;
  okConn: string | null;
  /** Lo que está pintado (para no perder el desplazamiento al refrescar). */
  shown: string;
}

function samePath(a: string, b: string): boolean {
  const n = (x: string) => x.replace(/[\\/]+$/, "").toLowerCase();
  return !!a && !!b && n(a) === n(b);
}

const THUMB_RE = /\.(png|jpe?g|gif|bmp|webp|svg|ico)$/i;
const THUMB_MAX = 1536 * 1024;

/** Carga perezosa: llama a `load` cuando el elemento entra en pantalla, con un máximo a la vez. */
function lazyLoader(max: number) {
  const jobs = new WeakMap<Element, () => Promise<void>>();
  const queue: (() => Promise<void>)[] = [];
  let running = 0;
  const pump = () => {
    while (running < max && queue.length) {
      const job = queue.shift()!;
      running++;
      job().catch(() => {}).finally(() => { running--; pump(); });
    }
  };
  const io = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      const job = jobs.get(en.target);
      io.unobserve(en.target);
      jobs.delete(en.target);
      if (job) queue.push(job);
    }
    pump();
  }, { rootMargin: "200px" });
  return { observe(el: Element, load: () => Promise<void>) { jobs.set(el, load); io.observe(el); } };
}

/** Comillas de shell. */
function q(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** 0755 → rwxr-xr-x */
function rwx(mode: number, dir: boolean): string {
  const t = "rwxrwxrwx";
  let r = dir ? "d" : "-";
  for (let i = 0; i < 9; i++) r += mode & (1 << (8 - i)) ? t[i] : "-";
  return r;
}

/** 1.7: el equipo no responde o rechaza la conexión (no es la contraseña): VPN o IP. */
export function unreachable(code: string, msg: string): boolean {
  if (code === "timeout") return true;
  if (code !== "connect" && code !== "error") return false;
  return /timed out|refused|unreachable|no route|10060|10061|10065|10051|tiempo de espera|rechaz|inaccesible|sin respuesta|no se pudo conectar con/i.test(msg);
}

export class RemoteView {
  el: HTMLElement;
  toolbarEl: HTMLElement;
  private panesEl: HTMLElement;
  private previewEl: HTMLElement;
  private statusEl: HTMLElement;
  conns: Conn[] = [];
  connected = new Set<string>();
  current: Conn | null = null;
  private local!: PaneState;
  private remote!: PaneState;
  private focused: "local" | "remote" = "remote";
  /** 1.5: el panel izquierdo puede ser otro servidor (copiar de servidor a servidor). */
  private leftConn = "";
  private transfers = new Map<number, Progress>();
  private queueEl: HTMLElement;
  private queueCollapsed = false;

  constructor() {
    this.toolbarEl = h("div.toolbar", { role: "toolbar", "aria-label": "Herramientas de transferencia" });
    this.panesEl = h("div.panes");
    this.previewEl = h("aside.fpreview", { "aria-label": "Vista previa", hidden: true });
    this.queueEl = h("section.queue", { "aria-label": "Transferencias" });
    this.statusEl = h("div.statusbar");
    this.el = h("div.remote", null, this.panesEl);
    this.local = this.makePane("local");
    this.remote = this.makePane("remote");
    // 2.4: un túnel ha recuperado solo la sesión de su equipo.
    listen<string>("conn-live", (e) => {
      if (this.connected.has(e.payload)) return;
      this.connected.add(e.payload);
      markOk(e.payload);
      this.onConnChange();
    });
    listen<Progress>("transfer", (e) => this.onProgress(e.payload));
    // 1.9: refresco automático y seguir la carpeta de la terminal (solo con la vista a la vista).
    window.setInterval(() => this.tick().catch(() => {}), 1000);
  }

  /** 1.6: error al leer el árbol común (se enseña en el árbol, sin molestar). */
  teamError = "";
  teamCached = false;

  /** 1.6: vuelve a leer el archivo del árbol común del equipo (Ajustes › Conexiones). */
  async loadTeam(quiet = true) {
    this.teamError = "";
    try {
      const l = await api.teamLoad(settings.teamFile || "");
      if (!quiet && settings.teamFile) toast(`Árbol común: ${l.length} conexiones`);
    } catch (e) {
      this.teamError = errMsg(e);
      // 1.8: sin acceso a la carpeta compartida se sigue con la última copia (aviso, no error).
      this.teamCached = errCode(e) === "team_cached";
      if (!quiet) toast(this.teamError, this.teamCached ? "info" : "error", 7000);
    }
    await this.reloadConns();
  }

  async init() {
    await retireMachine().catch(() => {});
    await loadRoutes();
    if (settings.teamFile) await this.loadTeam();
    else await this.reloadConns();
    try {
      this.connected = new Set(await api.sftpConnected());
    } catch {}
    this.local.path = (await api.homeDir()) || "C:\\";
    // Antes el panel «Este equipo» salía vacío (solo «..») hasta navegar.
    await this.loadPane(this.local);
    this.render();
  }

  /** Avisos de cambio (barra lateral de conexiones). */
  onConnChange: () => void = () => {};

  async reloadConns() {
    const list = await api.connList().catch(() => null);
    // 2.1: en modo demo se enseñan datos ficticios (los de verdad siguen guardados).
    if (list) this.conns = settings.demoMode ? (await import("./anon")).demoConnsAll(list) : list;
    if (this.current) this.current = this.conns.find((c) => c.id === this.current!.id) || null;
    this.onConnChange();
  }

  /** Solo las conexiones SSH tienen archivos y terminal. */
  sshConns(): Conn[] {
    return this.conns.filter((c) => (c.protocol || "ssh") === "ssh" && (!c.elevated || c.id === this.current?.id));
  }

  activeConnLabel(): string {
    if (!this.current || !this.connected.has(this.current.id)) return "";
    return `${this.current.user}@${this.current.host}`;
  }

  // ----- conexión -----

  /** Elige una conexión en la vista de archivos (conecta si hace falta). */
  async selectConn(id: string) {
    const c = this.conns.find((x) => x.id === id);
    if (!c) return;
    const changed = this.current?.id !== id;
    this.current = c;
    if (this.connected.has(id)) {
      // 1.9: al cambiar de servidor, a su carpeta de inicio (no la ruta del anterior).
      if (changed || !this.remote.path) {
        this.remote.path = this.homes.get(id) || (await api.sftpRealpath(id, ".").catch(() => "/")) || "/";
        this.followSeen.delete(id);
      }
      await this.loadPane(this.remote);
      this.render();
    } else await this.connect(id);
    app.ws.active?.group?.renderTabs();
  }

  /** Prueba automática (1.5.2): enseña una carpeta de aquí y otra del servidor. */
  async showAt(connId: string, localPath: string, remotePath: string) {
    const c = this.conns.find((x) => x.id === connId);
    if (!c) return;
    this.leftConn = "";
    this.current = c;
    this.connected.add(connId);
    this.local.path = localPath;
    this.remote.path = remotePath;
    await this.loadPane(this.local);
    await this.loadPane(this.remote);
    this.render();
  }

  /** Vuelve a leer las dos carpetas que se ven. */
  async refreshPanes() {
    await this.loadPane(this.local);
    await this.loadPane(this.remote);
  }

  /** 2.0: último error al conectar cada conexión (para la lista de pasos). */
  lastError = new Map<string, { code: string; msg: string }>();

  async ensureConnected(id: string): Promise<boolean> {
    if (this.connected.has(id)) {
      try {
        await api.sftpConnect(id, undefined, undefined, settings.keepAlive ?? 30);
        return true;
      } catch {
        // Se había caído: deja de contar como conectada.
        this.connected.delete(id);
      }
    }
    return this.connect(id);
  }

  /** Conexiones en marcha: si varias pestañas piden la misma (p. ej. el bastión), se pregunta una vez. */
  private connecting = new Map<string, Promise<boolean>>();

  connect(id: string, secret?: string, accept?: string): Promise<boolean> {
    const cur = this.connecting.get(id);
    if (cur && !secret && !accept) return cur;
    const run = this.connectNow(id, secret, accept, 0).finally(() => {
      if (this.connecting.get(id) === run) this.connecting.delete(id);
    });
    this.connecting.set(id, run);
    return run;
  }

  private async connectNow(id: string, secret: string | undefined, accept: string | undefined, depth: number): Promise<boolean> {
    const c = this.conns.find((x) => x.id === id);
    if (!c) return false;
    if ((c.protocol || "ssh") !== "ssh") {
      toast(`«${c.name}» no es una conexión SSH`);
      return false;
    }
    this.setStatus(`Conectando con ${c.name}…`);
    if (!depth && !secret && !accept) {
      this.rerouted.delete(id);
      await findRoute(c);
    }
    try {
      const r = await api.sftpConnect(id, secret, accept, settings.keepAlive ?? 30);
      this.connected.add(id);
      markOk(id);
      this.onConnChange();
      this.lastError.delete(id);
      const bad = r.tunnels.filter((t) => !t.ok);
      if (bad.length) toast(bad.map((t) => `${t.label}: ${t.error}`).join("\n"), "error", 9000);
      offerSave(c);
      this.homes.set(id, r.home);
      if (!this.current || this.current.id === id || !this.connected.has(this.current.id)) {
        this.current = c;
        // Al reconectar se sigue en la carpeta en la que se estaba.
        if (this.remote.okConn !== id || !this.remote.okPath) this.remote.path = r.home;
        else this.remote.path = this.remote.okPath;
        await this.loadPane(this.remote);
      }
      this.render();
      app.toolbar.render();
      return true;
    } catch (e) {
      const code = errCode(e);
      const msg = errMsg(e);
      this.lastError.set(id, { code, msg });
      this.setStatus("");
      if (code === "need_jump" && depth < 8) {
        const j = this.conns.find((x) => x.id === msg);
        if (!j) {
          toast("El bastión de esta conexión ya no existe. Edítala y elige otro.", "error");
          return false;
        }
        if (this.jumpLoop(c)) {
          toast(`El bastión de «${c.name}» acaba pasando por ella misma. Edita la conexión y elige otro.`, "error");
          return false;
        }
        this.setStatus(`Conectando primero con el bastión ${j.name}…`);
        const quiet = this.quiet.has(id);
        if (quiet) this.quiet.add(j.id);
        this.asHop.add(j.id);
        const ok = await this.connect(j.id).finally(() => {
          this.asHop.delete(j.id);
          if (quiet) this.quiet.delete(j.id);
        });
        if (!ok) {
          if (await this.reroute(c)) return this.connectNow(id, secret, accept, depth + 1);
          const why = this.lastError.get(j.id);
          this.lastError.set(id, { code: "need_jump", msg: why ? whyNot(j, why.code, why.msg) : `No se ha podido abrir ${j.name}` });
          return false;
        }
        return this.connectNow(id, secret, accept, depth + 1);
      }
      if (code === "hostkey_unknown" || code === "hostkey_changed") {
        if (this.quiet.has(id)) return false;
        const [fp, old, other] = msg.split("|");
        const ok = await this.askHostKey(c, fp, old, other);
        if (ok && depth < 12) return this.connectNow(id, secret, fp, depth + 1);
        return false;
      }
      if (code === "need_secret" || code === "auth_failed") {
        if (this.quiet.has(id)) return false;
        // Si el equipo rechaza la de Bitwarden, se sincroniza y se reintenta una vez.
        if (code === "auth_failed" && !secret && c.auth !== "key" && (await syncOnce(c))) return this.connectNow(id, undefined, accept, depth + 1);
        // 2.4: usuario y contraseña en la propia pestaña.
        const a = await askAccess(c, code === "auth_failed" || (c.auth === "key" && !!secret));
        if (!a) return false;
        return this.connectNow(id, a === "retry" ? undefined : a.password, accept, depth);
      }
      // 2.5: archivos como administrador: sudo pide su contraseña.
      if (code === "sudo_secret" && c.elevated && !this.quiet.has(id)) {
        if (depth < 12 && (await askSudo(c, depth > 0))) return this.connectNow(id, secret, accept, depth + 1);
        return false;
      }
      if (code === "hop_down") {
        // 2.5: la sesión del equipo por el que pasa estaba muda: se abre otra, si se puede.
        const hop = hopOf(c);
        this.connected.delete(hop);
        if (hop && depth < 2) return this.connectNow(id, secret, accept, depth + 1);
      }
      if (unreachable(code, msg) || code === "via_dest") {
        if (this.quiet.has(id)) return false;
        if (await this.reroute(c)) return this.connectNow(id, secret, accept, depth + 1);
        const why = whyNot(c, code, msg);
        if (why !== msg) this.lastError.set(id, { code, msg: why });
        markFailed(id, why !== msg ? why : "No llega al equipo (¿VPN o IP?)");
        // Si hay una pestaña que ya lo cuenta, el aviso sobra.
        if (!this.told(id) && !this.asHop.has(id)) toast(why !== msg ? why : `No llega a ${c.name} (${c.host}:${c.port}). ¿Está conectada la VPN del cliente? ¿Es correcta la IP?\n${msg}`, "error", 9000);
        return false;
      }
      if (this.quiet.has(id)) return false;
      markFailed(id, msg);
      toast(msg, "error");
      return false;
    }
  }

  /** Intentos de fondo (buscar un camino): ni preguntan ni avisan. */
  private quiet = new Set<string>();
  async connectQuiet(id: string): Promise<boolean> {
    if (this.connecting.has(id)) return this.connect(id);
    this.quiet.add(id);
    try {
      return await this.ensureConnected(id);
    } finally {
      this.quiet.delete(id);
    }
  }

  /** Se abren para pasar por ellas: si no responden, lo cuenta quien las necesita. */
  asHop = new Set<string>();
  private rerouted = new Set<string>();
  /** Otro camino para llegar, una vez por intento. */
  private async reroute(c: Conn): Promise<boolean> {
    if (this.rerouted.has(c.id) || this.quiet.has(c.id)) return false;
    this.rerouted.add(c.id);
    return findRoute(c, true);
  }

  private told(id: string): boolean {
    return app.ws.groups.some((g) => (g.active as unknown as { showsAccess?: string } | null)?.showsAccess === id);
  }

  /** ¿La cadena de bastiones vuelve a una conexión por la que ya se ha pasado? */
  private jumpLoop(c: Conn): boolean {
    const seen = new Set<string>();
    for (let x: Conn | undefined = c; x; x = this.conns.find((y) => y.id === hopOf(x!))) {
      if (seen.has(x.id)) return true;
      seen.add(x.id);
    }
    return false;
  }

  askHostKey(c: Conn, fp: string, old = "", other = ""): Promise<boolean> {
    const title = old ? "⚠ La huella del servidor ha cambiado" : "Servidor nuevo";
    const text = old
      ? `${c.name} (${c.host}:${c.port}) se presenta con una huella distinta de la que Drakode guardó la última vez.`
      : `Es la primera vez que te conectas a ${c.host}:${c.port}. Comprueba que la huella es la del servidor y acéptala para recordarla.`;
    return new Promise((resolve) => {
      let done = false;
      const fin = (v: boolean) => {
        if (done) return;
        done = true;
        close();
        resolve(v);
      };
      // Con huella cambiada, el botón de aceptar exige marcar la casilla.
      const sure = h("input", { type: "checkbox", style: { width: "16px", height: "16px", accentColor: "var(--danger)" } }) as HTMLInputElement;
      const accept = h(`button.btn${old ? ".danger" : ".primary"}`, { onclick: () => fin(true), disabled: !!old }, old ? "Aceptar la nueva huella" : "Aceptar y conectar") as HTMLButtonElement;
      sure.onchange = () => (accept.disabled = !sure.checked);
      const d = h("div.dialog", null,
        h("h2", null, title),
        h("p", null, text),
        other ? h("div.hk-warn", null, h("b", null, otherClient(other))) : null,
        old ? h("div.hk-warn", null,
          h("b", null, "Puede ser normal o puede ser un ataque:"),
          h("ul", null,
            h("li", null, "Normal: el equipo se reinstaló, se cambió su IP a otro equipo, es de otro cliente que usa la misma IP o se regeneraron sus claves."),
            h("li", null, "Peligroso: alguien se pone en medio para leer lo que escribes (contraseñas incluidas)."),
            h("li", null, "Si no sabes por qué ha cambiado, cancela y pregunta al responsable del equipo."))) : null,
        old ? h("div", null, h("div.field-label", null, "Huella guardada (la de antes)"), h("div.fp", null, old)) : null,
        h("div", null, h("div.field-label", null, old ? "Huella nueva (la de ahora)" : "Huella SHA256 recibida"), h("div.fp", null, fp)),
        old ? h("label", { style: { display: "flex", gap: "8px", alignItems: "center", marginTop: "8px" } }, sure, "Sé por qué ha cambiado y confío en el equipo") : null,
        h("div.buttons", null, h("span.grow"),
          h(`button.btn${old ? ".primary" : ""}`, { onclick: () => fin(false) }, "Cancelar"),
          accept),
      );
      const close = modal(d, () => fin(false));
    });
  }

  async disconnect(id: string) {
    await api.sftpDisconnect(id).catch(() => {});
    this.connected.delete(id);
    this.onConnChange();
    if (app.sidebar.root.kind === "remote" && app.sidebar.root.connId === id) app.sidebar.close();
    this.render();
    app.toolbar.render();
  }

  // ----- diálogo de conexión -----

  async editConnection(existing?: Conn, preset?: Partial<Conn>): Promise<Conn | null> {
    const m = await import("./conndialog");
    const r = await m.editConnectionDialog(existing, preset);
    this.render();
    return r;
  }

  async pickSshHost(): Promise<SshHost | null> {
    let hosts: SshHost[] = [];
    try {
      hosts = await api.importSshConfig();
    } catch (e) {
      toast(errMsg(e), "error");
      return null;
    }
    if (!hosts.length) {
      toast("No hay servidores en .ssh\\config");
      return null;
    }
    return new Promise((resolve) => {
      let done = false;
      const fin = (v: SshHost | null) => {
        if (done) return;
        done = true;
        close();
        resolve(v);
      };
      const list = h("div", { style: { display: "flex", flexDirection: "column", gap: "2px", maxHeight: "320px", overflow: "auto" } },
        ...hosts.map((x) => h("button.conn-item", { type: "button", onclick: () => fin(x) },
          h("span.cn", null, h("span", null, x.alias), h("span.meta", null, `${x.user ? x.user + "@" : ""}${x.host}:${x.port}${x.identity_file ? " · clave " + basename(x.identity_file) : ""}`)))),
      );
      const d = h("div.dialog.small", null,
        h("h2", null, "Servidores de .ssh\\config"),
        list,
        h("div.buttons", null, h("span.grow"),
          h("button.btn", { onclick: async () => {
            let n = 0;
            for (const x of hosts) {
              if (this.conns.some((c) => c.host === x.host && c.user === x.user && c.port === x.port)) continue;
              await api.connSave({ ...emptyConn(), name: x.alias, host: x.host, port: x.port, user: x.user, auth: x.identity_file ? "key" : "password", keyPath: x.identity_file || "" });
              n++;
            }
            await this.reloadConns();
            this.render();
            toast(n ? `Importadas ${n} conexiones` : "Ya estaban todas importadas");
            fin(null);
          } }, "Importar todas"),
          h("button.btn", { onclick: () => fin(null) }, "Cancelar")),
      );
      const close = modal(d, () => fin(null));
    });
  }

  // ----- paneles -----

  private makePane(side: "local" | "remote"): PaneState {
    const list = h("div.flist", { tabindex: "0" });
    const pathInput = h("input.ppath", { spellcheck: false, "aria-label": "Ruta", "data-tip": "Escribe una ruta · Tab completa el nombre de la carpeta" }) as HTMLInputElement;
    const filterInput = h("input.pfilter", { spellcheck: false, placeholder: "Filtrar", "data-tip": "Parte del nombre, o con comodines: *.pcap", "aria-label": "Filtrar por nombre" }) as HTMLInputElement;
    const el = h("section.pane", { "aria-label": side === "local" ? "Este equipo" : "Servidor" });
    const p: PaneState = { side, path: "", entries: [], sel: new Set(), anchor: "", el, list, pathInput, crumbs: h("nav.migas", { "aria-label": "Partes de la ruta" }), filterInput, filter: "", sig: "", gen: 0, okPath: "", okConn: null, shown: "" };
    pathInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        p.path = pathInput.value.trim();
        this.loadPane(p);
        // Al salir del campo vuelve a verse la ruta por partes.
        list.focus();
      } else if (e.key === "Tab" && !e.shiftKey) {
        e.preventDefault();
        this.completePath(p);
      } else if (e.key === "Escape") {
        pathInput.value = p.path;
        list.focus();
      }
    });
    filterInput.addEventListener("input", () => {
      p.filter = filterInput.value.trim().toLowerCase();
      this.renderPane(p);
    });
    filterInput.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        filterInput.value = "";
        p.filter = "";
        this.renderPane(p);
        list.focus();
      }
    });
    el.addEventListener("mousedown", () => this.setFocus(side));
    list.addEventListener("contextmenu", (e) => {
      if (e.target === list) {
        e.preventDefault();
        this.paneMenu(p, null, e.clientX, e.clientY);
      }
    });
    // arrastrar de un panel al otro (a la carpeta que se ve)
    list.addEventListener("dragover", (e) => {
      if (e.dataTransfer?.types.includes("text/drakode-side")) e.preventDefault();
    });
    list.addEventListener("drop", (e) => {
      const from = e.dataTransfer?.getData("text/drakode-side");
      this.dragging = false;
      if (from && from !== side) {
        e.preventDefault();
        const src = from === "local" ? this.local : this.remote;
        this.transfer(src, this.selected(src), p.path);
      }
    });
    return p;
  }

  /** 1.9: lleva el panel del servidor a una carpeta (Ctrl+clic en una ruta de la terminal). */
  async goRemote(dir: string, file = "") {
    this.followSeen.set(this.current?.id || "", dir);
    await this.go(this.remote, dir);
    if (!file || this.remote.path !== dir) return;
    this.remote.sel.clear();
    this.remote.sel.add(file);
    this.renderPane(this.remote);
  }

  private other(p: PaneState): PaneState {
    return p === this.local ? this.remote : this.local;
  }

  private setFocus(side: "local" | "remote") {
    this.focused = side;
    this.local.el.classList.toggle("focused", side === "local");
    this.remote.el.classList.toggle("focused", side === "remote");
    this.renderStatus();
    this.schedulePreview();
  }

  /** Lee la carpeta de un panel. `quiet`: refresco automático (sin avisos ni perder la selección). */
  async loadPane(p: PaneState, quiet = false) {
    const gen = quiet ? p.gen : ++p.gen;
    const conn = this.connOf(p);
    // Mientras se leía se ha pedido otra carpeta u otro servidor: esto ya no vale.
    const stale = () => p.gen !== gen || this.connOf(p) !== conn;
    try {
      let entries: Entry[] = [];
      if (p.side === "local" && this.leftConn) {
        if (!this.connected.has(this.leftConn)) this.leftConn = "";
        else entries = await api.sftpList(this.leftConn, p.path);
      }
      // Sin las carpetas de compatibilidad de Windows («Datos de programa»,
      // «Mis documentos»…), salvo que se pidan los archivos ocultos.
      if (p.side === "local" && !this.leftConn) entries = await api.listDir(p.path);
      else if (p.side === "remote") {
        if (!this.current || !this.connected.has(this.current.id)) {
          p.entries = [];
          this.renderPane(p);
          return;
        }
        entries = await api.sftpList(this.current.id, p.path);
      }
      if (stale()) return;
      const sig = `${conn}|${p.path}|${entries.map((e) => `${e.name}:${e.size}:${e.modified}`).join("/")}`;
      if (quiet && sig === p.sig) return;
      p.sig = sig;
      p.entries = entries;
      p.okPath = p.path;
      p.okConn = conn;
      if (quiet) {
        const still = new Set(entries.map((e) => e.path));
        for (const s of [...p.sel]) if (!still.has(s)) p.sel.delete(s);
      } else p.sel.clear();
    } catch (e) {
      if (quiet || stale()) return;
      // 2.5: sin permiso: se ofrece entrar como administrador.
      const id = p.side === "remote" ? this.current?.id || "" : "";
      const to = p.path;
      if (id && denied(e) && canAdmin(id)) toast(`No tienes permiso para ver «${to}»`, "error", 9000, ["Abrir como administrador", () => openFolderAdmin(id, to)]);
      else toast(errMsg(e), "error");
      // La ruta que se enseña es siempre la de los archivos que se ven.
      if (p.okConn === conn && p.okPath) p.path = p.okPath;
      else {
        p.entries = [];
        p.sel.clear();
        p.sig = "";
      }
    }
    this.renderPane(p);
  }

  /** Conexión de un panel: "" = este equipo. */
  private connOf(p: PaneState): string {
    return p.side === "remote" ? this.current?.id || "" : this.leftConn;
  }
  private connName(id: string): string {
    return this.conns.find((c) => c.id === id)?.name || "";
  }

  private parent(p: PaneState): string {
    if (p.side === "remote" || this.leftConn) return remoteParent(p.path);
    return dirname(p.path);
  }

  private join(p: PaneState, dir: string, name: string): string {
    return this.connOf(p) ? joinRemote(dir, name) : joinLocal(dir, name);
  }

  /** Lo que se ve: filtro, ocultos y orden por columna (carpetas siempre arriba). */
  private visible(p: PaneState): Entry[] {
    const remote = !!this.connOf(p);
    let list = p.entries.filter((e) => settings.showHidden || !(remote ? e.name.startsWith(".") : e.hidden));
    if (p.filter) {
      const match = nameFilter(p.filter);
      list = list.filter((e) => match(e.name));
    }
    const { key, desc } = settings.sftpSort;
    const cmp = (a: Entry, b: Entry) => {
      let r = 0;
      if (key === "size") r = a.size - b.size;
      else if (key === "modified") r = a.modified - b.modified;
      if (r === 0) r = a.name.localeCompare(b.name, "es", { numeric: true, sensitivity: "base" });
      return desc ? -r : r;
    };
    return list.sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : cmp(a, b)));
  }

  private sortBy(key: "name" | "size" | "modified") {
    const s = settings.sftpSort;
    update({ sftpSort: { key, desc: s.key === key ? !s.desc : key === "modified" } });
    this.renderPane(this.local);
    this.renderPane(this.remote);
  }

  private renderPane(p: PaneState) {
    if (document.activeElement !== p.pathInput) p.pathInput.value = p.path;
    const parts = migas(p.path);
    p.crumbs.replaceChildren(...parts.flatMap(([label, path], i) => [
      i ? h("i", { "aria-hidden": "true" }, "/") : null,
      h("button", { type: "button", tabindex: "-1", title: path, "aria-current": i === parts.length - 1 ? "true" : null, onclick: () => (i === parts.length - 1 ? p.pathInput.focus() : void this.go(p, path)) }, label),
    ]).filter((x): x is HTMLElement => !!x));
    const shown = `${this.connOf(p)}|${p.path}`;
    const top = p.shown === shown ? p.list.scrollTop : 0;
    p.shown = shown;
    clear(p.list);
    p.list.classList.toggle("fgrid", !!settings.sftpGrid);
    p.el.querySelectorAll<HTMLElement>(".pfav").forEach((b) => b.classList.toggle("on", samePath(p.path, b.title)));
    const s = settings.sftpSort;
    const col = (key: "name" | "size" | "modified", label: string, cls: string) =>
      h(`span.${cls}.sortable${s.key === key ? ".on" : ""}`, { onclick: () => this.sortBy(key), title: `Ordenar por ${label.toLowerCase()}` }, label, s.key === key ? h("i.sort-arrow", null, s.desc ? "▼" : "▲") : null);
    if (!settings.sftpGrid) p.list.appendChild(h("div.fhead", null, col("name", "Nombre", "fname"), col("size", "Tamaño", "fs"), col("modified", "Modificado", "fm")));
    const parent = this.parent(p);
    if (parent && parent !== p.path) {
      const up = h("div.frow.up", { "data-dir": "1", ondblclick: () => this.go(p, parent) },
        h("span.fn", null, folderIcon(false), h("span", null, "..")), h("span.fs"), h("span.fm"));
      this.dropOnFolder(up, p, parent);
      if (settings.sftpGrid) {
        up.classList.add("ftile");
        up.title = "Carpeta de arriba";
        up.prepend(h("span.fthumb", null, folderIcon(true)));
      }
      p.list.appendChild(up);
    }
    const rows = this.visible(p);
    // La barra compara cada archivo con el más grande de los que se ven.
    const max = Math.max(1, ...rows.map((e) => (e.dir ? 0 : e.size)));
    for (const e of rows) {
      const ext = e.dir ? "" : /.((?:\.tar)?\.[^.]+)$/.exec(e.name)?.[1] || "";
      const row = h(`div.frow${p.sel.has(e.path) ? ".sel" : ""}${e.hidden || e.name.startsWith(".") ? ".dim" : ""}`, {
        draggable: "true",
        "data-dir": e.dir ? "1" : undefined,
        "data-path": e.path,
        onclick: (ev: MouseEvent) => this.select(p, e, ev),
        ondblclick: () => this.openEntry(p, e),
        oncontextmenu: (ev: MouseEvent) => {
          ev.preventDefault();
          if (!p.sel.has(e.path)) this.select(p, e, ev);
          this.paneMenu(p, e, ev.clientX, ev.clientY);
        },
        ondragstart: (ev: DragEvent) => {
          if (!p.sel.has(e.path)) this.select(p, e, ev as MouseEvent);
          this.dragging = true;
          ev.dataTransfer?.setData("text/drakode-side", p.side);
        },
        ondragend: () => (this.dragging = false),
      },
        h("span.fn", null, e.dir ? folderIcon(false) : fileIcon(e.name), h("span", { title: e.name }, e.name.slice(0, e.name.length - ext.length), ext ? h("span", null, ext) : null)),
        h("span.fs", null, e.dir ? "" : fmtSize(e.size), e.dir ? null : h("span.fbar", { "aria-hidden": "true" }, h("i", { style: { width: `${e.size ? Math.max(4, (100 * e.size) / max) : 0}%` } }))),
        h("span.fm", null, fmtDate(e.modified)),
      );
      if (e.dir) this.dropOnFolder(row, p, e.path);
      if (settings.sftpGrid) {
        row.classList.add("ftile");
        row.title = `${e.name}${e.dir ? "" : " · " + fmtSize(e.size)} · ${fmtDate(e.modified)}`;
        const thumb = h("span.fthumb", null, e.dir ? folderIcon(false) : fileIcon(e.name));
        row.prepend(thumb);
        if (!e.dir && THUMB_RE.test(e.name) && e.size <= THUMB_MAX) this.thumbs.observe(thumb, () => this.loadThumb(p, e, thumb));
      }
      p.list.appendChild(row);
    }
    if (!rows.length && p.entries.length && p.filter) p.list.appendChild(h("div.side-note", null, `${hasWildcards(p.filter) ? "Nada coincide con" : "Nada contiene"} «${p.filter}»`));
    p.list.scrollTop = top;
    this.renderStatus();
  }

  /** Soltar encima de una carpeta: del otro panel copia; del mismo panel, mueve. */
  private dropOnFolder(row: HTMLElement, p: PaneState, dir: string) {
    row.addEventListener("dragover", (e) => {
      if (!e.dataTransfer?.types.includes("text/drakode-side")) return;
      e.preventDefault();
      e.stopPropagation();
      row.classList.add("drop");
    });
    row.addEventListener("dragleave", () => row.classList.remove("drop"));
    row.addEventListener("drop", async (e) => {
      row.classList.remove("drop");
      const from = e.dataTransfer?.getData("text/drakode-side");
      if (!from) return;
      e.preventDefault();
      e.stopPropagation();
      this.dragging = false;
      const src = from === "local" ? this.local : this.remote;
      const items = this.selected(src).filter((x) => x.path !== dir);
      if (!items.length) return;
      if (src === p) await this.moveInto(p, items, dir);
      else await this.transfer(src, items, dir);
    });
  }

  /** Mueve dentro del mismo equipo o servidor (arrastrar a una carpeta del mismo panel). */
  private async moveInto(p: PaneState, items: Entry[], dir: string) {
    const cid = this.connOf(p);
    for (const x of items) {
      try {
        if (cid) await api.sftpRename(cid, x.path, joinRemote(dir, x.name));
        else await api.rename(x.path, joinLocal(dir, x.name));
      } catch (er) {
        toast(errMsg(er), "error");
      }
    }
    await this.loadPane(p);
  }

  private select(p: PaneState, e: Entry, ev: MouseEvent) {
    this.setFocus(p.side);
    const rows = this.visible(p);
    if (ev.ctrlKey) {
      p.sel.has(e.path) ? p.sel.delete(e.path) : p.sel.add(e.path);
      p.anchor = e.path;
    } else if (ev.shiftKey && p.anchor) {
      const a = rows.findIndex((x) => x.path === p.anchor);
      const b = rows.findIndex((x) => x.path === e.path);
      p.sel.clear();
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) if (rows[i]) p.sel.add(rows[i].path);
    } else {
      p.sel.clear();
      p.sel.add(e.path);
      p.anchor = e.path;
    }
    // Solo se marca: si se volviera a pintar la lista, el segundo clic de un
    // doble clic (o el arrastre) caería en una fila que ya no existe.
    this.markSel(p);
    this.renderStatus();
    this.schedulePreview();
  }

  private markSel(p: PaneState) {
    p.list.querySelectorAll<HTMLElement>(".frow[data-path]").forEach((r) => r.classList.toggle("sel", p.sel.has(r.dataset.path!)));
  }

  private go(p: PaneState, path: string) {
    p.path = path;
    p.filter = "";
    p.filterInput.value = "";
    this.loadPane(p);
  }

  /** Tab en la ruta: completa el nombre de la carpeta; si hay varias, las enseña. */
  private async completePath(p: PaneState) {
    const v = p.pathInput.value;
    const remote = !!this.connOf(p);
    const sep = remote ? "/" : v.includes("/") && !v.includes("\\") ? "/" : "\\";
    const cut = Math.max(v.lastIndexOf("/"), v.lastIndexOf("\\"));
    const dir = cut >= 0 ? v.slice(0, cut + 1) : "";
    const pre = (cut >= 0 ? v.slice(cut + 1) : v).toLowerCase();
    if (!dir) return;
    let list: Entry[] = [];
    try {
      const d = dir.length > 1 && (remote || !/^[a-z]:\\$/i.test(dir)) ? dir.replace(/[\\/]$/, "") || "/" : dir;
      const cid = this.connOf(p);
      list = cid ? await api.sftpList(cid, d) : await api.listDir(d);
    } catch {
      return;
    }
    const m = list.filter((e) => e.dir && e.name.toLowerCase().startsWith(pre) && (settings.showHidden || pre.startsWith(".") || !e.name.startsWith(".")));
    if (!m.length) return;
    if (m.length === 1) {
      p.pathInput.value = dir + m[0].name + sep;
      return;
    }
    // prefijo común y lista para elegir
    let common = m[0].name;
    for (const e of m) while (!e.name.toLowerCase().startsWith(common.toLowerCase())) common = common.slice(0, -1);
    p.pathInput.value = dir + (common.length > pre.length ? common : v.slice(cut + 1));
    const r = p.pathInput.getBoundingClientRect();
    contextMenu(r.left, r.bottom + 2, m.slice(0, 40).map((e) => ({ label: e.name, action: () => this.go(p, this.join(p, dir.replace(/[\\/]$/, "") || "/", e.name)) })));
  }

  /** Desplegable de carpetas: las de arriba (hasta la raíz) y las de dentro. */
  private foldersMenu(p: PaneState, anchor: HTMLElement) {
    const items: MenuItem[] = [];
    const ups: string[] = [];
    let cur = p.path;
    for (let i = 0; i < 30; i++) {
      const up = this.parent({ ...p, path: cur });
      if (!up || up === cur) break;
      ups.push(up);
      cur = up;
    }
    if (ups.length) {
      items.push({ label: "Subir a", title: true });
      ups.forEach((u) => items.push({ label: u, action: () => this.go(p, u) }));
    }
    const subs = this.visible(p).filter((e) => e.dir);
    if (subs.length) {
      if (items.length) items.push({ label: "", separator: true });
      items.push({ label: "Carpetas de aquí", title: true });
      subs.slice(0, 60).forEach((e) => items.push({ label: e.name, action: () => this.go(p, e.path) }));
    }
    if (!items.length) items.push({ label: "No hay más carpetas", disabled: true });
    const r = anchor.getBoundingClientRect();
    contextMenu(r.left, r.bottom + 2, items);
  }

  private async openEntry(p: PaneState, e: Entry) {
    if (e.dir) return this.go(p, e.path);
    if (p.side === "local" && this.leftConn) {
      setMode("editor");
      await app.ws.openRemote(this.leftConn, this.connName(this.leftConn), e.path);
    } else if (p.side === "local") {
      setMode("editor");
      await app.ws.openLocal(e.path);
    } else if (this.current) {
      setMode("editor");
      await app.ws.openRemote(this.current.id, this.current.name, e.path);
    }
  }

  private selected(p: PaneState): Entry[] {
    // Solo lo que se ve: nunca se copia ni se borra algo oculto o fuera del filtro.
    return p.sel.size ? this.visible(p).filter((e) => p.sel.has(e.path)) : [];
  }

  /** Copia lo elegido de un panel a una carpeta del otro (subir, bajar o de servidor a servidor). */
  async transfer(from: PaneState, items: Entry[], destDir: string) {
    if (!items.length) return toast("Selecciona primero qué copiar");
    const to = this.other(from);
    const src = this.connOf(from);
    const dst = this.connOf(to);
    if (!src && !dst) return toast("Los dos paneles son este equipo");
    if (src && dst && src === dst) return toast("Los dos paneles son el mismo servidor");
    if (from.side === "local" && !this.current) return toast("Elige primero un servidor");
    const s2s = !!src && !!dst;
    // conflictos: lo que ya existe en el destino
    let existing: Entry[] = [];
    try {
      existing = destDir === to.path ? to.entries : dst ? await api.sftpList(dst, destDir) : await api.listDir(destDir);
    } catch {}
    const plan = await this.resolveConflicts(items, existing, !s2s);
    if (!plan) return;
    const reqs: TransferReq[] = [];
    for (const e of items) {
      const choice = plan.get(e.path) || "write";
      if (choice === "skip") continue;
      const rename = choice !== "write" && choice !== "skip" ? choice : "";
      if (s2s) reqs.push({ connId: src, toConn: dst, direction: "s2s", local: destDir, remote: e.path });
      else if (dst) reqs.push(rename
        ? { connId: dst, direction: "up", local: e.path, remote: joinRemote(destDir, rename), exact: true }
        : { connId: dst, direction: "up", local: e.path, remote: destDir });
      else reqs.push(rename
        ? { connId: src, direction: "down", local: joinLocal(destDir, rename), remote: e.path, exact: true }
        : { connId: src, direction: "down", local: destDir, remote: e.path });
    }
    if (!reqs.length) return toast("Nada que copiar: se ha saltado todo");
    try {
      await api.transferEnqueue(reqs);
    } catch (er) {
      toast(errMsg(er), "error");
    }
  }

  /**
   * 1.9: si algo ya existe en el destino, preguntar: sobrescribir, saltar o
   * renombrar (solo archivos), con «aplicar a todos». null = cancelado.
   */
  private async resolveConflicts(items: Entry[], existing: Entry[], canRename: boolean): Promise<Map<string, string> | null> {
    const names = new Set(existing.map((e) => e.name.toLowerCase()));
    const plan = new Map<string, string>();
    const clash = items.filter((e) => names.has(e.name.toLowerCase()));
    let all: "write" | "skip" | "rename" | "" = "";
    for (let i = 0; i < clash.length; i++) {
      const e = clash[i];
      const left = clash.length - i;
      let choice: "write" | "skip" | "rename" | "cancel" = all || "cancel";
      if (!all) {
        const box = h("input", { type: "checkbox", style: { width: "16px", height: "16px", accentColor: "var(--accent)" } }) as HTMLInputElement;
        const ex = existing.find((x) => x.name.toLowerCase() === e.name.toLowerCase());
        choice = await new Promise((resolve) => {
          const fin = (v: "write" | "skip" | "rename" | "cancel") => {
            close();
            resolve(v);
          };
          const d = h("div.dialog.small", null,
            h("h2", null, "Ya existe en el destino"),
            h("p", null, h("b", null, e.name)),
            h("p.meta", null, e.dir ? "Es una carpeta: se mezcla con la que hay." : `Nuevo: ${fmtSize(e.size)} · ${fmtDate(e.modified)}${ex ? `  —  El que hay: ${fmtSize(ex.size)} · ${fmtDate(ex.modified)}` : ""}`),
            left > 1 ? h("label", { style: { display: "flex", gap: "8px", alignItems: "center" } }, box, `Hacer lo mismo con los ${left} que chocan`) : null,
            h("div.buttons", null,
              h("button.btn", { onclick: () => fin("cancel") }, "Cancelar"),
              h("span.grow"),
              h("button.btn", { onclick: () => fin("skip") }, "Saltar"),
              canRename && !e.dir ? h("button.btn", { onclick: () => fin("rename") }, "Renombrar") : null,
              h("button.btn.primary", { onclick: () => fin("write") }, e.dir ? "Mezclar" : "Sobrescribir")));
          const close = modal(d, () => fin("cancel"));
        });
        if (choice === "cancel") return null;
        if (box.checked) all = choice;
      }
      if (choice === "rename" && (!canRename || e.dir)) choice = "write";
      if (choice === "rename") {
        const dot = e.name.lastIndexOf(".");
        const stem = dot > 0 ? e.name.slice(0, dot) : e.name;
        const ext = dot > 0 ? e.name.slice(dot) : "";
        let n = 1;
        let name = `${stem} (${n})${ext}`;
        while (names.has(name.toLowerCase())) name = `${stem} (${++n})${ext}`;
        names.add(name.toLowerCase());
        plan.set(e.path, name);
      } else plan.set(e.path, choice);
    }
    return plan;
  }

  async upload() {
    if (!this.current) return toast("Elige primero un servidor");
    await this.transfer(this.local, this.selected(this.local), this.remote.path);
  }

  async download() {
    if (!this.current) return;
    await this.transfer(this.remote, this.selected(this.remote), this.local.path);
  }

  /** Sube archivos o carpetas de Windows (arrastrados desde el Explorador). */
  async uploadPaths(connId: string, paths: string[], remoteDir: string) {
    if (!paths.length) return;
    try {
      let existing: Entry[] = [];
      if (this.current?.id === connId && remoteDir === this.remote.path) existing = this.remote.entries;
      else existing = await api.sftpList(connId, remoteDir).catch(() => []);
      const items: Entry[] = paths.map((p) => ({ name: basename(p), path: p, dir: false, size: 0, modified: 0, hidden: false }));
      const plan = await this.resolveConflicts(items, existing, true);
      if (!plan) return;
      const reqs: TransferReq[] = [];
      for (const e of items) {
        const ch = plan.get(e.path) || "write";
        if (ch === "skip") continue;
        if (ch !== "write") reqs.push({ connId, direction: "up", local: e.path, remote: joinRemote(remoteDir, ch), exact: true });
        else reqs.push({ connId, direction: "up", local: e.path, remote: remoteDir });
      }
      if (!reqs.length) return;
      await api.transferEnqueue(reqs);
      const c = this.conns.find((x) => x.id === connId);
      toast(`Subiendo ${reqs.length === 1 ? basename(reqs[0].local) : `${reqs.length} elementos`} a ${c?.name || "el servidor"}:${remoteDir}`);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  /** Baja archivos o carpetas de un servidor a una carpeta de este PC; si ya hay algo con ese nombre, pregunta. */
  async downloadEntries(connId: string, items: Entry[], dir: string) {
    try {
      const plan = await this.resolveConflicts(items, await api.listDir(dir), true);
      if (!plan) return;
      const reqs: TransferReq[] = [];
      for (const e of items) {
        const ch = plan.get(e.path) || "write";
        if (ch === "skip") continue;
        if (ch !== "write") reqs.push({ connId, direction: "down", local: joinLocal(dir, ch), remote: e.path, exact: true });
        else reqs.push({ connId, direction: "down", local: dir, remote: e.path });
      }
      if (!reqs.length) return;
      await api.transferEnqueue(reqs);
      toast(`Bajando ${reqs.length === 1 ? basename(reqs[0].remote) : `${reqs.length} elementos`} a ${dir}`);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  /** Dónde soltar en la vista de archivos: la carpeta del servidor (o la carpeta de la fila). */
  dropTarget(el: Element | null): { connId: string; dir: string } | null {
    if (!el || !this.current || !this.connected.has(this.current.id)) return null;
    if (!this.remote.el.contains(el)) return null;
    const row = el.closest(".frow[data-dir]") as HTMLElement | null;
    const dir = row?.dataset.path || (row?.classList.contains("up") ? this.parent(this.remote) : "");
    return { connId: this.current.id, dir: dir || this.remote.path };
  }

  /** Sincroniza la carpeta de «Este equipo» con la del servidor (como WinSCP). */
  async syncFolders() {
    if (!this.current || !this.connected.has(this.current.id)) return toast("Conéctate primero a un servidor");
    const m = await import("./syncdialog");
    await m.syncDialog(this.current, this.local.path, this.remote.path);
    await this.loadPane(this.local);
    await this.loadPane(this.remote);
  }

  private pane(): PaneState {
    return this.focused === "local" ? this.local : this.remote;
  }

  async newFolder() {
    const p = this.pane();
    const name = await prompt("Nueva carpeta", "Nombre", "", { okLabel: "Crear" });
    if (!name) return;
    try {
      const cid = this.connOf(p);
      if (cid) await api.sftpMkdir(cid, joinRemote(p.path, name));
      else await api.createDir(joinLocal(p.path, name));
      await this.loadPane(p);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  async renameSel() {
    const p = this.pane();
    const [e] = this.selected(p);
    if (!e) return;
    const name = await prompt("Renombrar", "Nombre nuevo", e.name, { okLabel: "Renombrar", selectStem: !e.dir });
    if (!name || name === e.name) return;
    try {
      const cid = this.connOf(p);
      if (cid) await api.sftpRename(cid, e.path, joinRemote(p.path, name));
      else await api.rename(e.path, joinLocal(p.path, name));
      await this.loadPane(p);
    } catch (er) {
      toast(errMsg(er), "error");
    }
  }

  async deleteSel() {
    const p = this.pane();
    const items = this.selected(p);
    if (!items.length) return;
    const what = items.length === 1 ? `«${items[0].name}»` : `${items.length} elementos`;
    const cid = this.connOf(p);
    const ok = await confirm(`¿Eliminar ${what}?`, !cid ? "Se enviará a la Papelera de reciclaje." : "Se borrará del servidor y no se puede deshacer.", "Eliminar", !!cid);
    if (!ok) return;
    for (const e of items) {
      try {
        if (!cid) await api.remove(e.path);
        else await api.sftpRemove(cid, e.path, e.dir);
      } catch (er) {
        toast(errMsg(er), "error");
      }
    }
    await this.loadPane(p);
  }

  // ----- 1.9: comprimir, propiedades y vista previa -----

  /** Ejecuta un comando en el servidor del panel, con tarea en la barra de título. */
  private async run(p: PaneState, label: string, cmd: string): Promise<boolean> {
    const cid = this.connOf(p);
    if (!cid) return false;
    const id = `sftp-cmd-${Date.now()}`;
    setTask({ id, label, progress: null });
    try {
      const r = await api.sshExec(cid, cmd);
      if (r.code !== 0) {
        toast(`${label}: ${r.output.trim().split("\n").slice(-3).join("\n") || `código ${r.code}`}`, "error", 9000);
        return false;
      }
      return true;
    } catch (e) {
      toast(errMsg(e), "error");
      return false;
    } finally {
      endTask(id);
      await this.loadPane(p);
    }
  }

  private async compress(p: PaneState, items: Entry[], kind: "tgz" | "zip") {
    const ext = kind === "tgz" ? ".tar.gz" : ".zip";
    const def = (items.length === 1 ? items[0].name : basename(p.path) || "archivos") + ext;
    const name = await prompt("Comprimir en el servidor", "Nombre del archivo", def, { okLabel: "Comprimir", selectStem: true });
    if (!name) return;
    const files = items.map((e) => q(e.name)).join(" ");
    const cmd = kind === "tgz" ? `cd ${q(p.path)} && tar czf ${q(name)} -- ${files}` : `cd ${q(p.path)} && zip -rq ${q(name)} ${files}`;
    if (await this.run(p, `Comprimiendo ${name}`, cmd)) toast(`Creado ${name}`);
  }

  private async extract(p: PaneState, e: Entry) {
    const n = e.name.toLowerCase();
    const cmd = /\.(tar\.gz|tgz)$/.test(n) ? `tar xzf ${q(e.name)}`
      : /\.tar$/.test(n) ? `tar xf ${q(e.name)}`
      : /\.(tar\.bz2|tbz2?)$/.test(n) ? `tar xjf ${q(e.name)}`
      : /\.(tar\.xz|txz)$/.test(n) ? `tar xJf ${q(e.name)}`
      : /\.zip$/.test(n) ? `unzip -oq ${q(e.name)}`
      : /\.gz$/.test(n) ? `gunzip -k ${q(e.name)}`
      : "";
    if (!cmd) return;
    if (await this.run(p, `Descomprimiendo ${e.name}`, `cd ${q(p.path)} && ${cmd}`)) toast(`Descomprimido ${e.name}`);
  }

  private async properties(p: PaneState, e: Entry) {
    const cid = this.connOf(p);
    const rows = h("div.props");
    const add = (k: string, v: string | HTMLElement) => rows.appendChild(h("div.prop", null, h("span.k", null, k), h("span.v", null, v)));
    add("Nombre", e.name);
    add("Ruta", e.path);
    add("Tipo", e.dir ? "Carpeta" : e.name.includes(".") ? `Archivo .${e.name.slice(e.name.lastIndexOf(".") + 1)}` : "Archivo");
    const size = h("span", null, e.dir ? "Calculando…" : `${fmtSize(e.size)} (${e.size.toLocaleString("es")} bytes)`);
    add("Tamaño", size);
    add("Modificado", e.modified ? new Date(e.modified * 1000).toLocaleString("es") : "—");
    const perms = h("span", null, cid ? "…" : "—");
    const owner = h("span", null, cid ? "…" : "—");
    if (cid) {
      add("Permisos", perms);
      add("Dueño", owner);
    }
    const d = h("div.dialog.small", null, h("h2", null, "Propiedades"), rows,
      h("div.buttons", null,
        h("button.btn", { onclick: () => writeClip(e.path) }, "Copiar ruta"),
        h("span.grow"),
        h("button.btn.primary", { onclick: () => close() }, "Cerrar")));
    const close = modal(d, () => close());
    if (cid) {
      api.sftpPerms(cid, e.path).then((pr) => {
        perms.textContent = `${pr.mode.toString(8).padStart(4, "0")}  ${rwx(pr.mode, e.dir)}`;
        owner.textContent = `${pr.owner}:${pr.group}`;
      }).catch(() => (perms.textContent = owner.textContent = "—"));
      if (e.dir) api.sshExec(cid, `du -sk -- ${q(e.path)} 2>/dev/null | cut -f1`).then((r) => {
        const kb = parseInt(r.output.trim(), 10);
        size.textContent = Number.isFinite(kb) ? `${fmtSize(kb * 1024)}` : "No se pudo calcular";
      }).catch(() => (size.textContent = "No se pudo calcular"));
    } else if (e.dir) {
      api.walkFiles(e.path, 20000).then(async (files) => {
        size.textContent = `${files.length.toLocaleString("es")} archivos`;
      }).catch(() => (size.textContent = "—"));
    }
  }

  private previewTimer = 0;
  private previewFor = "sin pintar";

  /** 2.1: miniaturas de imágenes en la cuadrícula: solo las visibles, de 3 en 3. */
  private thumbs = lazyLoader(3);
  private thumbCache = new Map<string, string>();
  private async loadThumb(p: PaneState, e: Entry, el: HTMLElement) {
    const cid = this.connOf(p);
    const key = `${cid}|${e.path}|${e.modified}`;
    let url = this.thumbCache.get(key);
    if (!url) {
      const ext = THUMB_RE.exec(e.name.toLowerCase())![1];
      const mime = ext === "svg" ? "image/svg+xml" : ext === "jpg" ? "image/jpeg" : ext === "ico" ? "image/x-icon" : `image/${ext}`;
      const b64 = await api.filePeek(cid, e.path, THUMB_MAX).catch(() => "");
      if (!b64) return;
      url = `data:${mime};base64,${b64}`;
      if (this.thumbCache.size > 300) this.thumbCache.clear();
      this.thumbCache.set(key, url);
    }
    if (!el.isConnected) return;
    el.replaceChildren(h("img", { src: url, alt: "", loading: "lazy", decoding: "async" }));
    el.classList.add("img");
  }

  private schedulePreview() {
    clearTimeout(this.previewTimer);
    if (!settings.sftpPreview) return;
    // Al aparecer estrecha los paneles: se espera a que pase un posible doble clic.
    this.previewTimer = window.setTimeout(() => this.renderPreview(), this.previewEl.hidden ? 500 : 180);
  }

  private async renderPreview() {
    const box = this.previewEl;
    if (!settings.sftpPreview) return;
    const p = this.pane();
    const sel = this.selected(p);
    const e = sel.length === 1 ? sel[0] : null;
    const key = e ? `${this.connOf(p)}|${e.path}|${e.modified}` : "";
    if (key === this.previewFor) return;
    this.previewFor = key;
    clear(box);
    // Solo ocupa sitio cuando hay un archivo que enseñar.
    box.hidden = !e || e.dir;
    if (!e || e.dir) return;
    box.appendChild(h("div.pv-head", null, fileIcon(e.name), h("span.pv-name", null, e.name)));
    box.appendChild(h("div.pv-meta", null, `${fmtSize(e.size)} · ${fmtDate(e.modified)}`));
    const cid = this.connOf(p);
    const n = e.name.toLowerCase();
    const img = /\.(png|jpe?g|gif|bmp|webp|svg|ico)$/.exec(n);
    try {
      if (img) {
        if (e.size > 8 * 1024 * 1024) return box.appendChild(h("div.pv-empty", null, "Imagen demasiado grande para la vista previa"));
        const b64 = await api.filePeek(cid, e.path, 8 * 1024 * 1024);
        if (this.previewFor !== key) return;
        const mime = img[1] === "svg" ? "image/svg+xml" : img[1] === "jpg" ? "image/jpeg" : img[1] === "ico" ? "image/x-icon" : `image/${img[1]}`;
        box.appendChild(h("div.pv-img", null, h("img", { src: `data:${mime};base64,${b64}`, alt: e.name })));
        return;
      }
      const b64 = await api.filePeek(cid, e.path, 64 * 1024);
      if (this.previewFor !== key) return;
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      if (bytes.subarray(0, 4096).includes(0)) return box.appendChild(h("div.pv-empty", null, "Archivo binario: sin vista previa"));
      let text = new TextDecoder("utf-8").decode(bytes);
      if (text.includes("�")) text = new TextDecoder("windows-1252").decode(bytes);
      box.appendChild(h("pre.pv-text", null, text + (e.size > bytes.length ? "\n…" : "")));
      // los registros se ven por el final
      if (/\.(log|out|txt)$|log/.test(n) && e.size > bytes.length) box.appendChild(h("div.pv-meta", null, "Se ven los primeros 64 KB · doble clic para abrirlo entero"));
    } catch (er) {
      if (this.previewFor === key) box.appendChild(h("div.pv-empty", null, errMsg(er)));
    }
  }

  private togglePreview() {
    update({ sftpPreview: !settings.sftpPreview });
    this.previewFor = "sin pintar";
    this.render();
    this.schedulePreview();
  }

  // ----- 1.9: refresco automático y seguir a la terminal -----

  private ticks = 0;
  private dragging = false;
  private followSeen = new Map<string, string>();
  homes = new Map<string, string>();

  private visibleNow(): boolean {
    return !document.hidden && this.el.isConnected && this.el.offsetParent !== null;
  }

  private ticking = false;
  private async tick() {
    if (this.ticking || !this.visibleNow() || this.dragging || document.querySelector(".menu, .dialog")) return;
    this.ticking = true;
    try {
      await this.tickNow();
    } finally {
      this.ticking = false;
    }
  }

  private async tickNow() {
    // Escribiendo una ruta a mano: no se cambia de carpeta debajo.
    if (document.activeElement === this.remote.pathInput) return;
    this.ticks++;
    if (this.ticks % 2 === 0) await this.followTerminal();
    const every = settings.sftpAutoRefresh || 0;
    if (every > 0 && this.ticks % every === 0) {
      await this.loadPane(this.local, true);
      await this.loadPane(this.remote, true);
    }
  }

  /** Si hay una terminal SSH del mismo servidor, el panel va a la carpeta en la que está. */
  private async followTerminal() {
    const c = this.current;
    if (!settings.sftpFollow || !c || !this.connected.has(c.id)) return;
    const t = app.ws.allTabs().filter((x) => (x as { type?: string }).type === "terminal" && (x as { conn?: Conn }).conn?.id === c.id)
      .map((x) => x as unknown as { cwdNow(): string | null }).find((x) => x.cwdNow());
    let dir = t?.cwdNow() || "";
    if (!dir) return;
    if (dir === "~" || dir.startsWith("~/")) {
      const home = this.homes.get(c.id);
      if (!home) return;
      dir = home.replace(/\/$/, "") + dir.slice(1);
    }
    if (this.followSeen.get(c.id) === dir) return;
    this.followSeen.set(c.id, dir);
    if (dir !== this.remote.path) this.go(this.remote, dir);
  }

  private paneMenu(p: PaneState, e: Entry | null, x: number, y: number) {
    const items: MenuItem[] = [];
    const cid = this.connOf(p);
    const sel = e ? (this.selected(p).length ? this.selected(p) : [e]) : [];
    if (e && !e.dir) items.push({ label: "Abrir en el editor", key: "Intro", action: () => this.openEntry(p, e) });
    if (e && e.dir) items.push({ label: "Abrir", key: "Intro", action: () => this.go(p, e.path) });
    if (e) {
      const s2s = !!this.leftConn;
      items.push(p.side === "local"
        ? { label: s2s ? "Copiar al servidor de la derecha" : "Subir al servidor", key: "F5", action: () => this.upload() }
        : { label: s2s ? "Copiar al servidor de la izquierda" : "Bajar al equipo", key: "F6", action: () => this.download() });
    }
    if (p.side === "remote" && this.current) {
      const c = this.current;
      const dir = e?.dir ? e.path : p.path;
      if (e && !e.dir) items.push({ label: "Versiones anteriores…", action: async () => {
        const t = await app.ws.openRemote(c.id, c.name, e.path, { asText: true });
        if (t) app.ws.showHistory(t);
      } });
      if (canAdmin(c.id)) items.push({ label: "Abrir como administrador", action: () => (e && !e.dir ? openFileAdmin(c.id, e.path) : openFolderAdmin(c.id, dir)) });
      if (isAdmin(c.id)) items.push({ label: "Volver a mi usuario", action: async () => { await this.selectConn(baseId(c.id)); await this.goRemote(p.path); } });
      if (!e || e.dir) items.push({ label: "Qué llena el disco", action: async () => (await import("./diskview")).openDisk(c, dir) });
    }
    const view: MenuItem[] = [];
    if (e && p.side === "remote" && !e.dir && this.current) {
      const c = this.current;
      view.push({ label: "Visor de registros", action: async () => {
        setMode("editor");
        (await import("./logview")).openLogRemote(c.id, c.name, e.path);
      } });
      view.push({ label: "En directo (tail -F)", action: async () => {
        setMode("editor");
        (await import("./terminal")).openTail(c.id, e.path);
      } });
    }
    if (e && !e.dir && extra("hex")) {
      const c = p.side === "remote" ? this.current : null;
      view.push({ label: "En hexadecimal", action: async () => {
        setMode("editor");
        (await import("./hexview")).openHex(c?.id || "", c?.name || "", e.path);
      } });
    }
    if (e && p.side === "remote" && e.dir && this.current) {
      const c = this.current;
      view.push({ label: "Como carpeta del editor", action: () => {
        setMode("editor");
        app.sidebar.openRemoteFolder(c.id, c.name, e.path);
      } });
    }
    if (view.length) items.push({ label: "Abrir con", items: view });
    const cmp: MenuItem[] = [];
    if (e && p.side === "remote" && !e.dir && this.current) {
      const c = this.current;
      cmp.push({ label: "Con el mismo en otra conexión…", action: async () => {
        const m = await import("./compare");
        const pick = await m.pickRemoteFile(`Comparar «${e.name}» con…`, e.path, c.id);
        if (!pick || !(await this.ensureConnected(pick.connId))) return;
        setMode("editor");
        await m.compareEntries({ path: e.path, remote: true, connId: c.id }, { path: pick.path, remote: true, connId: pick.connId });
      } });
      cmp.push({ label: "Con un archivo local…", action: async () => {
        const lp = await openDialog({ title: `Comparar «${e.name}» con`, defaultPath: this.local.path || undefined });
        if (typeof lp !== "string") return;
        setMode("editor");
        (await import("./compare")).compareEntries({ path: lp, remote: false }, { path: e.path, remote: true, connId: c.id });
      } });
    }
    if ((e?.dir || !e) && extra("dirCompare")) {
      const c = p.side === "remote" ? this.current : null;
      const path = e ? e.path : p.path;
      cmp.push({ label: "Carpeta con…", action: async () => {
        setMode("editor");
        (await import("./dircompare")).compareFolderWith({ conn: c?.id || "", path });
      } });
    }
    if (cmp.length) items.push({ label: "Comparar", items: cmp });
    if (cid && e) {
      const zip: MenuItem[] = [
        { label: "En .tar.gz", action: () => this.compress(p, sel, "tgz") },
        { label: "En .zip", action: () => this.compress(p, sel, "zip") },
      ];
      if (!e.dir && /\.(tar\.gz|tgz|tar|tar\.bz2|tbz2?|tar\.xz|txz|zip|gz)$/i.test(e.name)) zip.unshift({ label: "Descomprimir aquí", action: () => this.extract(p, e) }, { label: "", separator: true });
      items.push({ label: "Comprimir", items: zip });
    }
    if (e) {
      items.push({ label: "", separator: true });
      items.push({ label: "Renombrar", key: "F2", action: () => this.renameSel() });
      items.push({ label: "Eliminar", key: "Supr", action: () => this.deleteSel() });
      items.push({ label: cid ? "Copiar ruta del servidor" : "Copiar ruta", action: () => writeClip(sel.map((x) => x.path).join("\n")) });
      if (cid) items.push({ label: "Permisos", items: [
        { label: sel.length > 1 ? `Cambiar permisos de ${sel.length} elementos…` : "Cambiar permisos…", action: () => this.chmodDialog(cid, sel, p) },
        { label: "", separator: true },
        { label: "Hacer ejecutable (+x)", action: () => this.chmodBits(cid, sel, p, 0o111, true) },
        { label: "Quitar ejecución (−x)", action: () => this.chmodBits(cid, sel, p, 0o111, false) },
        { label: "Solo el propietario puede leer (600 / 700)", action: () => this.chmodBits(cid, sel, p, 0o077, false) },
      ] });
      items.push({ label: "Propiedades", action: () => this.properties(p, e) });
    } else {
      items.push({ label: cid ? "Copiar ruta del servidor" : "Copiar ruta", action: () => writeClip(p.path) });
    }
    items.push({ label: "", separator: true });
    items.push({ label: "Nueva carpeta", key: "F7", action: () => this.newFolder() });
    items.push({ label: "Actualizar", key: "Ctrl+R", action: () => this.loadPane(p) });
    contextMenu(x, y, items);
  }

  /** 2.1: añade o quita bits en varios a la vez, respetando los permisos de cada uno. */
  private async chmodBits(connId: string, items: Entry[], p: PaneState, bits: number, add: boolean) {
    let n = 0;
    for (const it of items) {
      try {
        const pr = await api.sftpPerms(connId, it.path);
        const m = add ? pr.mode | bits : pr.mode & ~bits;
        if (m !== pr.mode) n += await api.sftpChmod(connId, [it.path], m & 0o7777, false);
      } catch (e) {
        toast(`${it.name}: ${errMsg(e)}`, "error");
      }
    }
    toast(n ? `Permisos cambiados en ${n} elemento${n === 1 ? "" : "s"}` : "No había nada que cambiar", "info");
    this.loadPane(p);
  }

  /** Permisos con casillas (chmod), como WinSCP. */
  private async chmodDialog(connId: string, items: Entry[], p: PaneState) {
    let mode = 0o644;
    let owner = "";
    try {
      const pr = await api.sftpPerms(connId, items[0].path);
      mode = pr.mode;
      owner = `${pr.owner}:${pr.group}`;
    } catch (e) {
      toast(errMsg(e), "error");
      return;
    }
    const bits: [string, number][][] = [
      [["Leer", 0o400], ["Escribir", 0o200], ["Ejecutar", 0o100]],
      [["Leer", 0o040], ["Escribir", 0o020], ["Ejecutar", 0o010]],
      [["Leer", 0o004], ["Escribir", 0o002], ["Ejecutar", 0o001]],
    ];
    const special: [string, number][] = [["SUID", 0o4000], ["SGID", 0o2000], ["Sticky", 0o1000]];
    const boxes: [HTMLInputElement, number][] = [];
    const octal = h("input.input", { value: "", style: { width: "90px", fontFamily: "var(--font-mono)" }, "aria-label": "Permisos en octal" }) as HTMLInputElement;
    const box = (bit: number) => {
      const c = h("input", { type: "checkbox", checked: (mode & bit) !== 0, style: { width: "16px", height: "16px", accentColor: "var(--accent)" } }) as HTMLInputElement;
      boxes.push([c, bit]);
      c.onchange = () => {
        mode = c.checked ? mode | bit : mode & ~bit;
        syncOctal();
      };
      return c;
    };
    const syncOctal = () => (octal.value = mode.toString(8).padStart(4, "0"));
    octal.oninput = () => {
      const v = parseInt(octal.value, 8);
      if (!Number.isFinite(v) || v < 0 || v > 0o7777) return;
      mode = v;
      boxes.forEach(([c, b]) => (c.checked = (mode & b) !== 0));
    };
    const grid = h("table.perm-grid", null,
      h("tr", null, h("th"), h("th", null, "Leer"), h("th", null, "Escribir"), h("th", null, "Ejecutar")),
      ...["Propietario", "Grupo", "Otros"].map((who, i) => h("tr", null, h("th", null, who), ...bits[i].map(([, b]) => h("td", null, box(b))))));
    const spec = h("div", { style: { display: "flex", gap: "14px" } }, ...special.map(([l, b]) => h("label", { style: { display: "flex", gap: "6px", alignItems: "center" } }, box(b), l)));
    const anyDir = items.some((x) => x.dir);
    const rec = h("input", { type: "checkbox", style: { width: "16px", height: "16px", accentColor: "var(--accent)" } }) as HTMLInputElement;
    syncOctal();
    const what = items.length === 1 ? `«${items[0].name}»` : `${items.length} elementos`;
    const ok = await new Promise<boolean>((resolve) => {
      const fin = (v: boolean) => {
        close();
        resolve(v);
      };
      const d = h("div.dialog", null,
        h("h2", null, `Permisos de ${what}`),
        h("p.meta", null, `Propietario: ${owner}`),
        grid, spec,
        h("label.field-label", null, "En octal", octal),
        anyDir ? h("label", { style: { display: "flex", gap: "8px", alignItems: "center" } }, rec, "Aplicar también a todo lo que hay dentro (en carpetas se deja «entrar» donde hay «leer»)") : null,
        h("div.buttons", null, h("span.grow"),
          h("button.btn", { onclick: () => fin(false) }, "Cancelar"),
          h("button.btn.primary", { onclick: () => fin(true) }, "Aplicar")));
      const close = modal(d, () => fin(false));
    });
    if (!ok) return;
    try {
      const n = await api.sftpChmod(connId, items.map((x) => x.path), mode, rec.checked);
      toast(`Permisos ${mode.toString(8).padStart(4, "0")} aplicados a ${n} ${n === 1 ? "elemento" : "elementos"}`);
      await this.loadPane(p);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  handleKey(e: KeyboardEvent): boolean {
    if ((e.target as HTMLElement).tagName === "INPUT") return false;
    const ctrl = e.ctrlKey;
    if (e.key === "F5") this.upload();
    else if (e.key === "F6") this.download();
    else if (e.key === "F7") this.newFolder();
    else if (e.key === "F2") this.renameSel();
    else if (e.key === "Delete") this.deleteSel();
    else if (ctrl && e.shiftKey && e.key.toLowerCase() === "s") this.syncFolders();
    else if (ctrl && e.key.toLowerCase() === "r") this.loadPane(this.pane());
    else if (e.key === "Backspace") this.go(this.pane(), this.parent(this.pane()));
    else if (e.key === "Enter") {
      const [x] = this.selected(this.pane());
      if (x) this.openEntry(this.pane(), x);
    } else if (e.key === "Tab") this.setFocus(this.focused === "local" ? "remote" : "local");
    else if (ctrl && e.key.toLowerCase() === "a") {
      const p = this.pane();
      this.visible(p).forEach((x) => p.sel.add(x.path));
      this.markSel(p);
      this.renderStatus();
      this.schedulePreview();
    } else return false;
    return true;
  }

  // ----- cola de transferencias -----

  private queueTimer = 0;
  private reloadTimer = 0;
  private reloadSides = new Set<PaneState>();

  /** Repinta la cola como mucho 4 veces por segundo (con archivos pequeños llegan cientos de avisos). */
  private queueSoon() {
    if (!this.queueTimer) this.queueTimer = window.setTimeout(() => {
      this.queueTimer = 0;
      this.showProgress();
    }, 250);
  }

  /** Vuelve a leer los paneles de destino, una sola vez aunque terminen muchas a la vez. */
  private reloadSoon(...ps: PaneState[]) {
    ps.forEach((p) => this.reloadSides.add(p));
    clearTimeout(this.reloadTimer);
    this.reloadTimer = window.setTimeout(() => {
      for (const p of this.reloadSides) this.loadPane(p, true);
      this.reloadSides.clear();
    }, 300);
  }

  private onProgress(p: Progress) {
    const before = this.transfers.get(p.id)?.state;
    this.transfers.set(p.id, p);
    if (before === p.state && p.state === "running") return this.queueSoon();
    this.showProgress();
    if (p.state === "done") {
      // refresca el panel de destino
      if (p.direction === "up" && this.current) this.reloadSoon(this.remote);
      if (p.direction === "down") this.reloadSoon(this.local);
      if (p.direction === "s2s") this.reloadSoon(this.local, this.remote);
    }
    if (p.state === "error") toast(`${p.name}: ${p.message}`, "error");
    if (before !== p.state) this.keepFailed(p);
  }

  /** Lo que no ha llegado se queda en «Por resolver» hasta que llega o se cancela. */
  private keepFailed(p: Progress) {
    const id = `envio:${p.id}`;
    const did = p.direction === "up" ? "subido" : p.direction === "down" ? "bajado" : "copiado";
    if (p.state === "error") {
      const pct = p.total && p.done ? ` Se quedó al ${Math.floor((p.done / p.total) * 100)} %.` : "";
      // Si el servidor no deja sustituirlo, reintentar daría lo mismo: se decide en la cola.
      pend({ id, icon: p.direction === "down" ? I.download : I.upload, tone: "bad", title: `${p.name} no se ha ${did}`, sub: `${p.message}${pct}`, label: p.canOverwrite ? "Ver" : "Reintentar",
        run: () => (p.canOverwrite ? import("./filestab").then((m) => m.openFiles(this.current?.id || "")) : api.transferResume(p.id)).catch((e) => toast(errMsg(e), "error")) });
      noteAway({ key: id, icon: I.alert, tone: "bad", title: `${p.name} no se ha ${did}`, sub: p.message });
    } else if (p.state === "done") {
      unpend(id, `${p.name} ${did}`);
      // Mil archivos son una sola línea al volver.
      let n = 0;
      updateAway(`envios:${did}`, (e) => ({ title: `${(n = (parseInt(e.sub) || 1) + 1)} archivos, el último ${p.name}`, sub: `${n} ${did}s` }));
      if (!n) noteAway({ key: `envios:${did}`, icon: I.check, tone: "ok", title: `${p.name} ${did}`, sub: "" });
    } else if (p.state === "cancelled") unpend(id);
  }

  /** Las de esta tanda, para saber al final si han llegado todas. */
  private batch = new Set<number>();

  private showProgress() {
    this.renderQueue();
    // 1.9: las transferencias también salen en las tareas de la barra de título.
    const act = [...this.transfers.values()].filter((t) => t.state === "running" || t.state === "queued");
    act.forEach((t) => this.batch.add(t.id));
    if (act.length) {
      const total = act.reduce((a, t) => a + t.total, 0);
      const done = act.reduce((a, t) => a + t.done, 0);
      const speed = act.reduce((a, t) => a + (t.state === "running" ? t.speed : 0), 0);
      setTask({
        id: "transfers",
        label: act.length === 1 ? `${act[0].direction === "down" ? "Bajando" : "Subiendo"} ${act[0].name}` : `${act.length} transferencias`,
        detail: speed ? `${fmtSize(speed)}/s` : undefined,
        progress: total ? done / total : null,
        cancel: () => act.forEach((t) => api.transferCancel(t.id).catch(() => {})),
      });
      setTransferFrac(total ? done / total : 0);
    } else {
      endTask("transfers");
      const ok = this.batch.size > 0 && [...this.batch].every((id) => this.transfers.get(id)?.state === "done");
      if (ok) {
        const list = [...this.batch].map((id) => this.transfers.get(id)!);
        const up = list[0].direction !== "down";
        islaFlash({ icon: I.check, tone: "ok", title: list.length === 1 ? `${up ? "Subido" : "Bajado"} ${list[0].name}` : `${list.length} transferencias terminadas`, actions: [["Ver", () => import("./filestab").then((m) => m.openFiles())]] }, 4000);
      }
      this.batch.clear();
      setTransferFrac(null, ok);
    }
  }

  private renderQueue() {
    const q = this.queueEl;
    clear(q);
    q.classList.toggle("collapsed", this.queueCollapsed);
    const all = [...this.transfers.values()].sort((a, b) => b.id - a.id);
    q.classList.toggle("q-empty", !all.length);
    const active = all.filter((t) => t.state === "running" || t.state === "queued" || t.state === "paused");
    const head = h("div.queue-head", null,
      h("span", null, "Transferencias"),
      h("span.meta", null, all.length ? `${all.length - active.length} de ${all.length}` : "Sin transferencias"),
      h("span.grow"),
      all.some((t) => t.state === "done" || t.state === "cancelled") ? h("button.btn.small", { onclick: () => {
        for (const [id, t] of this.transfers) if (t.state === "done" || t.state === "cancelled") this.transfers.delete(id);
        this.renderQueue();
      } }, "Limpiar terminadas") : null,
      iconButton(this.queueCollapsed ? I.up(12) : I.down(12), this.queueCollapsed ? "Mostrar" : "Ocultar", null, () => {
        this.queueCollapsed = !this.queueCollapsed;
        this.renderQueue();
      }, "icon-btn"),
    );
    q.appendChild(head);
    if (this.queueCollapsed) return;
    const list = h("div.queue-list");
    for (const t of all) {
      const pct = t.total ? Math.round((t.done / t.total) * 100) : t.state === "done" ? 100 : 0;
      const files = t.filesTotal > 1 ? ` · ${t.filesDone}/${t.filesTotal} archivos` : "";
      const speed = t.state === "running" && t.speed ? ` · ${fmtSize(t.speed)}/s` : "";
      const stateText = { queued: "En cola", running: `${pct} %`, paused: `En pausa · ${pct} %`, done: "Completado", error: "Error", cancelled: "Cancelado" }[t.state];
      const actions = h("span.qactions");
      if (t.state === "running" || t.state === "queued") actions.append(iconButton(I.pause, "Pausar", null, () => api.transferPause(t.id).catch((e) => toast(errMsg(e), "error")), "icon-btn"));
      if (t.state === "paused") actions.append(iconButton(I.resume, "Reanudar (sigue donde se quedó)", null, () => api.transferResume(t.id).catch((e) => toast(errMsg(e), "error")), "icon-btn"));
      // 2.3.1: el servidor no deja sustituirlo de golpe (otro dueño, carpeta sin permiso…).
      if (t.state === "error" && t.canOverwrite) actions.append(h("button.btn.small", { onclick: async () => {
        if (await confirm(`¿Escribir encima de ${t.name}?`, `${t.message}\n\nAntes se guarda en este equipo una copia de lo que hay ahora. Si se corta la conexión, el archivo del servidor puede quedar a medias.`, "Escribir encima", true)) api.transferResume(t.id, true).catch((e) => toast(errMsg(e), "error"));
      } }, "Escribir encima…"));
      if (t.state === "error") actions.append(iconButton(I.retry, "Reintentar (sigue donde se quedó)", null, () => api.transferResume(t.id).catch((e) => toast(errMsg(e), "error")), "icon-btn"));
      if (t.state === "running" || t.state === "queued" || t.state === "paused" || t.state === "error") actions.append(iconButton(I.x, "Cancelar", null, () => api.transferCancel(t.id), "icon-btn"));
      // 2.3: la que está en marcha se ve de lejos, en el color del cliente.
      if (t.state === "running") {
        const left = t.speed && t.total > t.done ? Math.ceil((t.total - t.done) / t.speed) : 0;
        const eta = left > 90 ? `, quedan ${Math.round(left / 60)} min` : left ? `, quedan ${left} s` : "";
        list.appendChild(h("div.qrow.live", { title: `→ ${t.dest}${files}${speed}` },
          svg(t.direction === "up" ? I.upload : I.download),
          h("span.qname", null, `${t.direction === "up" ? "Subiendo" : "Bajando"} ${t.name}`),
          h("div.bar", null, h("i", { style: { width: `${pct}%` } })),
          h("span.qdest", null, `${pct} %${eta}`),
          actions));
        continue;
      }
      list.appendChild(h("div.qrow", { title: t.message || "" },
        svg(t.direction === "up" ? I.upload : I.download),
        h("span.qname", null, t.name),
        h("span.qdest", null, `→ ${t.dest}${files}${speed}`),
        h(`span.qstate.${t.state}`, null, stateText),
        actions,
      ));
    }
    q.appendChild(list);
  }

  /** 2.1: accesos tipo Finder en «Este equipo» (Inicio, Escritorio, Documentos, Descargas, capturas). */
  private favs: [string, string][] | null = null;
  private favsBar(): HTMLElement {
    const bar = h("div.pfavs", { role: "toolbar", "aria-label": "Carpetas favoritas" });
    const fill = () => {
      clear(bar);
      for (const [label, path] of this.favs || []) {
        bar.appendChild(h(`button.pfav${samePath(this.local.path, path) ? ".on" : ""}`, { onclick: () => this.go(this.local, path), title: path }, label));
      }
    };
    if (this.favs) fill();
    else {
      (async () => {
        const P = await import("@tauri-apps/api/path");
        const safe = async (f: () => Promise<string>) => f().catch(() => "");
        const [home, desk, docs, down] = await Promise.all([safe(api.homeDir), safe(P.desktopDir), safe(P.documentDir), safe(P.downloadDir)]);
        const list: [string, string][] = [["Inicio", home], ["Escritorio", desk], ["Documentos", docs], ["Descargas", down]];
        if (docs) list.push(["Capturas", joinLocal(joinLocal(docs, "Drakode"), "capturas")]);
        this.favs = list.filter(([, p]) => !!p);
        fill();
      })().catch(() => {});
    }
    return bar;
  }

  // ----- pintar -----

  render() {
    this.renderToolbar();
    clear(this.panesEl);
    // 1.5: el panel izquierdo puede ser este equipo u otro servidor conectado.
    const leftSel = h("select.pane-src", { "aria-label": "Qué se ve en el panel izquierdo", "data-tip": "Elige otro servidor para copiar de servidor a servidor" },
      h("option", { value: "" }, "Este equipo"),
      ...this.sshConns().filter((c) => this.connected.has(c.id)).map((c) => h("option", { value: c.id, selected: c.id === this.leftConn }, displayName(c.name)))) as HTMLSelectElement;
    leftSel.onchange = async () => {
      this.leftConn = leftSel.value;
      if (this.leftConn) {
        this.local.path = (await api.sftpRealpath(this.leftConn, ".").catch(() => "/")) || "/";
      } else this.local.path = (await api.homeDir()) || "C:\\";
      this.render();
      await this.loadPane(this.local);
    };
    // 1.9: el servidor se elige aquí (sin una segunda lista de conexiones).
    const ssh = this.sshConns().slice().sort((a, b) => displayName(a.name).localeCompare(displayName(b.name), "es"));
    const rightSel = h("select.pane-src", { "aria-label": "Servidor del panel derecho" },
      this.current ? null : h("option", { value: "", selected: true }, "Elige un servidor…"),
      ...ssh.map((c) => h("option", { value: c.id, selected: c.id === this.current?.id }, `${this.connected.has(c.id) ? "● " : ""}${displayName(c.name)}`))) as HTMLSelectElement;
    rightSel.onchange = () => rightSel.value && this.selectConn(rightSel.value);
    const tools = (p: PaneState) => h("div.pane-tools", null,
      iconButton(I.arrowUp, "Subir una carpeta", "Retroceso", () => this.go(p, this.parent(p)), "icon-btn"),
      iconButton(I.refresh, "Actualizar", "Ctrl+R", () => this.loadPane(p), "icon-btn"),
      iconButton(I.newFolder, "Nueva carpeta", "F7", () => {
        this.setFocus(p.side);
        this.newFolder();
      }, "icon-btn"),
      iconButton(settings.showHidden ? I.eye : I.eyeOff, settings.showHidden ? "Ocultar archivos ocultos" : "Mostrar archivos ocultos", null, () => {
        update({ showHidden: !settings.showHidden });
        this.render();
        this.loadPane(this.local);
        this.loadPane(this.remote);
      }, `icon-btn${settings.showHidden ? ".on" : ""}`),
      p.filterInput);
    const pathRow = (p: PaneState, extraBtn?: HTMLElement | null) => {
      const dd = iconButton(I.chevronDown, "Carpetas", null, () => this.foldersMenu(p, dd), "icon-btn");
      return h("div.pane-path", null, h("div.ppbox", null, p.pathInput, p.crumbs), dd, extraBtn || null);
    };
    const localHead = h("div.pane-head", null, svg(this.leftConn ? I.servers : I.pc), leftSel, h("span.grow"), tools(this.local));
    const localPath = pathRow(this.local, this.leftConn ? null : iconButton(I.folder, "Elegir carpeta de Windows", null, async () => {
      const d = await openDialog({ directory: true, defaultPath: this.local.path });
      if (typeof d === "string") this.go(this.local, d);
    }, "icon-btn"));
    const on = !!this.current && this.connected.has(this.current.id);
    const remoteHead = h("div.pane-head", null, svg(I.servers), rightSel,
      on ? h("span.dot.on", { "aria-label": "Conectado" }) : null,
      on ? iconButton(I.power, "Desconectar", null, () => this.disconnect(this.current!.id), "icon-btn") : null,
      h("span.grow"), tools(this.remote));
    const remotePath = pathRow(this.remote, iconButton(I.follow, settings.sftpFollow ? "Sigue a la terminal SSH (clic para dejar de seguir)" : "Seguir la carpeta de la terminal SSH", null, () => {
      update({ sftpFollow: !settings.sftpFollow });
      this.followSeen.clear();
      this.render();
    }, `icon-btn${settings.sftpFollow ? ".on" : ""}`));
    clear(this.local.el);
    this.local.el.append(localHead, localPath, this.leftConn ? "" : this.favsBar(), this.local.list);
    clear(this.remote.el);
    this.remote.el.append(remoteHead, remotePath, this.remote.list);
    const row = h("div.panes-row", null, this.local.el, this.remote.el, settings.sftpPreview ? this.previewEl : null);
    this.panesEl.append(row, this.queueEl);
    this.renderPane(this.local);
    if (on) this.renderPane(this.remote);
    else {
      clear(this.remote.list);
      this.remote.pathInput.value = "";
      this.remote.list.appendChild(h("div.empty", { style: { height: "100%" } }, this.conns.length ? "Elige un servidor arriba, o abre uno desde el árbol de Conexiones" : "Crea una conexión para empezar"));
    }
    this.setFocus(this.focused);
    // Sin nada elegido todavía, la vista previa salía como un hueco vacío.
    if (settings.sftpPreview && !this.previewEl.childElementCount) this.renderPreview();
    this.renderQueue();
  }

  private renderToolbar() {
    const el = this.toolbarEl;
    clear(el);
    const B = (icon: string, label: string, key: string | null, fn: () => void, cls = "tb") => el.appendChild(iconButton(icon, label, key, fn, cls));
    B(I.upload, "Subir al servidor", "F5", () => this.upload());
    B(I.download, "Bajar al equipo", "F6", () => this.download());
    B(I.sync, "Sincronizar carpetas (vista previa antes de copiar)", "Ctrl+Mayús+S", () => this.syncFolders());
    el.appendChild(h("span.sep"));
    B(I.rename, "Renombrar", "F2", () => this.renameSel());
    B(I.trash, "Eliminar", "Supr", () => this.deleteSel());
    B(I.props, "Propiedades", null, () => {
      const [x] = this.selected(this.pane());
      if (x) this.properties(this.pane(), x);
      else toast("Elige un archivo o carpeta");
    });
    el.appendChild(h("span.grow"));
    B(settings.sftpGrid ? I.list : I.grid, settings.sftpGrid ? "Ver en lista" : "Ver en cuadrícula con miniaturas", null, () => {
      update({ sftpGrid: !settings.sftpGrid });
      this.render();
    });
    B(I.panel, settings.sftpPreview ? "No enseñar la vista previa al elegir un archivo" : "Enseñar la vista previa al elegir un archivo", null, () => this.togglePreview(), `tb${settings.sftpPreview ? ".on" : ""}`);
  }

  renderStatus() {
    const sb = this.statusEl;
    clear(sb);
    const c = this.current;
    sb.appendChild(h("span.path", null, c && this.connected.has(c.id)
      ? `SFTP · ${c.user}@${c.host}:${c.port} · ${c.auth === "key" ? "clave " + basename(c.keyPath) : "contraseña"}`
      : "Sin conexión"));
    sb.appendChild(h("span.grow"));
    const p = this.pane();
    const sel = this.selected(p);
    if (sel.length) sb.appendChild(h("span.sb", null, `${sel.length} ${sel.length === 1 ? "elemento seleccionado" : "elementos seleccionados"} · ${fmtSize(sel.reduce((a, e) => a + e.size, 0))}`));
  }

  setStatus(text: string) {
    clear(this.statusEl);
    this.statusEl.appendChild(h("span.path", null, text));
  }

  get statusbar() {
    return this.statusEl;
  }

  /** Pregunta antes de cerrar con transferencias en curso. */
  async confirmQuit(): Promise<boolean> {
    const busy = [...this.transfers.values()].filter((t) => t.state === "running" || t.state === "queued" || t.state === "paused").length;
    if (!busy) return true;
    return ask("Hay transferencias en curso", `Quedan ${busy}. Si cierras Drakode se cancelan.`, [
      { label: "Seguir", value: false, primary: true },
      { label: "Cerrar igualmente", value: true, danger: true },
    ], false);
  }
}
