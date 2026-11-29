// Panel «Conexiones» (1.2): árbol de carpetas por cliente como en RDM, con
// iconos por tipo (SSH, túnel, Escritorio remoto, web, credencial).
// La contraseña se pide al conectar y no se guarda en disco.
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api, Conn, normConn } from "./api";
import { app } from "./app";
import { I } from "./icons";
import { settings, update } from "./settings";
import { SidePanel } from "./sidebar";
import { confirm, contextMenu, iconButton, MenuItem, prompt, toast } from "./ui";
import { basename, clear, errMsg, h, joinLocal, svg } from "./util";

interface Folder { name: string; path: string; folders: Map<string, Folder>; conns: Conn[] }

function proto(c: Conn) {
  return c.protocol || "ssh";
}

export function connIconFor(c: Conn): string {
  const p = proto(c);
  if (p === "rdp") return I.rdp;
  if (p === "web") return I.web;
  if (p === "cred") return I.cred;
  return c.tunnels?.length ? I.tunnel : I.ssh;
}

function typeLabel(c: Conn): string {
  const p = proto(c);
  if (p === "rdp") return c.via ? "Escritorio remoto por túnel SSH" : "Escritorio remoto";
  if (p === "web") return c.via ? "Web por túnel SSH" : "Web";
  if (p === "cred") return "Credencial";
  return c.tunnels?.length ? `SSH con ${c.tunnels.length} ${c.tunnels.length === 1 ? "túnel" : "túneles"}` : "SSH";
}

/** Comando ssh equivalente (para pegarlo en otra herramienta). */
export function sshCommand(c: Conn): string {
  const parts = ["ssh"];
  if (c.port && c.port !== 22) parts.push("-p", String(c.port));
  if (c.auth === "key" && c.keyPath) parts.push("-i", `"${c.keyPath}"`);
  if (c.jump) {
    const j = app.remote.conns.find((x) => x.id === c.jump);
    if (j) parts.push("-J", `${j.user ? j.user + "@" : ""}${j.host}${j.port && j.port !== 22 ? ":" + j.port : ""}`);
  }
  for (const t of c.tunnels || []) {
    if (t.kind === "local") parts.push("-L", `${t.bindPort}:${t.host}:${t.port}`);
    else if (t.kind === "remote") parts.push("-R", `${t.bindPort}:${t.host}:${t.port}`);
    else parts.push("-D", String(t.bindPort));
  }
  parts.push(`${c.user ? c.user + "@" : ""}${c.host}`);
  return parts.join(" ");
}

/** Doble clic: SSH → terminal; RDP → mstsc; web → navegador; credencial → copia el usuario. */
export async function openConn(c: Conn) {
  const p = proto(c);
  try {
    if (p === "ssh") {
      (await import("./terminal")).openTerminal(c.id);
    } else if (p === "rdp") {
      let host = c.host;
      let port = c.port || 3389;
      if (c.via) {
        if (!(await app.remote.ensureConnected(c.via))) return;
        port = await api.tunnelLocal(c.via, c.host, port);
        host = "127.0.0.1";
        toast(`Escritorio remoto por el túnel SSH (127.0.0.1:${port} → ${c.host})`);
      }
      await api.rdpOpen(host, port, c.user, c.name);
    } else if (p === "web") {
      let url = c.url || c.host;
      if (!/^[a-z]+:\/\//i.test(url)) url = `https://${url}`;
      if (c.via) {
        const u = new URL(url);
        const dport = Number(u.port) || (u.protocol === "http:" ? 80 : 443);
        if (!(await app.remote.ensureConnected(c.via))) return;
        const lport = await api.tunnelLocal(c.via, u.hostname, dport);
        u.hostname = "127.0.0.1";
        u.port = String(lport);
        url = u.toString();
      }
      const { openUrl } = await import("@tauri-apps/plugin-opener");
      await openUrl(url);
    } else {
      if (c.user) {
        await navigator.clipboard.writeText(c.user);
        toast(`Usuario de «${c.name}» copiado`);
      } else toast("Esta credencial no tiene usuario");
    }
  } catch (e) {
    toast(errMsg(e), "error");
  }
}

/** Abre las terminales de todas las conexiones SSH de una carpeta, cada una en su panel. */
export async function openAll(conns: Conn[]) {
  const ssh = conns.filter((c) => proto(c) === "ssh");
  if (!ssh.length) return toast("No hay conexiones SSH en esta carpeta");
  if (ssh.length > 6 && !(await confirm(`¿Abrir ${ssh.length} terminales?`, "Se abren en paneles uno al lado de otro (máximo 4) y el resto como pestañas.", "Abrir"))) return;
  const term = await import("./terminal");
  const groups = app.ws.prepareColumns(Math.min(ssh.length, 4));
  // Primero se conecta una a una (cada contraseña en su diálogo), luego las terminales.
  for (let i = 0; i < ssh.length; i++) {
    const g = groups[Math.min(i, groups.length - 1)];
    await term.openTerminal(ssh[i].id, g);
  }
}

export class ConnPanel implements SidePanel {
  el: HTMLElement;
  private list: HTMLElement;
  private filter: HTMLInputElement;
  private selected = "";

  constructor() {
    this.filter = h("input.side-filter", { placeholder: "Filtrar conexiones", "aria-label": "Filtrar conexiones" }) as HTMLInputElement;
    this.filter.addEventListener("input", () => this.render());
    this.list = h("nav.tree.conn-tree", { "aria-label": "Conexiones" });
    this.list.addEventListener("contextmenu", (e) => {
      if (e.target === this.list) {
        e.preventDefault();
        this.folderMenu(null, e.clientX, e.clientY);
      }
    });
    this.list.addEventListener("dragover", (e) => {
      if (e.target === this.list && e.dataTransfer?.types.includes("text/drakode-conn")) e.preventDefault();
    });
    this.list.addEventListener("drop", (e) => {
      if (e.target !== this.list) return;
      const id = e.dataTransfer?.getData("text/drakode-conn");
      if (id) this.moveTo(id, "");
    });
    this.el = h("div.side-pane", null,
      h("div.side-head", null, h("div.side-title", null, "Conexiones"),
        iconButton(I.powershell, "Terminal local (PowerShell)", "Ctrl+Alt+T", () => import("./terminal").then((m) => m.openLocalTerminal()), "icon-btn"),
        iconButton(I.plus, "Nueva conexión", null, () => app.remote.editConnection(), "icon-btn"),
        iconButton(I.more, "Importar, exportar…", null, (e) => {
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          this.moreMenu(r.left, r.bottom + 4);
        }, "icon-btn")),
      this.filter, this.list,
      h("div.side-note", null, "La contraseña se pide al conectar y no se guarda en disco. Doble clic abre; clic derecho, más opciones."));
  }

  onShow() {
    this.render();
  }

  private tree(conns: Conn[]): Folder {
    const root: Folder = { name: "", path: "", folders: new Map(), conns: [] };
    for (const c of conns) {
      let f = root;
      const parts = (c.group || "").split("/").map((x) => x.trim()).filter(Boolean);
      for (const p of parts) {
        if (!f.folders.has(p)) f.folders.set(p, { name: p, path: f.path ? `${f.path}/${p}` : p, folders: new Map(), conns: [] });
        f = f.folders.get(p)!;
      }
      f.conns.push(c);
    }
    return root;
  }

  private all(f: Folder): Conn[] {
    return [...f.conns, ...[...f.folders.values()].flatMap((x) => this.all(x))];
  }

  render() {
    clear(this.list);
    const q = this.filter.value.trim().toLowerCase();
    const conns = app.remote.conns.filter((c) => !q || `${c.name} ${c.host} ${c.group} ${c.user} ${c.url} ${c.notes}`.toLowerCase().includes(q));
    if (!app.remote.conns.length) {
      this.list.appendChild(h("div.side-note", null, "Aún no hay conexiones. Pulsa + para crear una, o impórtalas (⋯ › Importar)."));
      this.list.appendChild(h("button.btn.small", { style: { margin: "0 14px" }, onclick: () => app.remote.editConnection() }, "Nueva conexión"));
      return;
    }
    const folded = new Set(settings.connFolded || []);
    const walk = (f: Folder, depth: number) => {
      const subs = [...f.folders.values()].sort((a, b) => a.name.localeCompare(b.name, "es"));
      for (const s of subs) {
        const open = !!q || !folded.has(s.path);
        const count = this.all(s).length;
        this.list.appendChild(this.folderRow(s, depth, open, count));
        if (open) walk(s, depth + 1);
      }
      for (const c of [...f.conns].sort((a, b) => a.name.localeCompare(b.name, "es", { numeric: true }))) this.list.appendChild(this.row(c, depth));
    };
    walk(this.tree(conns), 0);
    if (!conns.length) this.list.appendChild(h("div.side-note", null, "Sin coincidencias"));
  }

  private folderRow(f: Folder, depth: number, open: boolean, count: number): HTMLElement {
    const toggle = () => {
      const set = new Set(settings.connFolded || []);
      open ? set.add(f.path) : set.delete(f.path);
      update({ connFolded: [...set] });
      this.render();
    };
    const el = h("div.node.conn-folder", {
      style: { paddingLeft: `${4 + depth * 14}px` },
      title: f.path,
      onclick: toggle,
      oncontextmenu: (e: MouseEvent) => {
        e.preventDefault();
        this.folderMenu(f, e.clientX, e.clientY);
      },
      ondragover: (e: DragEvent) => {
        if (e.dataTransfer?.types.includes("text/drakode-conn")) {
          e.preventDefault();
          el.classList.add("drop");
        }
      },
      ondragleave: () => el.classList.remove("drop"),
      ondrop: (e: DragEvent) => {
        el.classList.remove("drop");
        const id = e.dataTransfer?.getData("text/drakode-conn");
        if (id) this.moveTo(id, f.path);
      },
    },
      h("span.chev", null, svg(open ? I.chevronDown : I.chevronRight)),
      h("span.cicon.folder", null, svg(open ? I.folderOpen : I.folder)),
      h("span.label", null, f.name),
      h("span.meta", null, String(count)),
      h("span.row-actions", null,
        iconButton(I.terminal, "Abrir todas (cada una en su panel)", null, (e) => { e.stopPropagation(); openAll(this.all(f)); }, "icon-btn")),
    );
    return el;
  }

  private row(c: Conn, depth: number): HTMLElement {
    const p = proto(c);
    const on = p === "ssh" && app.remote.connected.has(c.id);
    const meta = p === "cred" ? c.user : p === "web" ? (c.url || c.host).replace(/^https?:\/\//, "") : c.host;
    const el = h(`div.node.conn-row${this.selected === c.id ? ".selected" : ""}`, {
      style: { paddingLeft: `${18 + depth * 14}px` },
      title: `${c.name}\n${typeLabel(c)} · ${c.user ? c.user + "@" : ""}${p === "web" ? c.url : `${c.host}${c.port ? ":" + c.port : ""}`}${c.notes ? "\n" + c.notes : ""}\nDoble clic: abrir · Clic derecho: más opciones`,
      draggable: "true",
      onclick: () => {
        this.selected = c.id;
        this.list.querySelectorAll(".conn-row.selected").forEach((x) => x.classList.remove("selected"));
        el.classList.add("selected");
      },
      ondblclick: () => openConn(c),
      ondragstart: (e: DragEvent) => e.dataTransfer?.setData("text/drakode-conn", c.id),
      oncontextmenu: (e: MouseEvent) => {
        e.preventDefault();
        this.connMenu(c, e.clientX, e.clientY);
      },
    },
      h(`span.cicon.${p}${c.tunnels?.length ? ".tun" : ""}`, null, svg(connIconFor(c))),
      h("span.label", null, h("span", null, c.name), meta ? h("span.meta", null, meta) : null),
      p === "ssh" ? h(`span.dot${on ? ".on" : ""}`, { "aria-label": on ? "Conectado" : "Sin conectar" }) : null,
      p === "ssh" ? h("span.row-actions", null,
        iconButton(I.terminal, "Abrir terminal", null, (e) => { e.stopPropagation(); import("./terminal").then((m) => m.openTerminal(c.id)); }, "icon-btn"),
        iconButton(I.folder, "Abrir archivos", null, (e) => { e.stopPropagation(); import("./filestab").then((m) => m.openFiles(c.id)); }, "icon-btn")) : null,
    );
    return el;
  }

  private connMenu(c: Conn, x: number, y: number) {
    const p = proto(c);
    const on = app.remote.connected.has(c.id);
    const copy = (text: string, what: string) => navigator.clipboard.writeText(text).then(() => toast(`${what} copiado`)).catch(() => {});
    const items: MenuItem[] = [{ title: true, label: `${typeLabel(c)} · ${c.user ? c.user + "@" : ""}${p === "web" ? c.url : c.host}` }];
    if (p === "ssh") {
      items.push(
        { label: "Abrir terminal", action: () => import("./terminal").then((m) => m.openTerminal(c.id)) },
        { label: "Abrir archivos", key: "Ctrl+E", action: () => import("./filestab").then((m) => m.openFiles(c.id)) },
        { label: "Abrir carpeta en el explorador", action: async () => {
          if (await app.remote.ensureConnected(c.id)) {
            await app.sidebar.openRemoteFolder(c.id, c.name, c.remoteDir || ".");
            app.sidebar.setView("files");
          }
        } },
        { label: "Ver un log en directo…", action: async () => {
          const path = await prompt("Ver un log en directo", "Ruta del log en el servidor (tail -F, no se descarga)", "/var/log/messages", { okLabel: "Seguir" });
          if (path) (await import("./terminal")).openTail(c.id, path);
        } },
        { separator: true, label: "" },
        on ? { label: "Desconectar", action: () => app.remote.disconnect(c.id) } : { label: "Conectar", action: () => app.remote.connect(c.id) },
      );
      if (on && c.tunnels?.length) {
        items.push({ label: "Ver los túneles abiertos", action: async () => {
          const st = await api.tunnelStates(c.id).catch(() => []);
          toast(st.length ? st.map((t) => `${t.ok ? "✓" : "✗"} ${t.label}${t.error ? " · " + t.error : ""}`).join("\n") : "Sin túneles abiertos", "info", 8000);
        } });
      }
    } else {
      items.push({ label: p === "rdp" ? "Abrir Escritorio remoto" : p === "web" ? "Abrir en el navegador" : "Copiar usuario", action: () => openConn(c) });
    }
    items.push({ separator: true, label: "" });
    if (p !== "cred" && p !== "web") items.push({ label: "Copiar IP", action: () => copy(c.host, "IP") });
    if (p === "web") items.push({ label: "Copiar dirección", action: () => copy(c.url, "Dirección") });
    if (p === "ssh") items.push({ label: "Copiar comando ssh", action: () => copy(sshCommand(c), "Comando") });
    if (c.user) items.push({ label: "Copiar usuario", action: () => copy(c.user, "Usuario") });
    if (p === "ssh") {
      items.push({ separator: true, label: "" });
      items.push({ label: "Instalar mi clave pública en el servidor…", action: () => import("./conndialog").then((m) => m.installPublicKey(c)) });
    }
    items.push({ separator: true, label: "" });
    items.push({ label: "Editar…", action: () => app.remote.editConnection(c) });
    items.push({ label: "Duplicar", action: async () => {
      await api.connSave({ ...c, id: "", name: `${c.name} (copia)` });
      await app.remote.reloadConns();
      this.render();
    } });
    contextMenu(x, y, items);
  }

  private folderMenu(f: Folder | null, x: number, y: number) {
    const items: MenuItem[] = [];
    if (f) {
      const all = this.all(f);
      items.push({ title: true, label: f.path });
      items.push({ label: `Abrir todas (${all.filter((c) => proto(c) === "ssh").length} terminales)`, action: () => openAll(all) });
      items.push({ separator: true, label: "" });
    }
    items.push({ label: "Nueva conexión aquí", action: () => app.remote.editConnection(undefined, { group: f?.path || "" }) });
    items.push({ label: "Nueva carpeta…", action: async () => {
      const n = await prompt("Nueva carpeta", f ? `Dentro de «${f.path}»` : "Nombre (p. ej. el cliente)", "", { okLabel: "Crear" });
      if (!n) return;
      toast("Crea la primera conexión de la carpeta para que aparezca");
      app.remote.editConnection(undefined, { group: f ? `${f.path}/${n.trim()}` : n.trim() });
    } });
    if (f) {
      items.push({ label: "Renombrar carpeta…", action: () => this.renameFolder(f) });
    }
    items.push({ separator: true, label: "" });
    items.push({ label: "Plegar todas", action: () => {
      const set = new Set<string>();
      const walk = (x: Folder) => x.folders.forEach((s) => { set.add(s.path); walk(s); });
      walk(this.tree(app.remote.conns));
      update({ connFolded: [...set] });
      this.render();
    } });
    items.push({ label: "Desplegar todas", action: () => { update({ connFolded: [] }); this.render(); } });
    contextMenu(x, y, items);
  }

  private async renameFolder(f: Folder) {
    const n = await prompt("Renombrar carpeta", "Nombre nuevo", f.name, { okLabel: "Renombrar" });
    if (!n || n.trim() === f.name) return;
    const parent = f.path.split("/").slice(0, -1).join("/");
    const to = parent ? `${parent}/${n.trim()}` : n.trim();
    for (const c of this.all(f)) {
      const g = c.group.split("/").map((x) => x.trim()).filter(Boolean).join("/");
      await api.connSave({ ...c, group: to + g.slice(f.path.length) }).catch((e) => toast(errMsg(e), "error"));
    }
    await app.remote.reloadConns();
    this.render();
  }

  private async moveTo(id: string, folder: string) {
    const c = app.remote.conns.find((x) => x.id === id);
    if (!c || c.group === folder) return;
    await api.connSave({ ...c, group: folder }).catch((e) => toast(errMsg(e), "error"));
    await app.remote.reloadConns();
    this.render();
  }

  private moreMenu(x: number, y: number) {
    contextMenu(x, y, [
      { label: "Importar conexiones…", action: () => importConns().then(() => this.render()) },
      { label: "Exportar conexiones…", action: () => exportConns() },
      { separator: true, label: "" },
      { label: "Generar una clave SSH…", action: () => import("./conndialog").then((m) => m.generateKey("drakode")) },
      { label: "Usuario por tipo de equipo…", action: () => import("./settingsview").then((m) => m.openSettings("conexiones")) },
    ]);
  }
}

// ----- importar / exportar -----

function today() {
  const d = new Date();
  const p = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Exporta las conexiones (sin contraseñas) a un .json para otro PC. */
export async function exportConns() {
  const dir = joinLocal(await api.documentsDir(), "Drakode");
  await api.createDir(dir).catch(() => {});
  const path = await saveDialog({ title: "Exportar conexiones", defaultPath: joinLocal(dir, `drakode-conexiones-${today()}.json`), filters: [{ name: "Conexiones de Drakode", extensions: ["json"] }] });
  if (!path) return;
  const data = { app: "Drakode", tipo: "conexiones", version: 2, exportado: new Date().toISOString(), usuariosPorTipo: settings.userByKind || {}, conexiones: app.remote.conns };
  try {
    await api.writeText(path, JSON.stringify(data, null, 2) + "\n", "utf-8", "LF");
    toast(`Exportadas ${app.remote.conns.length} conexiones a ${basename(path)} (sin contraseñas)`);
  } catch (e) {
    toast(errMsg(e), "error");
  }
}

/** Importa un .json exportado por Drakode (o el connections.json de otro PC). Las repetidas se saltan. */
export async function importConns() {
  const path = await openDialog({ title: "Importar conexiones", filters: [{ name: "Conexiones de Drakode", extensions: ["json"] }] });
  if (typeof path !== "string") return;
  let list: Partial<Conn>[] = [];
  let users: Record<string, string> | null = null;
  try {
    const doc = await api.readText(path);
    const j = JSON.parse(doc.text);
    list = Array.isArray(j) ? j : Array.isArray(j?.conexiones) ? j.conexiones : [];
    if (j && typeof j.usuariosPorTipo === "object") users = j.usuariosPorTipo;
  } catch (e) {
    toast(`No es un archivo de conexiones válido: ${errMsg(e)}`, "error");
    return;
  }
  if (!list.length) return toast("El archivo no tiene conexiones");
  const have = app.remote.conns;
  const sig = (c: Conn) => `${c.protocol}|${c.host}|${c.port}|${c.user}|${c.name}`.toLowerCase();
  const sigs = new Set(have.map(sig));
  const ids = new Set(have.map((c) => c.id));
  let added = 0;
  let skipped = 0;
  for (const raw of list) {
    const c = normConn(raw);
    if (!c.host && !c.url) { skipped++; continue; }
    if (sigs.has(sig(c))) { skipped++; continue; }
    if (c.id && ids.has(c.id)) c.id = "";
    try {
      await api.connSave(c);
      added++;
    } catch {
      skipped++;
    }
  }
  if (users && Object.keys(users).length && !Object.keys(settings.userByKind || {}).length) update({ userByKind: users });
  await app.remote.reloadConns();
  toast(`Importadas ${added} conexiones${skipped ? ` · ${skipped} ya estaban o no eran válidas` : ""}`);
}

export function connIcon() {
  return svg(I.servers);
}
