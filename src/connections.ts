// Panel «Conexiones» (1.2): árbol de carpetas por cliente como en RDM, con
// iconos por tipo (SSH, túnel, Escritorio remoto, web, credencial).
// La contraseña se pide al conectar y no se guarda en disco.
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api, Conn, normConn } from "./api";
import { app } from "./app";
import { I } from "./icons";
import { settings, update } from "./settings";
import { SidePanel } from "./sidebar";
import { ask, confirm, contextMenu, iconButton, MenuItem, modal, prompt, toast } from "./ui";
import { TAB_COLORS } from "./tabs";
import { basename, clear, errMsg, h, joinLocal, svg } from "./util";

const QUICK_FOLDER = "Conexiones rápidas (sin guardar)";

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

/**
 * Escritorio remoto de Windows (mstsc) EN GRANDE (1.8): a pantalla completa (o
 * maximizado, Ajustes) en el monitor donde está Drakode, por el túnel si lo hay.
 */
export async function openMstsc(c: Conn): Promise<void> {
  let host = c.host;
  let port = c.port || 3389;
  if (c.via) {
    if (!(await app.remote.ensureConnected(c.via))) return;
    port = await api.tunnelLocal(c.via, c.host, port);
    host = "127.0.0.1";
    toast(`Escritorio remoto por el túnel SSH (127.0.0.1:${port} → ${c.host})`);
  }
  const { currentMonitor } = await import("@tauri-apps/api/window");
  const m = await currentMonitor().catch(() => null);
  const monitor = m ? { x: m.position.x, y: m.position.y, width: m.size.width, height: m.size.height } : null;
  await api.rdpOpen(host, port, c.user, c.name, monitor, settings.rdpExternal !== "max");
}

/** Doble clic: SSH → terminal; RDP y web → pestaña (o mstsc / navegador, `external`); web → navegador; credencial → copia el usuario. */
export async function openConn(c: Conn, external = false) {
  const p = proto(c);
  try {
    if (p === "ssh") {
      (await import("./terminal")).openTerminal(c.id);
    } else if (p === "rdp" && settings.rdpMode !== "mstsc" && !external) {
      (await import("./rdp")).openRdp(c);
    } else if (p === "rdp") {
      await openMstsc(c);
    } else if (p === "web" && settings.webMode !== "browser" && !external) {
      (await import("./webtab")).openWebTab(c);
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

/**
 * Abre en el navegador una web que solo se ve desde la red del cliente (p. ej.
 * la del SBC), por un túnel SSH: Drakode abre un puerto en 127.0.0.1, lo lleva
 * por la conexión y cambia la dirección. `address` vacía: se pregunta (se
 * recuerda la última de cada conexión).
 */
export async function openWebVia(c: Conn, address?: string, external = false) {
  let url = address?.trim() || "";
  if (!url) {
    const last = settings.webVia?.[c.id] || c.url || `https://${c.host}`;
    const typed = await prompt(`Abrir una web por ${c.name}`, "Dirección tal como se ve desde la red del cliente (p. ej. la del SBC). Drakode la abre por el SSH de este equipo.", last, { okLabel: "Abrir" });
    if (!typed) return;
    url = typed.trim();
    update({ webVia: { ...(settings.webVia || {}), [c.id]: url } });
  }
  if (!/^[a-z]+:\/\//i.test(url)) url = `https://${url}`;
  const via = c.jump && app.remote.conns.some((x) => x.id === c.jump) && address ? c.jump : c.id;
  if (settings.webMode !== "browser" && !external) {
    (await import("./webtab")).openWebTab(c, url, via);
    return;
  }
  try {
    const u = new URL(url);
    const dport = Number(u.port) || (u.protocol === "http:" ? 80 : 443);
    // Si la conexión salta por un bastión (el SSH del cliente), el túnel va por él.
    if (!(await app.remote.ensureConnected(via))) return;
    const lport = await api.tunnelLocal(via, u.hostname, dport);
    const target = `${u.hostname}:${dport}`;
    u.hostname = "127.0.0.1";
    u.port = String(lport);
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(u.toString());
    toast(`Abierto por el túnel: 127.0.0.1:${lport} → ${target}. Si el navegador avisa del certificado, es normal (el nombre no coincide).`, "info", 7000);
  } catch (e) {
    toast(errMsg(e), "error");
  }
}

/** Conexión rápida: «usuario@ip[:puerto]» sin guardarla. Abre la terminal. */
export async function quickConnect(spec: string): Promise<boolean> {
  if (!spec.trim()) return false;
  try {
    const c = await api.connQuick(spec);
    await app.remote.reloadConns();
    if (!(await app.remote.connect(c.id))) return false;
    (await import("./terminal")).openTerminal(c.id);
    return true;
  } catch (e) {
    toast(errMsg(e), "error");
    return false;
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

/**
 * 1.6: «Abrir varias»: marca cuáles de la carpeta abrir (SSH, escritorio y web)
 * y se recuerda lo marcado para la próxima vez (p. ej. MX-ONE, MiCC y OAS1 sí;
 * InAttend y MiCollab no).
 */
export async function chooseAndOpen(folder: string, conns: Conn[]) {
  const usable = conns.filter((c) => proto(c) !== "cred");
  if (!usable.length) return toast("No hay conexiones que abrir en esta carpeta");
  const last = new Set(settings.openSets?.[folder] || usable.map((c) => c.id));
  const boxes = usable.map((c) => {
    const cb = h("input", { type: "checkbox", checked: last.has(c.id) }) as HTMLInputElement;
    return { c, cb, row: h("label.pick-row", null, cb, h(`span.cicon.${proto(c)}`, null, svg(connIconFor(c))), h("span.grow", null, c.name), h("span.meta", null, proto(c) === "web" ? (c.url || c.host).replace(/^https?:\/\//, "") : c.host)) };
  });
  const count = h("span.muted");
  const sync = () => (count.textContent = `${boxes.filter((b) => b.cb.checked).length} de ${boxes.length}`);
  boxes.forEach((b) => b.cb.addEventListener("change", sync));
  sync();
  const all = (v: boolean) => { boxes.forEach((b) => (b.cb.checked = v)); sync(); };
  const side = h("input", { type: "checkbox" }) as HTMLInputElement;
  return new Promise<void>((resolve) => {
    const go = async () => {
      const pick = boxes.filter((b) => b.cb.checked).map((b) => b.c);
      close();
      resolve();
      if (!pick.length) return;
      update({ openSets: { ...(settings.openSets || {}), [folder]: pick.map((c) => c.id) } });
      await openList(pick, side.checked);
    };
    const d = h("div.dialog", { role: "dialog", "aria-label": "Abrir varias" },
      h("h2", null, `Abrir varias · ${folder.split("/").pop() || "Conexiones"}`),
      h("div.pick-tools", null, h("button.btn.small", { onclick: () => all(true) }, "Todas"), h("button.btn.small", { onclick: () => all(false) }, "Ninguna"), h("span.grow"), count),
      h("div.pick-list", null, ...boxes.map((b) => b.row)),
      h("label.pick-row.opt", null, side, h("span", null, "Terminales una al lado de otra (hasta 4)")),
      h("div.buttons", null, h("span.grow"),
        h("button.btn", { onclick: () => { close(); resolve(); } }, "Cancelar"),
        h("button.btn.primary", { onclick: go }, "Abrir")));
    const close = modal(d, () => { close(); resolve(); });
  });
}

/** Abre una lista de conexiones de una vez (una a una: cada contraseña en su momento). */
export async function openList(list: Conn[], sideBySide = false) {
  const ssh = list.filter((c) => proto(c) === "ssh");
  const rest = list.filter((c) => proto(c) !== "ssh");
  if (sideBySide && ssh.length > 1) await openAll(ssh);
  else for (const c of ssh) await openConn(c);
  for (const c of rest) await openConn(c);
}

export class ConnPanel implements SidePanel {
  el: HTMLElement;
  private list: HTMLElement;
  private filter: HTMLInputElement;
  private selected = "";

  constructor() {
    // 1.6: un solo campo: filtra el árbol y, con «usuario@ip», conecta sin guardar.
    this.filter = h("input.side-filter", { placeholder: "Filtrar o usuario@ip", "aria-label": "Filtrar conexiones o conexión rápida", spellcheck: false }) as HTMLInputElement;
    this.filter.addEventListener("input", () => this.render());
    this.filter.addEventListener("keydown", async (e) => {
      if (e.key === "Escape" && this.filter.value) {
        e.preventDefault();
        this.filter.value = "";
        this.render();
        return;
      }
      if (e.key !== "Enter") return;
      e.preventDefault();
      const v = this.filter.value.trim();
      const hits = this.visible();
      if (hits.length === 1) {
        openConn(hits[0]);
        return;
      }
      if (/^[^\s@]+@[^\s@]+$|^(ssh\s)|:\d+$/.test(v) && (await quickConnect(v))) {
        this.filter.value = "";
        this.render();
      }
    });
    this.list = h("nav.tree.conn-tree", { "aria-label": "Conexiones" });
    // 1.6.1: Supr borra la conexión marcada (solo las del árbol personal).
    this.list.addEventListener("keydown", (e) => {
      if (e.key !== "Delete" || !this.selected) return;
      const c = app.remote.conns.find((x) => x.id === this.selected);
      if (!c) return;
      e.preventDefault();
      if (c.shared) toast("Es del árbol común del equipo (solo lectura): no se puede borrar aquí", "info");
      else this.deleteConns([c]);
    });
    this.list.addEventListener("contextmenu", (e) => {
      if (e.target === this.list) {
        e.preventDefault();
        this.folderMenu(null, e.clientX, e.clientY);
      }
    });
    this.list.addEventListener("dragover", (e) => {
      if (e.target === this.list && (e.dataTransfer?.types.includes("text/drakode-conn") || e.dataTransfer?.types.includes("text/drakode-folder"))) e.preventDefault();
    });
    this.list.addEventListener("drop", (e) => {
      if (e.target !== this.list) return;
      const id = e.dataTransfer?.getData("text/drakode-conn");
      if (id) return this.moveTo(id, "");
      const from = e.dataTransfer?.getData("text/drakode-folder");
      if (from) this.moveFolder(from, "");
    });
    const add: HTMLElement = iconButton(I.plus, "Nueva conexión, carpeta, importar…", null, () => {
      const r = add.getBoundingClientRect();
      this.moreMenu(r.left, r.bottom + 4);
    }, "icon-btn");
    this.el = h("div.side-pane.conn-pane", null,
      h("div.side-head", null, h("div.side-title", { "data-tip": "Doble clic abre; clic derecho, más opciones. La contraseña se pide al conectar (o la da Bitwarden) y no se guarda en disco." }, "Conexiones"), add),
      h("div.filter-wrap", null, this.filter, h("span.kbd-hint", { "aria-hidden": "true" }, "Ctrl K")),
      this.list);
  }

  /** Conexiones que pasan el filtro. */
  private visible(): Conn[] {
    const q = this.filter.value.trim().toLowerCase();
    return app.remote.conns.filter((c) => !q || `${c.name} ${c.host} ${c.group} ${c.user} ${c.url} ${c.notes}`.toLowerCase().includes(q));
  }

  onShow() {
    this.render();
  }

  private tree(conns: Conn[]): Folder {
    const root: Folder = { name: "", path: "", folders: new Map(), conns: [] };
    for (const c of conns) {
      let f = root;
      const parts = c.temporary ? [QUICK_FOLDER] : (c.group || "").split("/").map((x) => x.trim()).filter(Boolean);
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
    const conns = this.visible();
    if (!app.remote.conns.length) {
      this.list.appendChild(h("div.side-note", null, "Aún no hay conexiones. Pulsa + para crear una o importarlas."));
      this.list.appendChild(h("button.btn.small", { style: { margin: "0 14px" }, onclick: () => app.remote.editConnection() }, "Nueva conexión"));
      return;
    }
    const folded = new Set(settings.connFolded || []);
    const walk = (f: Folder, depth: number, pre: string) => {
      const subs = [...f.folders.values()].sort((a, b) => a.name.localeCompare(b.name, "es"));
      for (const s of subs) {
        const open = !!q || !folded.has(pre + s.path);
        const count = this.all(s).length;
        this.list.appendChild(this.folderRow(s, depth, open, count, pre));
        if (open) walk(s, depth + 1, pre);
      }
      for (const c of [...f.conns].sort((a, b) => a.name.localeCompare(b.name, "es", { numeric: true }))) this.list.appendChild(this.row(c, depth));
    };
    // 1.6: árbol COMÚN del equipo (solo lectura) arriba y el PERSONAL debajo.
    const team = conns.filter((c) => c.shared);
    const mine = conns.filter((c) => !c.shared);
    const hasTeam = app.remote.conns.some((c) => c.shared) || !!app.remote.teamError;
    if (hasTeam) {
      const section = (key: string, label: string, tip: string, n: number) => {
        const open = !!q || !folded.has(key);
        this.list.appendChild(h("div.conn-section", {
          "data-tip": tip,
          onclick: () => {
            const set = new Set(settings.connFolded || []);
            open ? set.add(key) : set.delete(key);
            update({ connFolded: [...set] });
            this.render();
          },
          oncontextmenu: (e: MouseEvent) => {
            e.preventDefault();
            if (key === "§equipo") this.teamMenu(e.clientX, e.clientY);
            else this.folderMenu(null, e.clientX, e.clientY);
          },
        }, h("span.chev", null, svg(open ? I.chevronDown : I.chevronRight)), label, key === "§equipo" ? h("span.lock", null, svg(I.lock)) : null, h("span.meta", null, String(n))));
        return open;
      };
      if (section("§equipo", "Equipo", "Árbol común del equipo: solo lectura. Clic derecho: recargar o copiar a tu árbol.", team.length)) {
        if (app.remote.teamError) this.list.appendChild(app.remote.teamCached ? h("div.side-note", null, app.remote.teamError) : h("div.side-note.err", null, `No se pudo leer el árbol común: ${app.remote.teamError}`));
        walk(this.tree(team), 0, "t:");
      }
      if (section("§personal", "Personal", "Tus conexiones: solo las ves tú.", mine.length)) walk(this.tree(mine), 0, "");
    } else {
      walk(this.tree(mine), 0, "");
    }
    if (!conns.length) this.list.appendChild(h("div.side-note", null, /@/.test(q) ? "Intro: conectar sin guardar" : "Sin coincidencias"));
  }

  /** Menú del árbol común (clic derecho en «Equipo»). */
  private teamMenu(x: number, y: number) {
    contextMenu(x, y, [
      { title: true, label: settings.teamFile || "Árbol común" },
      { label: "Volver a leer el árbol común", action: () => app.remote.loadTeam(false).then(() => this.render()) },
      { label: "Cambiar el archivo del árbol común…", action: () => import("./settingsview").then((m) => m.openSettings("conexiones")) },
    ]);
  }

  private folderRow(f: Folder, depth: number, open: boolean, count: number, pre = ""): HTMLElement {
    const shared = pre === "t:";
    const toggle = () => {
      const set = new Set(settings.connFolded || []);
      open ? set.add(pre + f.path) : set.delete(pre + f.path);
      update({ connFolded: [...set] });
      this.render();
    };
    const el = h("div.node.conn-folder", {
      style: { paddingLeft: `${4 + depth * 14}px` },
      title: f.path,
      draggable: shared ? "false" : "true",
      ondragstart: (e: DragEvent) => { if (!shared) e.dataTransfer?.setData("text/drakode-folder", f.path); },
      onclick: toggle,
      oncontextmenu: (e: MouseEvent) => {
        e.preventDefault();
        this.folderMenu(f, e.clientX, e.clientY, shared);
      },
      ondragover: (e: DragEvent) => {
        if (!shared && (e.dataTransfer?.types.includes("text/drakode-conn") || e.dataTransfer?.types.includes("text/drakode-folder"))) {
          e.preventDefault();
          el.classList.add("drop");
        }
      },
      ondragleave: () => el.classList.remove("drop"),
      ondrop: (e: DragEvent) => {
        el.classList.remove("drop");
        if (shared) return;
        e.stopPropagation();
        const id = e.dataTransfer?.getData("text/drakode-conn");
        if (id) return this.moveTo(id, f.path);
        const from = e.dataTransfer?.getData("text/drakode-folder");
        if (from) this.moveFolder(from, f.path);
      },
    },
      h("span.chev", null, svg(open ? I.chevronDown : I.chevronRight)),
      h("span.cicon.folder", null, svg(open ? I.folderOpen : I.folder)),
      h("span.label", null, f.name),
      h("span.meta", null, String(count)),
      h("span.row-actions", null,
        iconButton(I.terminal, "Abrir varias…", null, (e) => { e.stopPropagation(); chooseAndOpen(f.path, this.all(f)); }, "icon-btn")),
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
      draggable: c.shared ? "false" : "true",
      tabindex: "-1",
      onclick: () => {
        el.focus({ preventScroll: true });
        this.selected = c.id;
        this.list.querySelectorAll(".conn-row.selected").forEach((x) => x.classList.remove("selected"));
        el.classList.add("selected");
      },
      ondblclick: () => openConn(c),
      ondragstart: (e: DragEvent) => e.dataTransfer?.setData("text/drakode-conn", c.id),
      oncontextmenu: (e: MouseEvent) => {
        e.preventDefault();
        this.selected = c.id;
        this.connMenu(c, e.clientX, e.clientY);
      },
    },
      h(`span.cicon.${p}${c.tunnels?.length ? ".tun" : ""}`, null, svg(connIconFor(c))),
      h("span.label", null, c.name, c.production ? h("b.prod-tag", { "data-tip": "Equipo en producción: se confirman los comandos peligrosos" }, "PROD") : null),
      meta ? h("span.cmeta", null, meta) : null,
      p === "ssh" && on ? h("span.dot.on", { "aria-label": "Conectado" }) : null,
      p === "ssh" ? h("span.row-actions", null,
        iconButton(I.terminal, "Abrir terminal", null, (e) => { e.stopPropagation(); import("./terminal").then((m) => m.openTerminal(c.id)); }, "icon-btn"),
        iconButton(I.folder, "Abrir archivos", null, (e) => { e.stopPropagation(); import("./filestab").then((m) => m.openFiles(c.id)); }, "icon-btn"),
        c.url ? iconButton(I.web, `Abrir su web (${c.url.replace(/^https?:\/\//, "")})`, null, (e) => { e.stopPropagation(); openWebVia(c, c.url); }, "icon-btn") : null) : null,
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
      items.push({ separator: true, label: "" });
      if (c.url) items.push({ label: `Abrir la web del equipo (${c.url.replace(/^https?:\/\//, "")})`, action: () => openWebVia(c, c.url) });
      items.push({ label: "Abrir una web por esta conexión…", action: () => openWebVia(c) });
      items.push({ label: "Copia de configuración", action: () => import("./backupcfg").then((m) => m.configBackup(c)) });
      if (on && c.tunnels?.length) {
        items.push({ label: "Ver los túneles abiertos", action: async () => {
          const st = await api.tunnelStates(c.id).catch(() => []);
          toast(st.length ? st.map((t) => `${t.ok ? "✓" : "✗"} ${t.label}${t.error ? " · " + t.error : ""}`).join("\n") : "Sin túneles abiertos", "info", 8000);
        } });
      }
    } else {
      items.push({ label: p === "rdp" ? "Abrir Escritorio remoto" : p === "web" ? "Abrir en el navegador" : "Copiar usuario", action: () => openConn(c) });
      if (p === "web") items.push({ label: settings.webMode === "browser" ? "Abrir en una pestaña de Drakode" : "Abrir en el navegador de Windows", action: () => (settings.webMode === "browser" ? import("./webtab").then((m) => m.openWebTab(c)) : openConn(c, true)) });
      if (p === "rdp") items.push({ label: settings.rdpMode === "mstsc" ? "Abrir en una pestaña de Drakode" : "Abrir con mstsc (Windows)", action: () => (settings.rdpMode === "mstsc" ? import("./rdp").then((m) => m.openRdp(c)) : openConn(c, true)) });
    }
    items.push({ separator: true, label: "" });
    if (p !== "cred" && p !== "web") items.push({ label: "Copiar IP", action: () => copy(c.host, "IP") });
    if (p === "web") items.push({ label: "Copiar dirección", action: () => copy(c.url, "Dirección") });
    if (p === "ssh") items.push({ label: "Copiar comando ssh", action: () => copy(sshCommand(c), "Comando") });
    // 1.7: usuario y contraseña desde Bitwarden (la contraseña se borra del portapapeles a los 30 s).
    if (c.secretSource === "bitwarden" && c.secretRef) {
      items.push({ label: "Copiar usuario", action: () => import("./bwkey").then((m) => m.copyFromVault(c, "username")) });
      items.push({ label: "Copiar contraseña (se borra a los 30 s)", action: () => import("./bwkey").then((m) => m.copyFromVault(c, "password")) });
      items.push({ label: "Abrir la entrada de Bitwarden", action: () => import("./bwkey").then((m) => m.openItem(c)) });
    } else if (c.user) items.push({ label: "Copiar usuario", action: () => copy(c.user, "Usuario") });
    if (p === "ssh") {
      items.push({ separator: true, label: "" });
      items.push({ label: "Instalar mi clave pública en el servidor…", action: () => import("./conndialog").then((m) => m.installPublicKey(c)) });
    }
    items.push({ separator: true, label: "" });
    if (c.shared) {
      items.push({ label: "Copiar a mi árbol personal", action: () => this.copyToMine(c) });
      contextMenu(x, y, items);
      return;
    }
    if (c.temporary) {
      items.push({ label: "Guardar la conexión…", action: () => app.remote.editConnection(c) });
      items.push({ label: "Quitar de la lista", action: async () => {
        await app.remote.disconnect(c.id);
        await api.connDelete(c.id);
        await app.remote.reloadConns();
        this.render();
      } });
      contextMenu(x, y, items);
      return;
    }
    if (p === "ssh") items.push({ label: c.production ? "Quitar la marca «en producción»" : "Marcar como equipo en producción", action: async () => {
      await api.connSave({ ...c, production: !c.production }).catch((e) => toast(errMsg(e), "error"));
      await app.remote.reloadConns();
      this.render();
    } });
    items.push({ label: "Editar…", action: () => app.remote.editConnection(c) });
    // 1.7: duplicar abre la copia para cambiarle lo que haga falta (IP, nombre…).
    items.push({ label: "Duplicar…", action: async () => {
      try {
        const saved = await api.connSave({ ...c, id: "", name: `${c.name} (copia)` });
        await app.remote.reloadConns();
        this.selected = saved.id;
        this.render();
        const fresh = app.remote.conns.find((x) => x.id === saved.id);
        if (fresh) app.remote.editConnection(fresh);
      } catch (e) {
        toast(errMsg(e), "error");
      }
    } });
    if (settings.teamFile) items.push({ label: "Proponer al árbol común…", action: () => proposeToTeam([c]) });
    items.push({ separator: true, label: "" });
    items.push({ label: "Borrar…", key: "Supr", action: () => this.deleteConns([c]) });
    contextMenu(x, y, items);
  }

  private folderMenu(f: Folder | null, x: number, y: number, shared = false) {
    const items: MenuItem[] = [];
    if (f) {
      const all = this.all(f);
      items.push({ title: true, label: shared ? `${f.path} · equipo (solo lectura)` : f.path });
      items.push({ label: `Abrir todas (${all.filter((c) => proto(c) !== "cred").length})`, action: () => openList(all) });
      items.push({ label: "Abrir varias…", action: () => chooseAndOpen(f.path, all) });
      items.push({ label: "Copia de configuración de todas", action: () => import("./backupcfg").then((m) => m.configBackupAll(all)) });
      items.push({ separator: true, label: "" });
      if (shared) {
        items.push({ label: `Copiar la carpeta a mi árbol personal (${all.length})`, action: async () => { for (const c of all) await this.copyToMine(c, true); toast(`Copiadas ${all.length} conexiones a tu árbol`); } });
        items.push({ label: "Volver a leer el árbol común", action: () => app.remote.loadTeam(false).then(() => this.render()) });
        contextMenu(x, y, items);
        return;
      }
    }
    items.push({ label: "Nueva conexión aquí", action: () => app.remote.editConnection(undefined, { group: f?.path || "" }) });
    items.push({ label: "Nuevo enlace web aquí…", action: () => app.remote.editConnection(undefined, { group: f?.path || "", protocol: "web" }) });
    const webs = f ? this.all(f).filter((c) => proto(c) === "web") : [];
    if (webs.length) items.push({ label: `Abrir sus webs (${webs.length})`, action: () => webs.forEach((c) => openConn(c)) });
    items.push({ label: "Nueva carpeta…", action: async () => {
      const n = await prompt("Nueva carpeta", f ? `Dentro de «${f.path}»` : "Nombre (p. ej. el cliente)", "", { okLabel: "Crear" });
      if (!n) return;
      toast("Crea la primera conexión de la carpeta para que aparezca");
      app.remote.editConnection(undefined, { group: f ? `${f.path}/${n.trim()}` : n.trim() });
    } });
    if (f && !f.path.includes("/")) {
      // 1.7: color del cliente (raya fina en sus pestañas) y reconectar todo el cliente.
      const cur = settings.clientColors?.[f.name] || "";
      items.push({ separator: true, label: "" });
      items.push(...TAB_COLORS.map(([col, name]) => ({ label: `${cur === col ? "✓ " : "   "}${col ? "Color del cliente: " + name : "Sin color de cliente"}`, swatch: col || undefined, action: () => {
        const map = { ...(settings.clientColors || {}) };
        if (col) map[f.name] = col;
        else delete map[f.name];
        update({ clientColors: map });
        app.ws.groups.forEach((g) => g.renderTabs());
      } })));
      items.push({ label: `Reconectar sus pestañas abiertas`, action: () => app.ws.reconnectClient(f.name) });
      items.push({ separator: true, label: "" });
    }
    if (f && settings.teamFile) items.push({ label: "Proponer la carpeta al árbol común…", action: () => proposeToTeam(this.all(f)) });
    if (f) {
      items.push({ label: "Renombrar carpeta…", action: () => this.renameFolder(f) });
      const n = this.all(f).length;
      items.push({ label: `Borrar carpeta… (${n} ${n === 1 ? "conexión" : "conexiones"})`, action: () => this.deleteConns(this.all(f), f.path) });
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

  /** Borra conexiones del árbol personal (una, o todas las de una carpeta). */
  private async deleteConns(list: Conn[], folder = "") {
    const mine = list.filter((c) => !c.shared);
    if (!mine.length) return;
    const title = folder ? `¿Borrar la carpeta «${folder}»?` : `¿Borrar la conexión «${mine[0].name}»?`;
    const text = folder
      ? `Se borran sus ${mine.length} ${mine.length === 1 ? "conexión" : "conexiones"} (también las de sus subcarpetas). No afecta a los servidores ni a Bitwarden.`
      : "Se quita de tu árbol. No afecta al servidor ni a Bitwarden.";
    if (!(await confirm(title, text.replace("No afecta", "Va a la papelera 30 días (menú ⋯ › Papelera). No afecta"), "Borrar", true))) return;
    await (await import("./trash")).toTrash(mine);
    let fail = 0;
    for (const c of mine) {
      await app.remote.disconnect(c.id).catch(() => {});
      await api.connDelete(c.id).catch(() => fail++);
      if (app.remote.current?.id === c.id) app.remote.current = null;
    }
    if (folder) {
      const set = new Set((settings.connFolded || []).filter((k) => k !== folder && !k.startsWith(folder + "/")));
      update({ connFolded: [...set] });
    }
    this.selected = "";
    await app.remote.reloadConns();
    this.render();
    const ok = mine.length - fail;
    toast(fail ? `Borradas ${ok}; ${fail} no se pudieron borrar` : folder ? `Carpeta borrada (${ok} ${ok === 1 ? "conexión" : "conexiones"})` : `«${mine[0].name}» borrada`, fail ? "error" : "info");
  }

  /** Copia una conexión del árbol común al personal (editable). */
  private async copyToMine(c: Conn, quiet = false) {
    try {
      await api.connSave({ ...c, id: "", shared: false, jump: "", via: "" });
      await app.remote.reloadConns();
      this.render();
      if (!quiet) toast(`«${c.name}» copiada a tu árbol personal`);
    } catch (e) {
      toast(errMsg(e), "error");
    }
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

  /** 1.7: arrastrar una carpeta dentro de otra (o a la raíz). */
  private async moveFolder(from: string, into: string) {
    const name = from.split("/").pop() || from;
    const to = into ? `${into}/${name}` : name;
    if (to === from || into === from || into.startsWith(from + "/")) return;
    const list = app.remote.conns.filter((c) => !c.shared && !c.temporary).filter((c) => {
      const g = c.group.split("/").map((x) => x.trim()).filter(Boolean).join("/");
      return g === from || g.startsWith(from + "/");
    });
    if (!list.length) return;
    for (const c of list) {
      const g = c.group.split("/").map((x) => x.trim()).filter(Boolean).join("/");
      await api.connSave({ ...c, group: to + g.slice(from.length) }).catch((e) => toast(errMsg(e), "error"));
    }
    await app.remote.reloadConns();
    this.render();
    toast(`«${name}» movida${into ? ` a ${into.split("/").join(" › ")}` : " a la raíz"} (${list.length} ${list.length === 1 ? "conexión" : "conexiones"})`);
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
      { label: "Nueva conexión…", action: () => app.remote.editConnection() },
      { label: "Nuevo enlace web…", action: () => app.remote.editConnection(undefined, { protocol: "web" }) },
      { label: "Nueva carpeta…", action: () => this.folderMenuNew() },
      { separator: true, label: "" },
      { label: "Importar conexiones…", action: () => importConns().then(() => this.render()) },
      { label: "Importar de Remote Desktop Manager…", action: () => importRdm().then(() => this.render()) },
      { label: "Exportar conexiones…", action: () => exportConns() },
      { label: "Papelera…", action: () => import("./trash").then((m) => m.openTrash()) },
      { separator: true, label: "" },
      { label: "Árbol común del equipo…", action: () => import("./settingsview").then((m) => m.openSettings("conexiones")) },
      { label: "Generar una clave SSH…", action: () => import("./conndialog").then((m) => m.generateKey("drakode")) },
      { label: "Usuario por tipo de equipo…", action: () => import("./settingsview").then((m) => m.openSettings("conexiones")) },
    ]);
  }

  private async folderMenuNew() {
    const n = await prompt("Nueva carpeta", "Nombre (p. ej. el cliente)", "", { okLabel: "Crear" });
    if (!n) return;
    toast("Crea la primera conexión de la carpeta para que aparezca");
    app.remote.editConnection(undefined, { group: n.trim() });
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

/** 1.7: firma para detectar duplicados: mismo tipo, equipo, puerto y usuario (el nombre da igual). */
export function dupKey(c: Conn): string {
  const p = proto(c);
  const where = p === "web" ? (c.url || c.host).replace(/^https?:\/\//i, "").replace(/\/+$/, "") : `${c.host}:${c.port || ""}`;
  return `${p}|${where}|${c.user || ""}`.toLowerCase();
}

/**
 * Importa un .json exportado por Drakode (o el connections.json de otro PC).
 * 1.7: antes enseña qué entra y qué está repetido, y deja elegir Añadir
 * (solo las nuevas) o Sustituir (lo de ahora va a la papelera).
 */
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
  const incoming = list.map(normConn).filter((c) => c.host || c.url);
  if (!incoming.length) return toast("El archivo no tiene conexiones");
  const mine = app.remote.conns.filter((c) => !c.shared && !c.temporary);
  const have = new Map(mine.map((c) => [dupKey(c), c]));
  const seen = new Set<string>();
  const fresh: Conn[] = [];
  const dups: [Conn, Conn | null][] = [];
  for (const c of incoming) {
    const k = dupKey(c);
    if (have.has(k)) dups.push([c, have.get(k)!]);
    else if (seen.has(k)) dups.push([c, null]);
    else {
      seen.add(k);
      fresh.push(c);
    }
  }
  const choice = await importScreen(basename(path), incoming.length, fresh, dups, mine.length);
  if (!choice) return;
  let added = 0;
  if (choice === "replace") {
    await (await import("./trash")).toTrash(mine);
    for (const c of mine) await api.connDelete(c.id).catch(() => {});
  }
  const ids = new Set(choice === "replace" ? [] : mine.map((c) => c.id));
  for (const c of choice === "replace" ? [...fresh, ...dups.filter(([, m]) => m).map(([c]) => c)] : fresh) {
    try {
      await api.connSave(ids.has(c.id) ? { ...c, id: "" } : c);
      added++;
    } catch {}
  }
  if (users && Object.keys(users).length && !Object.keys(settings.userByKind || {}).length) update({ userByKind: users });
  await app.remote.reloadConns();
  toast(choice === "replace" ? `Sustituidas: ${added} conexiones. Las de antes están en la papelera 30 días.` : `Añadidas ${added} conexiones${dups.length ? ` · ${dups.length} repetidas no se tocan` : ""}`, "info", 6000);
}

/** Pantalla de importación: resumen, repetidas y Añadir / Sustituir. */
function importScreen(file: string, total: number, fresh: Conn[], dups: [Conn, Conn | null][], mineCount: number): Promise<"add" | "replace" | ""> {
  return new Promise((resolve) => {
    let done = false;
    const fin = (v: "add" | "replace" | "") => {
      if (done) return;
      done = true;
      close();
      resolve(v);
    };
    const row = (c: Conn, note: string) => h("div.pick-row", null,
      h(`span.cicon.${proto(c)}`, null, svg(connIconFor(c))),
      h("span.grow", null, c.name, c.group ? h("span.muted", null, `  ·  ${c.group.split("/").join(" › ")}`) : null),
      h("span.meta", null, note));
    const where = (c: Conn) => (proto(c) === "web" ? (c.url || c.host).replace(/^https?:\/\//, "") : c.host);
    const d = h("div.dialog.import-screen", { role: "dialog", "aria-label": "Importar conexiones" },
      h("h2", null, `Importar conexiones · ${file}`),
      h("div.import-sum", null,
        h("div", null, h("b", null, String(total)), h("span", null, "en el archivo")),
        h("div.ok", null, h("b", null, String(fresh.length)), h("span", null, "nuevas")),
        h("div.warn", null, h("b", null, String(dups.length)), h("span", null, "repetidas"))),
      fresh.length ? h("div.field-label", null, "Nuevas") : null,
      fresh.length ? h("div.pick-list.short", null, ...fresh.slice(0, 50).map((c) => row(c, where(c))), fresh.length > 50 ? h("div.side-note", null, `y ${fresh.length - 50} más…`) : null) : null,
      dups.length ? h("div.field-label", null, "Repetidas (mismo equipo, puerto y usuario que una tuya)") : null,
      dups.length ? h("div.pick-list.short", null, ...dups.slice(0, 50).map(([c, m]) => row(c, m ? `= «${m.name}»` : "repetida en el archivo")), dups.length > 50 ? h("div.side-note", null, `y ${dups.length - 50} más…`) : null) : null,
      h("p.muted", null, `Añadir: entran solo las ${fresh.length} nuevas; lo tuyo no se toca. Sustituir: tus ${mineCount} conexiones van a la papelera (30 días) y se queda lo del archivo. Las contraseñas nunca viajan.`),
      h("div.buttons", null, h("span.grow"),
        h("button.btn", { onclick: () => fin("") }, "Cancelar"),
        h("button.btn.danger", { onclick: () => fin("replace"), disabled: !total }, "Sustituir lo mío"),
        h("button.btn.primary", { onclick: () => fin("add"), disabled: !fresh.length }, fresh.length ? `Añadir ${fresh.length}` : "Nada nuevo")));
    const close = modal(d, () => fin(""));
  });
}

/**
 * 1.7: proponer conexiones personales al árbol común. Se deja un archivo en la
 * carpeta «propuestas» junto al del árbol común (sin contraseñas) para que quien
 * lo mantiene lo revise e importe.
 */
export async function proposeToTeam(list: Conn[]) {
  const conns = list.filter((c) => !c.shared && !c.temporary);
  if (!conns.length) return toast("No hay conexiones tuyas que proponer");
  const note = await prompt("Proponer al árbol común", `${conns.length} ${conns.length === 1 ? "conexión" : "conexiones"}. Escribe una nota para quien mantiene el árbol (opcional).`, "", { okLabel: "Proponer" });
  if (note === null) return;
  const machine = await api.machineName().catch(() => "equipo");
  const data = {
    app: "Drakode", tipo: "conexiones", version: 2, propuesta: true,
    de: settings.userName || machine, nota: note.trim(), exportado: new Date().toISOString(),
    conexiones: conns.map((c) => ({ ...c, id: "", shared: undefined, secretRef: c.secretSource === "bitwarden" ? c.secretRef : "", commands: c.commands || [] })),
  };
  const sep = settings.teamFile.includes("\\") ? "\\" : "/";
  const dir = settings.teamFile.split(/[\\/]/).slice(0, -1).join(sep);
  const name = `propuesta-${(settings.userName || machine).replace(/[\\/:*?"<>|\s]+/g, "_")}-${today()}-${Date.now() % 100000}.json`;
  const text = JSON.stringify(data, null, 2) + "\n";
  try {
    const pdir = joinLocal(dir, "propuestas");
    await api.createDir(pdir);
    await api.writeText(joinLocal(pdir, name), text, "utf-8", "LF");
    toast(`Propuesta guardada en la carpeta «propuestas» del árbol común (${name}). Quien lo mantiene puede importarla.`, "info", 8000);
  } catch {
    const path = await saveDialog({ title: "Guardar la propuesta (no se pudo escribir en la carpeta del árbol común)", defaultPath: name, filters: [{ name: "Conexiones de Drakode", extensions: ["json"] }] });
    if (!path) return;
    await api.writeText(path, text, "utf-8", "LF").then(() => toast("Propuesta guardada: mándasela a quien mantiene el árbol común")).catch((e) => toast(errMsg(e), "error"));
  }
}

/**
 * Importa de Remote Desktop Manager (.rdm o .xml exportado): enseña antes lo
 * que entra, con su árbol de carpetas. Nunca importa contraseñas.
 */
export async function importRdm() {
  const path = await openDialog({ title: "Importar de Remote Desktop Manager", filters: [{ name: "Exportación de RDM", extensions: ["rdm", "xml"] }] });
  if (typeof path !== "string") return;
  let r;
  try {
    r = await api.importRdm(path);
  } catch (e) {
    toast(errMsg(e), "error", 8000);
    return;
  }
  // 1.7: repetidas = mismo equipo, puerto y usuario (aunque se llamen distinto).
  const sigs = new Set(app.remote.conns.filter((c) => !c.shared).map(dupKey));
  const fresh = r.conns.map(normConn).filter((c) => {
    const k = dupKey(c);
    if (sigs.has(k)) return false;
    sigs.add(k);
    return true;
  });
  const repeated = r.conns.length - fresh.length;
  const byFolder = new Map<string, number>();
  for (const c of fresh) byFolder.set(c.group || "(sin carpeta)", (byFolder.get(c.group || "(sin carpeta)") || 0) + 1);
  const tree = [...byFolder.entries()].sort((a, b) => a[0].localeCompare(b[0], "es")).slice(0, 14).map(([f, n]) => `  ${f}: ${n}`).join("\n");
  const text = [
    fresh.length ? `Se importarían ${fresh.length} conexiones:\n${tree}${byFolder.size > 14 ? "\n  …" : ""}` : "No hay conexiones nuevas que importar.",
    repeated ? `${repeated} ya estaban y se saltan.` : "",
    r.skipped.length ? `Tipos que Drakode no abre (se saltan): ${r.skipped.slice(0, 6).join(", ")}${r.skipped.length > 6 ? "…" : ""}` : "",
    "Las contraseñas no se importan: se piden al conectar.",
  ].filter(Boolean).join("\n\n");
  if (!fresh.length) {
    await ask("Importar de Remote Desktop Manager", text, [{ label: "Cerrar", value: false, primary: true }], false);
    return;
  }
  const ok = await ask("Importar de Remote Desktop Manager", text, [{ label: "Cancelar", value: false }, { label: `Importar ${fresh.length}`, value: true, primary: true }], false);
  if (!ok) return;
  let added = 0;
  for (const c of fresh) {
    try {
      await api.connSave({ ...c, id: "" });
      added++;
    } catch {}
  }
  await app.remote.reloadConns();
  toast(`Importadas ${added} conexiones de Remote Desktop Manager`);
}

export function connIcon() {
  return svg(I.servers);
}
