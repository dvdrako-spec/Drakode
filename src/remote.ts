// Archivos remotos: conexiones SFTP, dos paneles tipo WinSCP y cola de transferencias.
import { writeClip } from "./clip";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api, Conn, emptyConn, Entry, Progress, SshHost } from "./api";
import { app } from "./app";
import { setMode } from "./chrome";
import { I } from "./icons";
import { langFor } from "./languages";
import { extra, settings } from "./settings";
import { ask, confirm, contextMenu, iconButton, modal, prompt, toast } from "./ui";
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
  private connsEl: HTMLElement;
  private panesEl: HTMLElement;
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
    this.connsEl = h("nav.conns", { "aria-label": "Conexiones" });
    this.panesEl = h("div.panes");
    this.queueEl = h("section.queue", { "aria-label": "Transferencias" });
    this.statusEl = h("div.statusbar");
    this.el = h("div.remote", null, this.connsEl, this.panesEl);
    this.local = this.makePane("local");
    this.remote = this.makePane("remote");
    listen<Progress>("transfer", (e) => this.onProgress(e.payload));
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
    this.current = c;
    if (this.connected.has(id)) {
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
      this.onConnChange();
      const bad = r.tunnels.filter((t) => !t.ok);
      if (bad.length) toast(bad.map((t) => `${t.label}: ${t.error}`).join("\n"), "error", 9000);
      else if (r.tunnels.length) toast(`Túneles abiertos: ${r.tunnels.map((t) => t.label).join(" · ")}`, "info", 5000);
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
        toast(`No llega a ${c.name} (${c.host}:${c.port}). ¿Está conectada la VPN del cliente? ¿Es correcta la IP?\n${msg}`, "error", 9000);
        return false;
      }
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
    const pathInput = h("input.ppath", { spellcheck: false, "aria-label": "Ruta" }) as HTMLInputElement;
    const el = h("section.pane", { "aria-label": side === "local" ? "Este equipo" : "Servidor" });
    const p: PaneState = { side, path: "", entries: [], sel: new Set(), anchor: "", el, list, pathInput };
    pathInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        p.path = pathInput.value.trim();
        this.loadPane(p);
      }
    });
    el.addEventListener("mousedown", () => this.setFocus(side));
    list.addEventListener("contextmenu", (e) => {
      if (e.target === list) {
        e.preventDefault();
        this.paneMenu(p, null, e.clientX, e.clientY);
      }
    });
    // arrastrar de un panel al otro
    list.addEventListener("dragover", (e) => {
      if (e.dataTransfer?.types.includes("text/drakode-side")) e.preventDefault();
    });
    list.addEventListener("drop", (e) => {
      const from = e.dataTransfer?.getData("text/drakode-side");
      if (from && from !== side) {
        e.preventDefault();
        from === "local" ? this.upload() : this.download();
      }
    });
    return p;
  }

  private setFocus(side: "local" | "remote") {
    this.focused = side;
    this.local.el.classList.toggle("focused", side === "local");
    this.remote.el.classList.toggle("focused", side === "remote");
    this.renderStatus();
  }

  async loadPane(p: PaneState) {
    try {
      // Sin las carpetas de compatibilidad de Windows («Datos de programa»,
      // «Mis documentos»…), salvo que se pidan los archivos ocultos.
      if (p.side === "local" && this.leftConn) {
        if (!this.connected.has(this.leftConn)) this.leftConn = "";
        else p.entries = await api.sftpList(this.leftConn, p.path);
      }
      if (p.side === "local" && !this.leftConn) p.entries = (await api.listDir(p.path)).filter((e) => settings.showHidden || !e.hidden);
      else if (p.side === "remote") {
        if (!this.current || !this.connected.has(this.current.id)) {
          p.entries = [];
          this.renderPane(p);
          return;
        }
        p.entries = await api.sftpList(this.current.id, p.path);
      }
      p.sel.clear();
    } catch (e) {
      toast(errMsg(e), "error");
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
    const d = dirname(p.path);
    return d;
  }

  private renderPane(p: PaneState) {
    p.pathInput.value = p.path;
    clear(p.list);
    p.list.appendChild(h("div.fhead", null, h("span", null, "Nombre"), h("span.fs", null, "Tamaño"), h("span.fm", null, "Modificado")));
    const up = h("div.frow", { ondblclick: () => this.go(p, this.parent(p)) }, h("span.fn", null, h("span.ftype.dir"), h("span", null, "..")), h("span.fs"), h("span.fm"));
    p.list.appendChild(up);
    for (const e of p.entries) {
      const row = h(`div.frow${p.sel.has(e.path) ? ".sel" : ""}`, {
        draggable: "true",
        onclick: (ev: MouseEvent) => this.select(p, e, ev),
        ondblclick: () => this.openEntry(p, e),
        oncontextmenu: (ev: MouseEvent) => {
          ev.preventDefault();
          if (!p.sel.has(e.path)) this.select(p, e, ev);
          this.paneMenu(p, e, ev.clientX, ev.clientY);
        },
        ondragstart: (ev: DragEvent) => {
          if (!p.sel.has(e.path)) this.select(p, e, ev as any);
          ev.dataTransfer?.setData("text/drakode-side", p.side);
        },
      },
        h("span.fn", null, e.dir ? h("span.ftype.dir") : h("span.ftype", { style: { background: langFor(e.name).color } }), h("span", null, e.name)),
        h("span.fs", null, e.dir ? "" : fmtSize(e.size)),
        h("span.fm", null, fmtDate(e.modified)),
      );
      p.list.appendChild(row);
    }
    this.renderStatus();
  }

  private select(p: PaneState, e: Entry, ev: MouseEvent) {
    this.setFocus(p.side);
    if (ev.ctrlKey) {
      p.sel.has(e.path) ? p.sel.delete(e.path) : p.sel.add(e.path);
      p.anchor = e.path;
    } else if (ev.shiftKey && p.anchor) {
      const a = p.entries.findIndex((x) => x.path === p.anchor);
      const b = p.entries.findIndex((x) => x.path === e.path);
      p.sel.clear();
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) p.sel.add(p.entries[i].path);
    } else {
      p.sel.clear();
      p.sel.add(e.path);
      p.anchor = e.path;
    }
    this.renderPane(p);
  }

  private go(p: PaneState, path: string) {
    p.path = path;
    this.loadPane(p);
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

  async upload() {
    if (!this.current) return;
    const items = this.selected(this.local);
    if (!items.length) return toast(this.leftConn ? "Selecciona archivos en el panel de la izquierda" : "Selecciona archivos en «Este equipo»");
    if (this.leftConn) {
      if (this.leftConn === this.current.id) return toast("Los dos paneles son el mismo servidor");
      await api.transferEnqueue(items.map((e) => ({ connId: this.leftConn, toConn: this.current!.id, direction: "s2s" as const, local: this.remote.path, remote: e.path })));
      return;
    }
    await api.transferEnqueue(items.map((e) => ({ connId: this.current!.id, direction: "up", local: e.path, remote: this.remote.path })));
  }

  /** Sube archivos o carpetas de Windows (arrastrados desde el Explorador). */
  async uploadPaths(connId: string, paths: string[], remoteDir: string) {
    if (!paths.length) return;
    try {
      await api.transferEnqueue(paths.map((p) => ({ connId, direction: "up" as const, local: p, remote: remoteDir })));
      const c = this.conns.find((x) => x.id === connId);
      toast(`Subiendo ${paths.length === 1 ? basename(paths[0]) : `${paths.length} elementos`} a ${c?.name || "el servidor"}:${remoteDir}`);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  /** Dónde soltar en la vista de archivos: la carpeta del panel del servidor. */
  dropTarget(el: Element | null): { connId: string; dir: string } | null {
    if (!el || !this.current || !this.connected.has(this.current.id)) return null;
    if (!this.remote.el.contains(el)) return null;
    return { connId: this.current.id, dir: this.remote.path };
  }

  /** Sincroniza la carpeta de «Este equipo» con la del servidor (como WinSCP). */
  async syncFolders() {
    if (!this.current || !this.connected.has(this.current.id)) return toast("Conéctate primero a un servidor");
    const m = await import("./syncdialog");
    await m.syncDialog(this.current, this.local.path, this.remote.path);
    await this.loadPane(this.local);
    await this.loadPane(this.remote);
  }

  async download() {
    if (!this.current) return;
    const items = this.selected(this.remote);
    if (!items.length) return toast("Selecciona archivos en el servidor");
    if (this.leftConn) {
      if (this.leftConn === this.current.id) return toast("Los dos paneles son el mismo servidor");
      await api.transferEnqueue(items.map((e) => ({ connId: this.current!.id, toConn: this.leftConn, direction: "s2s" as const, local: this.local.path, remote: e.path })));
      return;
    }
    await api.transferEnqueue(items.map((e) => ({ connId: this.current!.id, direction: "down", local: this.local.path, remote: e.path })));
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

  private paneMenu(p: PaneState, e: Entry | null, x: number, y: number) {
    const items = [];
    if (e && !e.dir) items.push({ label: "Abrir en el editor", action: () => this.openEntry(p, e) });
    if (e && !e.dir && extra("hex")) {
      const c = p.side === "remote" ? this.current : null;
      items.push({ label: "Ver en hexadecimal", action: async () => {
        setMode("editor");
        (await import("./hexview")).openHex(c?.id || "", c?.name || "", e.path);
      } });
    }
    if ((e?.dir || !e) && extra("dirCompare")) {
      const c = p.side === "remote" ? this.current : null;
      const path = e ? e.path : p.path;
      items.push({ label: "Comparar carpeta con…", action: async () => {
        setMode("editor");
        (await import("./dircompare")).compareFolderWith({ conn: c?.id || "", path });
      } });
    }
    if (e && p.side === "remote" && !e.dir && this.current) {
      const c = this.current;
      items.push({ label: "Abrir en el visor de registros", action: async () => {
        setMode("editor");
        (await import("./logview")).openLogRemote(c.id, c.name, e.path);
      } });
      items.push({ label: "Ver en directo (tail -F)", action: async () => {
        setMode("editor");
        (await import("./terminal")).openTail(c.id, e.path);
      } });
      items.push({ label: "Comparar con el mismo en otra conexión…", action: async () => {
        const m = await import("./compare");
        const pick = await m.pickRemoteFile(`Comparar «${e.name}» con…`, e.path, c.id);
        if (!pick || !(await this.ensureConnected(pick.connId))) return;
        setMode("editor");
        await m.compareEntries({ path: e.path, remote: true, connId: c.id }, { path: pick.path, remote: true, connId: pick.connId });
      } });
      items.push({ label: "Comparar con un archivo local…", action: async () => {
        const { open } = await import("@tauri-apps/plugin-dialog");
        const lp = await open({ title: `Comparar «${e.name}» con`, defaultPath: this.local.path || undefined });
        if (typeof lp !== "string") return;
        setMode("editor");
        (await import("./compare")).compareEntries({ path: lp, remote: false }, { path: e.path, remote: true, connId: c.id });
      } });
    }
    if (e && p.side === "remote" && e.dir && this.current) {
      const c = this.current;
      items.push({ label: "Abrir como carpeta del editor", action: () => {
        setMode("editor");
        app.sidebar.openRemoteFolder(c.id, c.name, e.path);
      } });
    }
    if (e && this.connOf(p)) {
      const cid = this.connOf(p);
      items.push({ label: "Permisos…", action: () => this.chmodDialog(cid, this.selected(p).length ? this.selected(p) : [e], p) });
    }
    if (e) {
      const s2s = !!this.leftConn;
      items.push(p.side === "local"
        ? { label: s2s ? "Copiar al servidor de la derecha" : "Subir al servidor", key: "F5", action: () => this.upload() }
        : { label: s2s ? "Copiar al servidor de la izquierda" : "Bajar al equipo", key: "F6", action: () => this.download() });
      items.push({ label: "Renombrar", key: "F2", action: () => this.renameSel() });
      items.push({ label: "Eliminar", key: "Supr", action: () => this.deleteSel() });
      items.push({ label: "Copiar ruta", action: () => writeClip(e.path) });
    }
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
      p.entries.forEach((x) => p.sel.add(x.path));
      this.renderPane(p);
    } else return false;
    return true;
  }

  // ----- cola de transferencias -----

  private onProgress(p: Progress) {
    this.transfers.set(p.id, p);
    this.renderQueue();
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
      if (t.state === "error") actions.append(iconButton(I.retry, "Reintentar (sigue donde se quedó)", null, () => api.transferResume(t.id).catch((e) => toast(errMsg(e), "error")), "icon-btn"));
      if (t.state === "running" || t.state === "queued" || t.state === "paused" || t.state === "error") actions.append(iconButton(I.x, "Cancelar", null, () => api.transferCancel(t.id), "icon-btn"));
      list.appendChild(h("div.qrow", { title: t.message || "" },
        svg(t.direction === "up" ? I.upload : I.download),
        h("span.qname", null, t.name),
        h("span.qdest", null, `→ ${t.dest}${files}${speed}`),
        t.state === "running" ? h("div.bar", null, h("i", { style: { width: `${pct}%` } })) : h(`span.qstate.${t.state}`, null, stateText),
        actions,
      ));
    }
    q.appendChild(list);
  }

  // ----- pintar -----

  render() {
    this.renderToolbar();
    clear(this.connsEl);
    this.connsEl.appendChild(h("div.side-section", null, "Conexiones"));
    for (const c of this.sshConns()) {
      const on = this.connected.has(c.id);
      const item = h(`button.conn-item${this.current?.id === c.id ? ".active" : ""}`, {
        title: `${c.user}@${c.host}:${c.port}`,
        onclick: async () => {
          this.current = c;
          if (on) {
            await this.loadPane(this.remote);
            this.render();
          } else await this.connect(c.id);
        },
        oncontextmenu: (e: MouseEvent) => {
          e.preventDefault();
          contextMenu(e.clientX, e.clientY, [
            { label: "Abrir terminal", action: () => import("./terminal").then((m) => m.openTerminal(c.id)) },
            on ? { label: "Desconectar", action: () => this.disconnect(c.id) } : { label: "Conectar", action: () => this.connect(c.id) },
            { label: "Editar…", action: () => this.editConnection(c) },
            { label: "Abrir carpeta en el editor", action: async () => {
              if (await this.ensureConnected(c.id)) {
                setMode("editor");
                app.sidebar.openRemoteFolder(c.id, c.name, this.remote.path || c.remoteDir || ".");
              }
            } },
          ]);
        },
      },
        h(`span.dot${on ? ".on" : ""}`, { "aria-label": on ? "Conectado" : "Sin conectar" }),
        h("span.cn", null, h("span", null, c.name), h("span.meta", null, `${c.user ? c.user + "@" : ""}${c.host}`)),
      );
      this.connsEl.appendChild(item);
    }
    this.connsEl.appendChild(h("button.conn-item", { onclick: () => this.editConnection(), style: { color: "var(--accent)" } },
      svg(I.plus), h("span", null, "Nueva conexión")));
    this.connsEl.appendChild(h("div.side-note", null, "Se leen también los servidores de tu ",
      h("a", { href: "#", onclick: async (e: Event) => {
        e.preventDefault();
        const x = await this.pickSshHost();
        if (x) {
          const saved = await api.connSave({ ...emptyConn(), name: x.alias, host: x.host, port: x.port, user: x.user, auth: x.identity_file ? "key" : "password", keyPath: x.identity_file || "" });
          this.conns = await api.connList();
          await this.connect(saved.id);
        }
      } }, ".ssh\\config"), "."));

    clear(this.panesEl);
    // 1.5: el panel izquierdo puede ser este equipo u otro servidor conectado.
    const leftSel = h("select.pane-src", { "aria-label": "Qué se ve en el panel izquierdo", "data-tip": "Elige otro servidor para copiar de servidor a servidor" },
      h("option", { value: "" }, "Este equipo"),
      ...this.sshConns().filter((c) => this.connected.has(c.id)).map((c) => h("option", { value: c.id, selected: c.id === this.leftConn }, c.name))) as HTMLSelectElement;
    leftSel.onchange = async () => {
      this.leftConn = leftSel.value;
      if (this.leftConn) {
        this.local.path = (await api.sftpRealpath(this.leftConn, ".").catch(() => "/")) || "/";
      } else this.local.path = (await api.homeDir()) || "C:\\";
      this.render();
      await this.loadPane(this.local);
    };
    const localHead = h("div.pane-head", null, svg(this.leftConn ? I.servers : I.pc), leftSel, this.local.pathInput,
      this.leftConn ? null : iconButton(I.folder, "Elegir carpeta", null, async () => {
        const d = await openDialog({ directory: true, defaultPath: this.local.path });
        if (typeof d === "string") this.go(this.local, d);
      }, "icon-btn"));
    const remoteName = this.current ? this.current.name : "Servidor";
    const remoteHead = h("div.pane-head", null, svg(I.servers), h("span.pname", null, remoteName), this.remote.pathInput);
    clear(this.local.el);
    this.local.el.append(localHead, this.local.list);
    clear(this.remote.el);
    this.remote.el.append(remoteHead, this.remote.list);
    const row = h("div.panes-row", null, this.local.el, this.remote.el);
    this.panesEl.append(row, h("div.pane-tip", null, "Doble clic en un archivo de texto lo abre en una pestaña; al guardar con Ctrl+S se sube al servidor."), this.queueEl);
    this.renderPane(this.local);
    if (this.current && this.connected.has(this.current.id)) this.renderPane(this.remote);
    else {
      clear(this.remote.list);
      this.remote.pathInput.value = "";
      this.remote.list.appendChild(h("div.empty", { style: { height: "100%" } }, this.conns.length ? "Elige una conexión a la izquierda" : "Crea una conexión para empezar"));
    }
    this.setFocus(this.focused);
    this.renderQueue();
  }

  private renderToolbar() {
    const el = this.toolbarEl;
    clear(el);
    const B = (icon: string, label: string, key: string | null, fn: () => void, cls = "tb") => el.appendChild(iconButton(icon, label, key, fn, cls));
    B(I.code, "Volver al editor", "Ctrl+E", () => setMode("editor"));
    el.appendChild(h("span.sep"));
    B(I.upload, "Subir al servidor", "F5", () => this.upload());
    B(I.download, "Bajar al equipo", "F6", () => this.download());
    B(I.sync, "Sincronizar carpetas (vista previa antes de copiar)", "Ctrl+Mayús+S", () => this.syncFolders());
    el.appendChild(h("span.sep"));
    B(I.newFolder, "Nueva carpeta", "F7", () => this.newFolder());
    B(I.rename, "Renombrar", "F2", () => this.renameSel());
    B(I.trash, "Eliminar", "Supr", () => this.deleteSel());
    B(I.refresh, "Actualizar", "Ctrl+R", () => this.loadPane(this.pane()));
    el.appendChild(h("span.sep"));
    B(I.openInEditor, "Abrir en el editor: al guardar se sube solo", "Intro", () => {
      const [x] = this.selected(this.pane());
      if (x) this.openEntry(this.pane(), x);
    });
    el.appendChild(h("span.grow"));
    if (this.current && this.connected.has(this.current.id)) {
      el.appendChild(h("span.conn-pill", null, h("span.dot.on"), `${this.current.user}@${this.current.host}`));
      B(I.power, "Desconectar", null, () => this.disconnect(this.current!.id));
    }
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
