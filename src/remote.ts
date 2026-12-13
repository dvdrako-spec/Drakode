// Archivos remotos: conexiones SFTP, dos paneles tipo WinSCP y cola de transferencias.
import { writeClip } from "./clip";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api, Conn, emptyConn, Entry, Progress, SshHost, TransferReq } from "./api";
import { app } from "./app";
import { setMode } from "./chrome";
import { I } from "./icons";
import { extra, settings, update } from "./settings";
import { ask, confirm, contextMenu, iconButton, MenuItem, modal, prompt, toast } from "./ui";
import { fileIcon, folderIcon } from "./fileicon";
import { displayName } from "./names";
import { endTask, setTask } from "./tasks";
import { markFailed, markOk } from "./connstate";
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
  crumbsEl: HTMLElement;
  editingPath: boolean;
  filterInput: HTMLInputElement;
  /** Filtro por nombre (en minúsculas). */
  filter: string;
  /** Firma de lo leído (para no repintar si no cambió nada). */
  sig: string;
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

/** Segundos restantes → "12 s", "2 m 15 s", "1 h 4 m". */
function fmtEta(secs: number): string {
  if (!Number.isFinite(secs) || secs <= 0) return "";
  const s = Math.ceil(secs);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} m ${s % 60} s`;
  const hh = Math.floor(m / 60);
  return `${hh} h ${m % 60} m`;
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
    this.previewEl = h("aside.fpreview", { "aria-label": "Vista previa" });
    this.queueEl = h("section.queue", { "aria-label": "Transferencias" });
    this.statusEl = h("div.statusbar");
    this.el = h("div.remote", null, this.panesEl);
    this.local = this.makePane("local");
    this.remote = this.makePane("remote");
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
    this.conns = await api.connList().catch(() => this.conns);
    if (this.current) this.current = this.conns.find((c) => c.id === this.current!.id) || null;
    this.onConnChange();
  }

  /** Solo las conexiones SSH tienen archivos y terminal. */
  sshConns(): Conn[] {
    return this.conns.filter((c) => (c.protocol || "ssh") === "ssh");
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

  async ensureConnected(id: string): Promise<boolean> {
    if (this.connected.has(id)) {
      try {
        await api.sftpConnect(id);
        return true;
      } catch {}
    }
    return this.connect(id);
  }

  async connect(id: string, secret?: string, accept?: string, depth = 0): Promise<boolean> {
    const c = this.conns.find((x) => x.id === id);
    if (!c) return false;
    if ((c.protocol || "ssh") !== "ssh") {
      toast(`«${c.name}» no es una conexión SSH`);
      return false;
    }
    this.setStatus(`Conectando con ${c.name}…`);
    try {
      const r = await api.sftpConnect(id, secret, accept, settings.keepAlive ?? 30);
      this.connected.add(id);
      markOk(id);
      this.onConnChange();
      const bad = r.tunnels.filter((t) => !t.ok);
      if (bad.length) toast(bad.map((t) => `${t.label}: ${t.error}`).join("\n"), "error", 9000);
      else if (r.tunnels.length) toast(`Túneles abiertos: ${r.tunnels.map((t) => t.label).join(" · ")}`, "info", 5000);
      this.homes.set(id, r.home);
      if (!this.current || this.current.id === id || !this.connected.has(this.current.id)) {
        this.current = c;
        this.remote.path = r.home;
        await this.loadPane(this.remote);
      }
      this.render();
      app.toolbar.render();
      return true;
    } catch (e) {
      const code = errCode(e);
      const msg = errMsg(e);
      this.setStatus("");
      if (code === "need_jump" && depth < 8) {
        const j = this.conns.find((x) => x.id === msg);
        if (!j) {
          toast("El bastión de esta conexión ya no existe. Edítala y elige otro.", "error");
          return false;
        }
        this.setStatus(`Conectando primero con el bastión ${j.name}…`);
        if (!(await this.connect(j.id, undefined, undefined, depth + 1))) return false;
        return this.connect(id, secret, accept, depth + 1);
      }
      if (code === "hostkey_unknown" || code === "hostkey_changed") {
        const [fp, old] = msg.split("|");
        const ok = await this.askHostKey(c, fp, code === "hostkey_changed" ? old : undefined);
        if (ok) return this.connect(id, secret, fp);
        return false;
      }
      if (code === "need_secret" || code === "auth_failed") {
        // 1.7: con Bitwarden, decir por qué se pide a mano y ofrecer arreglarlo;
        // si el equipo rechaza la de Bitwarden, sincronizar y reintentar una vez.
        if (c.auth !== "key" && c.secretSource === "bitwarden" && !secret && depth < 6) {
          const bw = await import("./bwkey");
          const r = code === "auth_failed" ? await bw.onAuthFailed(c) : await bw.explainAndFix(c);
          if (r === "cancel") return false;
          if (r === "retry") return this.connect(id, undefined, accept, depth + 1);
        }
        const label = c.auth === "key" ? `Frase de paso de la clave (${basename(c.keyPath)})` : `Contraseña de ${c.user ? c.user + "@" : ""}${c.host}`;
        const s = await prompt(`Conectar con ${c.name}`, code === "auth_failed" ? `${msg}. ${label}` : `${label}. No se guarda.`, "", { password: true, okLabel: "Conectar" });
        if (s === null) return false;
        return this.connect(id, s, accept);
      }
      if (unreachable(code, msg)) {
        markFailed(id, "No llega al equipo (¿VPN o IP?)");
        toast(`No llega a ${c.name} (${c.host}:${c.port}). ¿Está conectada la VPN del cliente? ¿Es correcta la IP?\n${msg}`, "error", 9000);
        return false;
      }
      markFailed(id, msg);
      toast(msg, "error");
      return false;
    }
  }

  askHostKey(c: Conn, fp: string, old?: string): Promise<boolean> {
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
        old ? h("div.hk-warn", null,
          h("b", null, "Puede ser normal o puede ser un ataque:"),
          h("ul", null,
            h("li", null, "Normal: el equipo se reinstaló, se cambió su IP a otro equipo o se regeneraron sus claves."),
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
    const pathInput = h("input.ppath", { spellcheck: false, "aria-label": "Ruta", "data-tip": "Escribe una ruta · Tab completa el nombre de la carpeta", style: { display: "none" } }) as HTMLInputElement;
    const crumbsEl = h("div.pcrumbs", { role: "navigation", "aria-label": "Ruta de carpetas", "data-tip": "Clic en una carpeta para ir · Clic fuera o Ctrl+L para escribir ruta" });
    const filterInput = h("input.pfilter", { spellcheck: false, placeholder: "Filtrar", "aria-label": "Filtrar por nombre" }) as HTMLInputElement;
    const el = h("section.pane", { "aria-label": side === "local" ? "Este equipo" : "Servidor" });
    const p: PaneState = { side, path: "", entries: [], sel: new Set(), anchor: "", el, list, pathInput, crumbsEl, editingPath: false, filterInput, filter: "", sig: "" };
    crumbsEl.addEventListener("click", (e) => {
      if (e.target === crumbsEl) this.editPath(p);
    });
    pathInput.addEventListener("blur", () => {
      this.stopEditPath(p);
    });
    pathInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        p.path = pathInput.value.trim();
        this.stopEditPath(p);
        this.loadPane(p);
      } else if (e.key === "Tab" && !e.shiftKey) {
        e.preventDefault();
        this.completePath(p);
      } else if (e.key === "Escape") {
        pathInput.value = p.path;
        this.stopEditPath(p);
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
      if (from && from !== side) {
        e.preventDefault();
        const src = from === "local" ? this.local : this.remote;
        this.transfer(src, this.selected(src), p.path);
      }
    });
    return p;
  }

  private editPath(p: PaneState) {
    p.editingPath = true;
    p.crumbsEl.style.display = "none";
    p.pathInput.style.display = "";
    p.pathInput.value = p.path;
    p.pathInput.focus();
    p.pathInput.select();
  }

  private stopEditPath(p: PaneState) {
    if (!p.editingPath) return;
    p.editingPath = false;
    p.pathInput.style.display = "none";
    p.crumbsEl.style.display = "";
    this.renderBreadcrumbs(p);
  }

  private renderBreadcrumbs(p: PaneState) {
    clear(p.crumbsEl);
    const raw = p.path || "";
    if (!raw) {
      p.crumbsEl.appendChild(h("span.pcrumb-empty", null, "Sin ruta"));
      return;
    }
    const isRemote = !!this.connOf(p);
    const segs: { label: string; target: string }[] = [];
    if (isRemote || raw.startsWith("/")) {
      segs.push({ label: "/", target: "/" });
      const parts = raw.split("/").filter(Boolean);
      let acc = "";
      for (const part of parts) {
        acc += "/" + part;
        segs.push({ label: part, target: acc });
      }
    } else {
      const norm = raw.replace(/\//g, "\\");
      const m = /^([a-zA-Z]:)\\?(.*)$/.exec(norm);
      if (m) {
        const drive = m[1] + "\\";
        segs.push({ label: m[1], target: drive });
        const parts = m[2].split("\\").filter(Boolean);
        let acc = drive;
        for (const part of parts) {
          acc = acc.endsWith("\\") ? acc + part : acc + "\\" + part;
          segs.push({ label: part, target: acc });
        }
      } else {
        segs.push({ label: raw, target: raw });
      }
    }
    segs.forEach((s, idx) => {
      if (idx > 0) p.crumbsEl.appendChild(h("span.pcrumb-sep", null, "›"));
      const last = idx === segs.length - 1;
      p.crumbsEl.appendChild(h(`button.pcrumb${last ? ".last" : ""}`, {
        type: "button",
        title: s.target,
        onclick: (e: MouseEvent) => {
          e.stopPropagation();
          if (last) this.editPath(p);
          else this.go(p, s.target);
        },
      }, s.label));
    });
    // Mantener visible el final de la ruta en rutas largas.
    p.crumbsEl.scrollLeft = p.crumbsEl.scrollWidth;
  }

  /** 1.9: lleva el panel del servidor a una carpeta (Ctrl+clic en una ruta de la terminal). */
  async goRemote(dir: string) {
    this.followSeen.set(this.current?.id || "", dir);
    this.go(this.remote, dir);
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
      const sig = `${p.path}|${entries.map((e) => `${e.name}:${e.size}:${e.modified}`).join("/")}`;
      if (quiet && sig === p.sig) return;
      p.sig = sig;
      p.entries = entries;
      if (quiet) {
        const still = new Set(entries.map((e) => e.path));
        for (const s of [...p.sel]) if (!still.has(s)) p.sel.delete(s);
      } else p.sel.clear();
    } catch (e) {
      if (!quiet) toast(errMsg(e), "error");
      else return;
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
    if (p.filter) list = list.filter((e) => e.name.toLowerCase().includes(p.filter));
    const { key, desc } = settings.sftpSort;
    const ext = (n: string) => (n.includes(".") ? n.slice(n.lastIndexOf(".") + 1).toLowerCase() : "");
    const cmp = (a: Entry, b: Entry) => {
      let r = 0;
      if (key === "size") r = a.size - b.size;
      else if (key === "modified") r = a.modified - b.modified;
      else if (key === "type") r = ext(a.name).localeCompare(ext(b.name));
      if (r === 0) r = a.name.localeCompare(b.name, "es", { numeric: true, sensitivity: "base" });
      return desc ? -r : r;
    };
    return list.sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : cmp(a, b)));
  }

  private sortBy(key: "name" | "size" | "modified" | "type") {
    const s = settings.sftpSort;
    update({ sftpSort: { key, desc: s.key === key ? !s.desc : key === "modified" } });
    this.renderPane(this.local);
    this.renderPane(this.remote);
  }

  private renderPane(p: PaneState) {
    if (document.activeElement !== p.pathInput) p.pathInput.value = p.path;
    if (!p.editingPath) this.renderBreadcrumbs(p);
    clear(p.list);
    const s = settings.sftpSort;
    const col = (key: "name" | "size" | "modified" | "type", label: string, cls: string) =>
      h(`span.${cls}.sortable${s.key === key ? ".on" : ""}`, { onclick: () => this.sortBy(key), title: `Ordenar por ${label.toLowerCase()}` }, label, s.key === key ? h("i.sort-arrow", null, s.desc ? "▼" : "▲") : null);
    p.list.appendChild(h("div.fhead", null, col("name", "Nombre", "fname"), col("type", "Tipo", "ft"), col("size", "Tamaño", "fs"), col("modified", "Modificado", "fm")));
    const parent = this.parent(p);
    if (parent && parent !== p.path) {
      const up = h("div.frow.up", { "data-dir": "1", ondblclick: () => this.go(p, parent) },
        h("span.fn", null, folderIcon(false), h("span", null, "..")), h("span.ft"), h("span.fs"), h("span.fm"));
      this.dropOnFolder(up, p, parent);
      p.list.appendChild(up);
    }
    const rows = this.visible(p);
    const otherMap = this.diffHighlight ? new Map(this.other(p).entries.map((x) => [x.name.toLowerCase(), x])) : null;
    const frag = document.createDocumentFragment();
    for (const e of rows) {
      let diffCls = "";
      let diffBadge: HTMLElement | null = null;
      if (otherMap && !e.dir) {
        const peer = otherMap.get(e.name.toLowerCase());
        if (!peer) {
          diffCls = ".diff-only";
          diffBadge = h("span.fdiff.only", { title: "Solo existe en este panel" }, "Solo aquí");
        } else if (e.modified && peer.modified && e.modified > peer.modified + 2) {
          diffCls = ".diff-newer";
          diffBadge = h("span.fdiff.newer", { title: "Más reciente que en el otro panel" }, "Más nuevo");
        } else if (e.size !== peer.size) {
          diffCls = ".diff-size";
          diffBadge = h("span.fdiff.size", { title: `Tamaño distinto (otro panel: ${fmtSize(peer.size)})` }, "≠ Tamaño");
        }
      }
      const row = h(`div.frow${p.sel.has(e.path) ? ".sel" : ""}${e.hidden || e.name.startsWith(".") ? ".dim" : ""}${diffCls}`, {
        "data-dir": e.dir ? "1" : undefined,
        "data-path": e.path,
        onclick: (ev: MouseEvent) => {
          if (this.justDragged) return;
          this.select(p, e, ev);
        },
        ondblclick: () => this.openEntry(p, e),
        onpointerdown: (ev: PointerEvent) => {
          if (ev.button === 0) this.startPointerDrag(p, e, ev);
        },
        oncontextmenu: (ev: MouseEvent) => {
          ev.preventDefault();
          if (!p.sel.has(e.path)) this.select(p, e, ev);
          this.paneMenu(p, e, ev.clientX, ev.clientY);
        },
      },
        h("span.fn", null, e.dir ? folderIcon(false) : fileIcon(e.name), h("span", null, e.name), diffBadge),
        h("span.ft", null, e.dir ? "Carpeta" : e.name.includes(".") ? e.name.slice(e.name.lastIndexOf(".") + 1).toLowerCase() : ""),
        h("span.fs", null, e.dir ? "" : fmtSize(e.size)),
        h("span.fm", null, fmtDate(e.modified)),
      );
      frag.appendChild(row);
    }
    p.list.appendChild(frag);
    if (!rows.length && p.entries.length && p.filter) p.list.appendChild(h("div.side-note", null, `Nada contiene «${p.filter}»`));
    this.renderStatus();
  }

  private justDragged = false;

  /**
   * Drag & Drop estilo WinSCP por eventos de puntero: funciona al 100% en
   * Tauri 2 / WebView2 aunque `dragDropEnabled: true` esté activo para el
   * Explorador de Windows. Permite arrastrar entre paneles o a cualquier carpeta.
   */
  private startPointerDrag(src: PaneState, entry: Entry, downEv: PointerEvent) {
    const startX = downEv.clientX;
    const startY = downEv.clientY;
    let active = false;
    let items: Entry[] = [];
    let ghost: HTMLElement | null = null;
    let ghostHint: HTMLElement | null = null;
    let hiRow: HTMLElement | null = null;
    let hiPane: HTMLElement | null = null;

    const clearHi = () => {
      hiRow?.classList.remove("drop");
      hiPane?.classList.remove("drop-pane");
      hiRow = null;
      hiPane = null;
    };

    const resolveDrop = (x: number, y: number): { targetPane: PaneState; dir: string; label: string; rowEl: HTMLElement | null } | null => {
      const el = document.elementFromPoint(x, y);
      if (!el) return null;
      const paneEl = el.closest(".pane") as HTMLElement | null;
      if (!paneEl) return null;
      const targetPane = paneEl === this.local.el ? this.local : paneEl === this.remote.el ? this.remote : null;
      if (!targetPane) return null;
      if (targetPane === this.remote && (!this.current || !this.connected.has(this.current.id))) return null;
      const row = el.closest(".frow[data-dir]") as HTMLElement | null;
      if (row) {
        const dir = row.classList.contains("up") ? this.parent(targetPane) : row.dataset.path || "";
        if (!dir) return null;
        if (targetPane === src && items.some((it) => it.path === dir)) return null;
        const folderName = row.classList.contains("up") ? ".." : basename(dir);
        return {
          targetPane,
          dir,
          label: targetPane === src ? `Mover a «${folderName}»` : `Copiar a «${folderName}»`,
          rowEl: row,
        };
      }
      if (targetPane !== src) {
        const destName = targetPane === this.remote ? (this.current?.name || "servidor") : (this.leftConn ? this.connName(this.leftConn) : "Este equipo");
        return {
          targetPane,
          dir: targetPane.path,
          label: `${targetPane === this.remote ? "Subir" : "Bajar"} a ${destName}`,
          rowEl: null,
        };
      }
      return null;
    };

    const onMove = (ev: PointerEvent) => {
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return;
        active = true;
        this.dragging = true;
        if (!src.sel.has(entry.path)) {
          src.sel.clear();
          src.sel.add(entry.path);
          src.anchor = entry.path;
          this.syncSelection(src);
        }
        items = this.selected(src);
        if (!items.length) return cleanup();
        const title = items.length === 1 ? items[0].name : `${items.length} elementos`;
        ghostHint = h("span.sftp-ghost-hint", null, "Arrastra al otro panel o a una carpeta");
        ghost = h("div.sftp-ghost", null,
          items.length === 1 ? (items[0].dir ? folderIcon(false) : fileIcon(items[0].name)) : svg(I.copy),
          h("div.sftp-ghost-body", null, h("span.sftp-ghost-name", null, title), ghostHint),
        );
        document.body.appendChild(ghost);
      }
      if (ghost) {
        ghost.style.transform = `translate3d(${ev.clientX + 14}px, ${ev.clientY + 14}px, 0)`;
      }
      clearHi();
      const drop = resolveDrop(ev.clientX, ev.clientY);
      if (drop) {
        if (drop.rowEl) {
          hiRow = drop.rowEl;
          hiRow.classList.add("drop");
        } else {
          hiPane = drop.targetPane.el;
          hiPane.classList.add("drop-pane");
        }
        if (ghostHint) ghostHint.textContent = drop.label;
        ghost?.classList.add("ready");
      } else {
        if (ghostHint) ghostHint.textContent = "Arrastra al otro panel o a una carpeta";
        ghost?.classList.remove("ready");
      }
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      clearHi();
      ghost?.remove();
      ghost = null;
      this.dragging = false;
    };

    const onUp = (ev: PointerEvent) => {
      const wasActive = active;
      const drop = wasActive ? resolveDrop(ev.clientX, ev.clientY) : null;
      cleanup();
      if (!wasActive) return;
      this.justDragged = true;
      setTimeout(() => (this.justDragged = false), 80);
      if (!drop || !items.length) return;
      const valid = items.filter((x) => x.path !== drop.dir);
      if (!valid.length) return;
      if (drop.targetPane === src) this.moveInto(src, valid, drop.dir);
      else this.transfer(src, valid, drop.dir);
    };

    const onCancel = () => cleanup();

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  }

  /** Actualiza la clase .sel en las filas existentes sin reconstruir el DOM. */
  private syncSelection(p: PaneState, scrollPath?: string) {
    const rows = p.list.querySelectorAll<HTMLElement>(".frow[data-path]");
    for (const row of rows) {
      const path = row.dataset.path || "";
      const on = p.sel.has(path);
      row.classList.toggle("sel", on);
      if (scrollPath && path === scrollPath) row.scrollIntoView({ block: "nearest" });
    }
    this.renderStatus();
    this.schedulePreview();
  }

  /** Soltar encima de una carpeta: compatibilidad si el navegador dispara drop nativo. */
  private dropOnFolder(_row: HTMLElement, _p: PaneState, _dir: string) {
    /* Gestionado por startPointerDrag() para compatibilidad total con Tauri 2 WebView2. */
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
      if (a >= 0 && b >= 0) {
        for (let i = Math.min(a, b); i <= Math.max(a, b); i++) if (rows[i]) p.sel.add(rows[i].path);
      } else {
        p.sel.add(e.path);
        p.anchor = e.path;
      }
    } else {
      p.sel.clear();
      p.sel.add(e.path);
      p.anchor = e.path;
    }
    this.syncSelection(p);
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
    return p.entries.filter((e) => p.sel.has(e.path));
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
  private previewFor = "";

  private schedulePreview() {
    clearTimeout(this.previewTimer);
    if (!settings.sftpPreview) return;
    this.previewTimer = window.setTimeout(() => this.renderPreview(), 180);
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
    if (!e) {
      box.appendChild(h("div.pv-empty", null, sel.length ? `${sel.length} elementos · ${fmtSize(sel.reduce((a, x) => a + x.size, 0))}` : "Elige un archivo para verlo aquí"));
      return;
    }
    box.appendChild(h("div.pv-head", null, e.dir ? folderIcon(false) : fileIcon(e.name), h("span.pv-name", null, e.name)));
    box.appendChild(h("div.pv-meta", null, `${e.dir ? "Carpeta" : fmtSize(e.size)} · ${fmtDate(e.modified)}`));
    const cid = this.connOf(p);
    if (cid) {
      const permsRow = h("div.pv-perms", null, "Permisos: …");
      box.appendChild(permsRow);
      api.sftpPerms(cid, e.path).then((pr) => {
        if (this.previewFor !== key) return;
        permsRow.textContent = `${pr.mode.toString(8).padStart(4, "0")} (${rwx(pr.mode, e.dir)}) · ${pr.owner}:${pr.group}`;
      }).catch(() => {
        if (this.previewFor === key) permsRow.remove();
      });
    }
    if (e.dir) return;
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
      if (text.includes("\uFFFD")) text = new TextDecoder("windows-1252").decode(bytes);
      box.appendChild(h("pre.pv-text", null, text + (e.size > bytes.length ? "\n…" : "")));
      // los registros se ven por el final
      if (/\.(log|out|txt)$|log/.test(n) && e.size > bytes.length) box.appendChild(h("div.pv-meta", null, "Se ven los primeros 64 KB · doble clic para abrirlo entero"));
    } catch (er) {
      if (this.previewFor === key) box.appendChild(h("div.pv-empty", null, errMsg(er)));
    }
  }

  private togglePreview() {
    update({ sftpPreview: !settings.sftpPreview });
    this.previewFor = "";
    this.render();
    this.schedulePreview();
  }

  // ----- 1.9: refresco automático y seguir a la terminal -----

  private ticks = 0;
  private ticking = false;
  private dragging = false;
  private followSeen = new Map<string, string>();
  homes = new Map<string, string>();

  private visibleNow(): boolean {
    return !document.hidden && this.el.isConnected && this.el.offsetParent !== null;
  }

  private async tick() {
    if (this.ticking || !this.visibleNow() || this.dragging || document.querySelector(".ctx-menu, .dialog")) return;
    this.ticking = true;
    try {
      this.ticks++;
      if (this.ticks % 2 === 0) await this.followTerminal();
      const every = settings.sftpAutoRefresh || 0;
      if (every > 0 && this.ticks % every === 0) {
        await this.loadPane(this.local, true);
        await this.loadPane(this.remote, true);
      }
    } finally {
      this.ticking = false;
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
    if (e && !e.dir) {
      cmp.push({ label: "Con el archivo del panel opuesto", action: () => this.comparePanes(p, e) });
    }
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
      if (cid) items.push({ label: "Permisos…", action: () => this.chmodDialog(cid, sel, p) });
      items.push({ label: "Propiedades", action: () => this.properties(p, e) });
    } else {
      items.push({ label: cid ? "Copiar ruta del servidor" : "Copiar ruta", action: () => writeClip(p.path) });
    }
    items.push({ label: "", separator: true });
    items.push({ label: "Nueva carpeta", key: "F7", action: () => this.newFolder() });
    items.push({ label: "Actualizar", key: "Ctrl+R", action: () => this.loadPane(p) });
    contextMenu(x, y, items);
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
    const p = this.pane();
    if (e.key === "F5") this.upload();
    else if (e.key === "F6") this.download();
    else if (e.key === "F7") this.newFolder();
    else if (e.key === "F2") this.renameSel();
    else if (e.key === "Delete") this.deleteSel();
    else if (ctrl && e.shiftKey && e.key.toLowerCase() === "s") this.syncFolders();
    else if (ctrl && e.key.toLowerCase() === "r") this.loadPane(p);
    else if (ctrl && e.key.toLowerCase() === "l") this.editPath(p);
    else if (e.key === "Backspace") this.go(p, this.parent(p));
    else if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
      const rows = this.visible(p);
      if (!rows.length) return true;
      const curIdx = p.anchor ? rows.findIndex((x) => x.path === p.anchor) : -1;
      let nextIdx = 0;
      if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = rows.length - 1;
      else if (e.key === "ArrowDown") nextIdx = curIdx < 0 ? 0 : Math.min(rows.length - 1, curIdx + 1);
      else nextIdx = curIdx < 0 ? rows.length - 1 : Math.max(0, curIdx - 1);
      const target = rows[nextIdx];
      if (!e.shiftKey) {
        p.sel.clear();
        p.sel.add(target.path);
        p.anchor = target.path;
      } else {
        const start = curIdx >= 0 ? curIdx : nextIdx;
        p.sel.clear();
        for (let i = Math.min(start, nextIdx); i <= Math.max(start, nextIdx); i++) p.sel.add(rows[i].path);
      }
      this.syncSelection(p, target.path);
    } else if (e.key === "Enter") {
      const [x] = this.selected(p);
      if (x) this.openEntry(p, x);
    } else if (e.key === "Tab") this.setFocus(this.focused === "local" ? "remote" : "local");
    else if (ctrl && e.key.toLowerCase() === "a") {
      this.visible(p).forEach((x) => p.sel.add(x.path));
      this.syncSelection(p);
    } else return false;
    return true;
  }

  // ----- cola de transferencias -----

  private onProgress(p: Progress) {
    this.transfers.set(p.id, p);
    this.renderQueue();
    // 1.9: las transferencias también salen en las tareas de la barra de título.
    const act = [...this.transfers.values()].filter((t) => t.state === "running" || t.state === "queued");
    if (act.length) {
      const total = act.reduce((a, t) => a + t.total, 0);
      const done = act.reduce((a, t) => a + t.done, 0);
      const speed = act.reduce((a, t) => a + (t.state === "running" ? t.speed : 0), 0);
      const eta = speed > 0 && total > done ? fmtEta((total - done) / speed) : "";
      setTask({
        id: "transfers",
        label: act.length === 1 ? `${act[0].direction === "down" ? "Bajando" : "Subiendo"} ${act[0].name}` : `${act.length} transferencias`,
        detail: speed ? `${fmtSize(speed)}/s${eta ? ` · ${eta}` : ""}` : undefined,
        progress: total ? done / total : null,
        cancel: () => api.transferCancelAll(act.filter((t) => t.state === "running").map((t) => t.id)).catch(() => {}),
      });
    } else endTask("transfers");
    if (p.state === "done") {
      // refresca el panel de destino
      if (p.direction === "up" && this.current) this.loadPane(this.remote);
      if (p.direction === "down") this.loadPane(this.local);
      if (p.direction === "s2s") {
        this.loadPane(this.local);
        this.loadPane(this.remote);
      }
    }
    if (p.state === "error") toast(`${p.name}: ${p.message}`, "error");
  }

  private renderQueue() {
    const q = this.queueEl;
    clear(q);
    q.classList.toggle("collapsed", this.queueCollapsed);
    const all = [...this.transfers.values()].sort((a, b) => b.id - a.id);
    q.classList.toggle("q-empty", !all.length);
    const active = all.filter((t) => t.state === "running" || t.state === "queued" || t.state === "paused");
    const runningOrQueued = all.filter((t) => t.state === "running" || t.state === "queued");
    const pausedOrErr = all.filter((t) => t.state === "paused" || t.state === "error");
    const head = h("div.queue-head", null,
      h("span", null, "Transferencias"),
      h("span.meta", null, all.length ? `${all.length - active.length} de ${all.length}` : "Sin transferencias"),
      h("span.grow"),
      runningOrQueued.length ? h("button.btn.small", { onclick: () => api.transferPauseAll(runningOrQueued.filter((t) => t.state === "running").map((t) => t.id)).catch((e) => toast(errMsg(e), "error")) }, "Pausar todo") : null,
      pausedOrErr.length ? h("button.btn.small", { onclick: () => api.transferResumeAll().catch((e) => toast(errMsg(e), "error")) }, "Reanudar todo") : null,
      active.length ? h("button.btn.small", { onclick: () => api.transferCancelAll(runningOrQueued.filter((t) => t.state === "running").map((t) => t.id)).catch((e) => toast(errMsg(e), "error")) }, "Cancelar todo") : null,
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
      const eta = t.state === "running" && t.speed > 0 && t.total > t.done ? ` · ${fmtEta((t.total - t.done) / t.speed)}` : "";
      const stateText = { queued: "En cola", running: `${pct} %`, paused: `En pausa · ${pct} %`, done: "Completado", error: "Error", cancelled: "Cancelado" }[t.state];
      const actions = h("span.qactions");
      if (t.state === "running" || t.state === "queued") actions.append(iconButton(I.pause, "Pausar", null, () => api.transferPause(t.id).catch((e) => toast(errMsg(e), "error")), "icon-btn"));
      if (t.state === "paused") actions.append(iconButton(I.resume, "Reanudar (sigue donde se quedó)", null, () => api.transferResume(t.id).catch((e) => toast(errMsg(e), "error")), "icon-btn"));
      if (t.state === "error") actions.append(iconButton(I.retry, "Reintentar (sigue donde se quedó)", null, () => api.transferResume(t.id).catch((e) => toast(errMsg(e), "error")), "icon-btn"));
      if (t.state === "running" || t.state === "queued" || t.state === "paused" || t.state === "error") actions.append(iconButton(I.x, "Cancelar", null, () => api.transferCancel(t.id), "icon-btn"));
      list.appendChild(h("div.qrow", { title: t.message || "" },
        svg(t.direction === "up" ? I.upload : I.download),
        h("span.qname", null, t.name),
        h("span.qdest", null, `→ ${t.dest}${files}${speed}${eta}`),
        t.state === "running" ? h("div.bar", null, h("i", { style: { width: `${pct}%` } })) : h(`span.qstate.${t.state}`, null, stateText),
        actions,
      ));
    }
    q.appendChild(list);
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
      return h("div.pane-path", null, p.crumbsEl, p.pathInput, dd, extraBtn || null);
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
    const remotePath = pathRow(this.remote, h("span.pane-path-extra", null,
      on ? iconButton(I.search, "Buscar archivos en esta carpeta del servidor", null, () => this.remoteFind(), "icon-btn") : null,
      iconButton(I.follow, settings.sftpFollow ? "Sigue a la terminal SSH (clic para dejar de seguir)" : "Seguir la carpeta de la terminal SSH", null, () => {
        update({ sftpFollow: !settings.sftpFollow });
        this.followSeen.clear();
        this.render();
      }, `icon-btn${settings.sftpFollow ? ".on" : ""}`),
    ));
    const localQuick = this.leftConn ? null : h("div.pane-quick", null,
      h("button.pq-chip", { type: "button", onclick: async () => this.go(this.local, (await api.homeDir()) || "C:\\") }, "Inicio"),
      h("button.pq-chip", { type: "button", onclick: async () => this.go(this.local, joinLocal((await api.homeDir()) || "C:\\", "Desktop")) }, "Escritorio"),
      h("button.pq-chip", { type: "button", onclick: async () => this.go(this.local, (await api.documentsDir().catch(() => "")) || joinLocal((await api.homeDir()) || "C:\\", "Documents")) }, "Documentos"),
      h("button.pq-chip", { type: "button", onclick: async () => this.go(this.local, joinLocal((await api.homeDir()) || "C:\\", "Downloads")) }, "Descargas"),
    );
    const remoteQuick = !on ? null : h("div.pane-quick", null,
      h("button.pq-chip", { type: "button", onclick: () => this.go(this.remote, this.homes.get(this.current!.id) || "/") }, "~"),
      h("button.pq-chip", { type: "button", onclick: () => this.go(this.remote, "/") }, "/"),
      h("button.pq-chip", { type: "button", onclick: () => this.go(this.remote, "/var/log") }, "/var/log"),
      h("button.pq-chip", { type: "button", onclick: () => this.go(this.remote, "/etc") }, "/etc"),
      h("button.pq-chip", { type: "button", onclick: () => this.go(this.remote, "/tmp") }, "/tmp"),
    );
    const midRail = h("div.sftp-mid", { "aria-label": "Transferencia rápida" },
      iconButton(I.upload, "Subir selección al servidor", "F5", () => this.upload(), "sftp-mid-btn"),
      iconButton(I.download, "Bajar selección a este equipo", "F6", () => this.download(), "sftp-mid-btn"),
      iconButton(I.compare, "Comparar archivo local ↔ remoto", null, () => this.comparePanes(), "sftp-mid-btn"),
      iconButton(I.sync, "Sincronizar carpetas", "Ctrl+Mayús+S", () => this.syncFolders(), "sftp-mid-btn"),
    );
    clear(this.local.el);
    this.local.el.append(...[localHead, localPath, localQuick, this.local.list].filter((x): x is HTMLElement => !!x));
    clear(this.remote.el);
    this.remote.el.append(...[remoteHead, remotePath, remoteQuick, this.remote.list].filter((x): x is HTMLElement => !!x));
    const row = h("div.panes-row", null, this.local.el, midRail, this.remote.el, settings.sftpPreview ? this.previewEl : null);
    this.panesEl.append(row, this.queueEl);
    this.renderPane(this.local);
    if (on) this.renderPane(this.remote);
    else {
      clear(this.remote.list);
      this.remote.pathInput.value = "";
      this.remote.list.appendChild(h("div.empty", { style: { height: "100%" } }, this.conns.length ? "Elige un servidor arriba, o abre uno desde el árbol de Conexiones" : "Crea una conexión para empezar"));
    }
    this.setFocus(this.focused);
    this.renderQueue();
  }

  /** Compara el archivo seleccionado con su homólogo (o selección) en el panel opuesto. */
  async comparePanes(from?: PaneState, item?: Entry) {
    const p = from || this.pane();
    const other = this.other(p);
    const a = item && !item.dir ? item : this.selected(p).find((x) => !x.dir);
    if (!a) return toast("Selecciona un archivo para comparar");
    const b = this.selected(other).find((x) => !x.dir)
      || other.entries.find((x) => !x.dir && x.name.toLowerCase() === a.name.toLowerCase());
    if (!b) return toast(`No hay «${a.name}» ni otro archivo seleccionado en el panel opuesto`);
    const cidA = this.connOf(p);
    const cidB = this.connOf(other);
    const left = p.side === "local"
      ? (cidA ? { path: a.path, remote: true, connId: cidA } : { path: a.path, remote: false })
      : (cidB ? { path: b.path, remote: true, connId: cidB } : { path: b.path, remote: false });
    const right = p.side === "local"
      ? (cidB ? { path: b.path, remote: true, connId: cidB } : { path: b.path, remote: false })
      : (cidA ? { path: a.path, remote: true, connId: cidA } : { path: a.path, remote: false });
    setMode("editor");
    await (await import("./compare")).compareEntries(left, right);
  }

  /** Búsqueda remota rápida en el servidor conectado (find -maxdepth 5 -iname). */
  async remoteFind() {
    const c = this.current;
    if (!c || !this.connected.has(c.id)) return toast("Conecta primero con un servidor");
    const base = this.remote.path || "/";
    const inp = h("input.input", { placeholder: "Nombre o patrón (ej: *.conf, sip, error*.log)", spellcheck: false }) as HTMLInputElement;
    const status = h("div.meta", null, `Buscando dentro de ${base} (hasta 5 niveles)`);
    const results = h("div.rfind-list");
    let running = false;
    const runSearch = async () => {
      const term = inp.value.trim();
      if (!term || running) return;
      running = true;
      status.textContent = "Buscando en el servidor…";
      clear(results);
      try {
        const pat = term.includes("*") || term.includes("?") ? term : `*${term}*`;
        const r = await api.sshExec(c.id, `find ${q(base)} -maxdepth 5 -iname ${q(pat)} 2>/dev/null | head -n 80`);
        const lines = r.output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        status.textContent = lines.length ? `${lines.length} resultado${lines.length === 1 ? "" : "s"}${lines.length === 80 ? " (máx. 80)" : ""}` : "Sin coincidencias";
        for (const full of lines) {
          const name = basename(full);
          const dir = full.slice(0, Math.max(1, full.lastIndexOf("/"))) || "/";
          const row = h("div.rfind-row", null,
            fileIcon(name),
            h("span.rfind-path", { onclick: () => { close(); this.go(this.remote, dir); } },
              h("b", null, name),
              h("span.meta", null, dir)),
            h("button.btn.small", { onclick: () => { close(); setMode("editor"); app.ws.openRemote(c.id, c.name, full); } }, "Editar"),
            /\.(log|out|txt)$/i.test(name) ? h("button.btn.small", { onclick: async () => { close(); setMode("editor"); (await import("./logview")).openLogRemote(c.id, c.name, full); } }, "Log") : null,
          );
          results.appendChild(row);
        }
      } catch (e) {
        status.textContent = errMsg(e);
      } finally {
        running = false;
      }
    };
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); runSearch(); }
    });
    const d = h("div.dialog.rfind-dlg", null,
      h("h2", null, `Buscar en ${displayName(c.name)}`),
      h("div.rfind-bar", null, inp, h("button.btn.primary", { onclick: runSearch }, "Buscar")),
      status,
      results,
      h("div.buttons", null, h("span.grow"), h("button.btn", { onclick: () => close() }, "Cerrar")),
    );
    const close = modal(d, () => close());
    setTimeout(() => inp.focus(), 20);
  }

  private diffHighlight = false;

  private renderToolbar() {
    const el = this.toolbarEl;
    clear(el);
    const B = (icon: string, label: string, key: string | null, fn: () => void, cls = "tb") => el.appendChild(iconButton(icon, label, key, fn, cls));
    B(I.upload, "Subir al servidor", "F5", () => this.upload());
    B(I.download, "Bajar al equipo", "F6", () => this.download());
    B(I.compare, "Comparar archivo local ↔ remoto", null, () => this.comparePanes());
    B(I.eye, this.diffHighlight ? "Desactivar resaltado de diferencias entre paneles" : "Resaltar diferencias entre carpetas (Solo aquí / Más nuevo / ≠ Tamaño)", null, () => {
      this.diffHighlight = !this.diffHighlight;
      this.renderToolbar();
      this.renderPane(this.local);
      this.renderPane(this.remote);
    }, `tb${this.diffHighlight ? ".on" : ""}`);
    B(I.sync, "Sincronizar carpetas (vista previa antes de copiar)", "Ctrl+Mayús+S", () => this.syncFolders());
    el.appendChild(h("span.sep"));
    B(I.search, "Buscar archivos en el servidor", null, () => this.remoteFind());
    B(I.rename, "Renombrar", "F2", () => this.renameSel());
    B(I.trash, "Eliminar", "Supr", () => this.deleteSel());
    B(I.props, "Propiedades", null, () => {
      const [x] = this.selected(this.pane());
      if (x) this.properties(this.pane(), x);
      else toast("Elige un archivo o carpeta");
    });
    el.appendChild(h("span.grow"));
    B(I.panel, settings.sftpPreview ? "Ocultar la vista previa" : "Ver la vista previa", null, () => this.togglePreview(), `tb${settings.sftpPreview ? ".on" : ""}`);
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
