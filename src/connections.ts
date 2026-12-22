// Panel «Conexiones» (1.2): árbol de carpetas por cliente como en RDM, con
// iconos por tipo (SSH, túnel, Escritorio remoto, web, credencial).
// La contraseña se pide al conectar y no se guarda en disco.
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api, Conn, normConn } from "./api";
import { app } from "./app";
import { addConns, replaceConns } from "./connstore";
import { I } from "./icons";
import { settings, update } from "./settings";
import { SidePanel } from "./sidebar";
import { ask, confirm, contextMenu, iconButton, MenuItem, modal, prompt, toast } from "./ui";
import { TAB_COLORS } from "./tabs";
import { basename, clear, errMsg, h, joinLocal, svg } from "./util";
import { displayName } from "./names";
import { deviceType, DEVICE_LABEL, folderIcon } from "./fileicon";
import { failReason, lastUsed, markUsed, onConnState, whenText } from "./connstate";
import { writeClip } from "./clip";
import { connKind, connTile, KIND_LABEL } from "./conntype";

const QUICK_FOLDER = "Conexiones rápidas (sin guardar)";

interface Folder { name: string; path: string; folders: Map<string, Folder>; conns: Conn[] }

/** 2.2: baldosa del tipo, con un punto si va por túnel. */
function tileWithTun(c: Conn): HTMLElement {
  const t = connTile(c);
  if (c.tunnels?.length || c.via) t.classList.add("tun");
  return t;
}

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
  markUsed(c.id);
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
        await writeClip(c.user);
        toast(`Usuario de «${c.name}» copiado`);
      } else toast("Esta credencial no tiene usuario");
    }
  } catch (e) {
    toast(errMsg(e), "error");
  }
}

/**
 * 2.2: la web de gestión de un equipo SSH (su propia IP por https, o la URL de
 * la conexión), por el mismo camino que su SSH: si salta por el SSH del
 * cliente, por ese túnel; si no, por el SSH del propio equipo.
 */
export function mgmtWebItem(c: Conn): MenuItem {
  const addr = c.url || `https://${c.host}`;
  const jump = c.jump ? app.remote.conns.find((x) => x.id === c.jump) : undefined;
  return {
    label: `Abrir la web de gestión (${addr.replace(/^https?:\/\//, "")}${jump ? " · por " + displayName(jump.name) : ""})`,
    // En modo demo se enseña la dirección ficticia pero se abre la de verdad.
    action: () => import("./anon").then((m) => {
      const rc = m.realConn(c);
      openWebVia(c, rc.url || `https://${rc.host}`);
    }),
  };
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

/** 2.0: conexión rápida sin guardar por SSH, escritorio remoto o web. */
export async function quickConnectAs(spec: string, kind: "ssh" | "rdp" | "web"): Promise<boolean> {
  if (kind === "ssh" && !/^https?:/i.test(spec)) return quickConnect(spec.includes("@") ? spec : `${settings.userByKind?.generic || "root"}@${spec}`);
  const url = /^https?:/i.test(spec) ? spec : "";
  const m = /^(?:([^@\s]+)@)?([^:/\s]+)(?::(\d+))?/.exec(spec.replace(/^https?:\/\//i, "")) || [];
  const host = m[2] || spec;
  const port = Number(m[3]) || (kind === "rdp" ? 3389 : url.startsWith("http:") ? 80 : 443);
  try {
    const c = await api.connTemp({ ...LOCAL_BLANK, id: "", name: host, host, port, user: m[1] || "", protocol: kind, url: kind === "web" ? url || `https://${host}${m[3] ? ":" + m[3] : ""}` : "" });
    await app.remote.reloadConns();
    await openConn(c);
    return true;
  } catch (e) {
    toast(errMsg(e), "error");
    return false;
  }
}
const LOCAL_BLANK: Conn = { id: "", name: "", host: "", port: 22, user: "", auth: "password", keyPath: "", remoteDir: "", kind: "generic", group: "", commands: [], protocol: "ssh", tunnels: [], jump: "", via: "", url: "", notes: "", production: false };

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
    return { c, cb, row: h("label.pick-row", null, cb, connTile(c), h("span.grow", null, c.name), h("span.meta", null, proto(c) === "web" ? (c.url || c.host).replace(/^https?:\/\//, "") : c.host)) };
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
  /** 2.1: filtro rápido del árbol (no se guarda: al reiniciar se ven todas). */
  private only: "" | "rdp" | "ssh" | "web" | "mxone" | "on" = "";
  private onlyBtn!: HTMLElement;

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
      if (!this.selected) return;
      const c = app.remote.conns.find((x) => x.id === this.selected);
      if (!c) return;
      if (e.key === "Enter") { e.preventDefault(); openConn(c); return; }
      if (e.key === "F4" && !c.shared) { e.preventDefault(); app.remote.editConnection(c); return; }
      if (e.ctrlKey && e.key.toLowerCase() === "d" && !c.shared) { e.preventDefault(); this.duplicate(c); return; }
      if (e.key !== "Delete") return;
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
    onConnState(() => this.render());
    this.el = h("div.side-pane.conn-pane", null,
      h("div.side-head", null, h("div.side-title", null, "Conexiones"), add),
      h("div.filter-wrap", null, this.filter, (this.onlyBtn = iconButton(I.filter, "Mostrar solo…", null, () => {
        const r = this.onlyBtn.getBoundingClientRect();
        this.onlyMenu(r.left, r.bottom + 4);
      }, "icon-btn.only-btn")), h("span.kbd-hint", { "aria-hidden": "true" }, "Ctrl K")),
      this.list);
  }

  private onlyMenu(x: number, y: number) {
    const opts: [typeof this.only, string][] = [["", "Todas"], ["on", "Solo las conectadas"], ["rdp", "Solo escritorio remoto (RDP)"], ["ssh", "Solo SSH"], ["mxone", "Solo MX-ONE"], ["web", "Solo web"]];
    contextMenu(x, y, [
      { title: true, label: "Mostrar" },
      ...opts.map(([k, label]) => ({ label: (this.only === k ? "✓ " : "　") + label, action: () => {
        this.only = k;
        this.onlyBtn.classList.toggle("on", !!k);
        const tip = k ? `Filtro: ${label.toLowerCase()}` : "Mostrar solo…";
        this.onlyBtn.dataset.tip = tip;
        this.onlyBtn.setAttribute("aria-label", tip);
        this.render();
      } })),
    ]);
  }

  private passOnly(c: Conn): boolean {
    switch (this.only) {
      case "": return true;
      case "on": return connState(c) === "on";
      case "mxone": return c.kind === "mxone";
      case "ssh": return proto(c) === "ssh";
      default: return proto(c) === this.only;
    }
  }

  /** Conexiones que pasan el filtro. */
  private visible(): Conn[] {
    const q = this.filter.value.trim().toLowerCase();
    return app.remote.conns.filter((c) => this.passOnly(c) && (!q || `${c.name} ${c.host} ${c.group} ${c.user} ${c.url} ${c.notes}`.toLowerCase().includes(q)));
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
        const open = !!q || !!this.only || !folded.has(pre + s.path);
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
        const open = !!q || !!this.only || !folded.has(key);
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
    // 2.0: el cliente (primer nivel) queda fijado arriba al desplazar, con
    // cuántos equipos tiene y cuántos están conectados.
    const on = depth === 0 ? this.all(f).filter((c) => connState(c) === "on").length : 0;
    const el = h(`div.node.conn-folder${depth === 0 ? ".top" : ""}`, {
      style: { paddingLeft: "6px" },
      title: f.path,
      draggable: shared ? "false" : "true",
      ondragstart: (e: DragEvent) => { if (!shared) e.dataTransfer?.setData("text/drakode-folder", f.path); },
      // 2.2: clic en el nombre del cliente = su página; doble clic o la flecha pliegan.
      onclick: (e: MouseEvent) => {
        const onName = depth === 0 && !!(e.target as HTMLElement).closest(".label");
        if (onName && e.detail === 1) import("./clientpage").then((m) => m.openClientPage(f.name));
        else if (!onName || e.detail === 2) toggle();
      },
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
      indent(depth),
      h("span.chev", null, svg(open ? I.chevronDown : I.chevronRight)),
      folderIcon(open),
      h("span.label", null, displayName(f.name)),
      h("span.meta", null, depth === 0 ? `${count} ${count === 1 ? "equipo" : "equipos"}${on ? ` · ${on} conectad${on === 1 ? "o" : "os"}` : ""}` : String(count)),
      h("span.row-actions", null,
        iconButton(I.terminal, "Abrir varias…", null, (e) => { e.stopPropagation(); chooseAndOpen(f.path, this.all(f)); }, "icon-btn")),
    );
    return el;
  }

  private row(c: Conn, depth: number): HTMLElement {
    const p = proto(c);
    const meta = p === "cred" ? c.user : p === "web" ? (c.url || c.host).replace(/^https?:\/\//, "") : c.host;
    const state = connState(c);
    const el = h(`div.node.conn-row${this.selected === c.id ? ".selected" : ""}`, {
      style: { paddingLeft: "6px" },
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
        hideCard();
        this.selected = c.id;
        this.connMenu(c, e.clientX, e.clientY);
      },
      onmouseenter: () => scheduleCard(el, c, (x, y) => this.connMenu(c, x, y)),
      onmouseleave: () => leaveSoon(),
    },
      indent(depth),
      h("span.chev"),
      tileWithTun(c),
      h("span.label", null, c.production ? h("b.prod-tag", { "data-tip": "Equipo en producción: se confirman los comandos peligrosos" }, "PROD") : null, displayName(c.name)),
      meta ? h("span.cmeta", null, meta) : null,
      p === "cred" ? null : h(`span.cstate.${state}`, { "aria-label": STATE_LABEL[state] }),
    );
    return el;
  }

  private connMenu(c: Conn, x: number, y: number) {
    const p = proto(c);
    const on = app.remote.connected.has(c.id);
    const copy = (text: string, what: string) => writeClip(text).then((ok) => toast(ok ? `${what} copiado` : "No se pudo copiar", ok ? "info" : "error")).catch(() => {});
    // 1.9: menú corto: lo de siempre arriba y el resto en submenús (Abrir, Copiar, Más).
    const items: MenuItem[] = [{ title: true, label: `${typeLabel(c)} · ${c.user ? c.user + "@" : ""}${p === "web" ? c.url : c.host}` }];
    const openMore: MenuItem[] = [];
    const more: MenuItem[] = [];
    if (p === "ssh") {
      items.push(
        { label: "Abrir terminal", key: "Intro", action: () => import("./terminal").then((m) => m.openTerminal(c.id)) },
        { label: "Abrir archivos (SFTP)", key: "Ctrl+E", action: () => import("./filestab").then((m) => m.openFiles(c.id)) },
        mgmtWebItem(c),
      );
      openMore.push(
        { label: "Carpeta del servidor en el explorador", action: async () => {
          if (await app.remote.ensureConnected(c.id)) {
            await app.sidebar.openRemoteFolder(c.id, c.name, c.remoteDir || ".");
            app.sidebar.setView("files");
          }
        } },
        { label: "Un log en directo (tail -F)…", action: async () => {
          const path = await prompt("Ver un log en directo", "Ruta del log en el servidor (tail -F, no se descarga)", "/var/log/messages", { okLabel: "Seguir" });
          if (path) (await import("./terminal")).openTail(c.id, path);
        } },
      );
      openMore.push({ label: "Una web por esta conexión…", action: () => openWebVia(c) });
      more.push({ label: "Copia de configuración", action: () => import("./backupcfg").then((m) => m.configBackup(c)) });
      if (on && c.tunnels?.length) {
        more.push({ label: "Ver los túneles abiertos", action: async () => {
          const st = await api.tunnelStates(c.id).catch(() => []);
          toast(st.length ? st.map((t) => `${t.ok ? "✓" : "✗"} ${t.label}${t.error ? " · " + t.error : ""}`).join("\n") : "Sin túneles abiertos", "info", 8000);
        } });
      }
      more.push({ label: "Instalar mi clave pública en el servidor…", action: () => import("./conndialog").then((m) => m.installPublicKey(c)) });
    } else {
      items.push({ label: p === "rdp" ? "Abrir Escritorio remoto" : p === "web" ? "Abrir la web" : "Copiar usuario", key: "Intro", action: () => openConn(c) });
      if (p === "web") openMore.push({ label: settings.webMode === "browser" ? "En una pestaña de Drakode" : "En el navegador de Windows", action: () => (settings.webMode === "browser" ? import("./webtab").then((m) => m.openWebTab(c)) : openConn(c, true)) });
      if (p === "rdp") openMore.push({ label: settings.rdpMode === "mstsc" ? "En una pestaña de Drakode" : "Con mstsc (Windows)", action: () => (settings.rdpMode === "mstsc" ? import("./rdp").then((m) => m.openRdp(c)) : openConn(c, true)) });
    }
    if (openMore.length) items.push({ label: "Abrir", items: openMore });
    if (p === "ssh") items.push(on ? { label: "Desconectar", action: () => app.remote.disconnect(c.id) } : { label: "Conectar sin abrir", action: () => app.remote.connect(c.id) });

    const copyItems: MenuItem[] = [];
    if (p !== "cred" && p !== "web") copyItems.push({ label: "IP", action: () => copy(c.host, "IP") });
    if (p === "web") copyItems.push({ label: "Dirección", action: () => copy(c.url, "Dirección") });
    if (p === "ssh") copyItems.push({ label: "Comando ssh", action: () => copy(sshCommand(c), "Comando") });
    // 1.7: usuario y contraseña desde Bitwarden (la contraseña se borra del portapapeles a los 30 s).
    if (c.secretSource === "bitwarden" && c.secretRef) {
      copyItems.push({ label: "Usuario", action: () => import("./bwkey").then((m) => m.copyFromVault(c, "username")) });
      copyItems.push({ label: "Contraseña (se borra a los 30 s)", action: () => import("./bwkey").then((m) => m.copyFromVault(c, "password")) });
      copyItems.push({ label: "Ver la contraseña (15 s)", action: () => import("./bwkey").then((m) => m.revealPassword(c)) });
      more.push({ label: "Abrir la entrada de Bitwarden", action: () => import("./bwkey").then((m) => m.openItem(c)) });
    } else if (c.user) copyItems.push({ label: "Usuario", action: () => copy(c.user, "Usuario") });
    if (copyItems.length) items.push({ label: "Copiar", items: copyItems });
    // 2.1: credenciales de dentro del escritorio remoto (programas, SQL… de la guía).
    if (c.inner?.length && accessMod) items.push({ label: "Credenciales de dentro del escritorio", items: accessMod.innerMenu(c) });
    // 2.0: cómo entrar al cliente (【ACCESO】 de su guía CONEXIONES): VPN, token…
    const client = (c.group || "").split("/")[0].trim();
    const acc = client ? accessCachedSync(client) : null;
    if (acc) {
      const accItems: MenuItem[] = [];
      if (acc.text) accItems.push({ label: "Copiar la información de acceso", action: () => copy(acc.text, "Información de acceso") });
      for (const e of acc.entries) {
        const short = e.name.split(">").pop()?.trim() || e.name;
        accItems.push({ title: true, label: short });
        accItems.push({ label: "Copiar usuario", action: () => import("./bwkey").then((m) => m.copyItem(e.id, "username", short)) });
        accItems.push({ label: "Copiar contraseña (se borra a los 30 s)", action: () => import("./bwkey").then((m) => m.copyItem(e.id, "password", short)) });
      }
      if (accItems.length) items.push({ label: `Acceso de ${displayName(client)}`, items: accItems });
    }
    items.push({ separator: true, label: "" });

    if (c.shared) {
      items.push({ label: "Copiar a mi árbol personal", action: () => this.copyToMine(c) });
      if (more.length) items.push({ label: "Más", items: more });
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
      if (more.length) items.push({ label: "Más", items: more });
      contextMenu(x, y, items);
      return;
    }
    items.push({ label: "Editar…", key: "F4", action: () => app.remote.editConnection(c) });
    // 1.7: duplicar abre la copia para cambiarle lo que haga falta (IP, nombre…).
    items.push({ label: "Duplicar…", key: "Ctrl+D", action: () => this.duplicate(c) });
    if (p === "ssh") more.unshift({ label: c.production ? "Quitar la marca «en producción»" : "Marcar como equipo en producción", action: async () => {
      await api.connSave({ ...c, production: !c.production }).catch((e) => toast(errMsg(e), "error"));
      await app.remote.reloadConns();
      this.render();
    } });
    if (settings.teamFile) more.push({ label: "Proponer al árbol común…", action: () => proposeToTeam([c]) });
    if (more.length) items.push({ label: "Más", items: more });
    items.push({ separator: true, label: "" });
    items.push({ label: "Borrar…", key: "Supr", action: () => this.deleteConns([c]) });
    contextMenu(x, y, items);
  }

  private async duplicate(c: Conn) {
    try {
      // 2.0: la copia es personal: no la borra volver a cargar Bitwarden.
      const saved = await api.connSave({ ...c, id: "", name: `${c.name} (copia)`, personal: true, shared: false });
      await app.remote.reloadConns();
      this.selected = saved.id;
      this.render();
      const fresh = app.remote.conns.find((x) => x.id === saved.id);
      if (fresh) app.remote.editConnection(fresh);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  private folderMenu(f: Folder | null, x: number, y: number, shared = false) {
    const items: MenuItem[] = [];
    if (f) {
      const all = this.all(f);
      items.push({ title: true, label: shared ? `${f.path} · equipo (solo lectura)` : f.path });
      if (!f.path.includes("/")) {
        items.push({ label: "Página del cliente", action: () => import("./clientpage").then((m) => m.openClientPage(f.name)) });
        items.push({ label: "Comprobar todos los equipos", action: () => import("./clientpage").then((m) => { m.openClientPage(f.name); (app.ws.find(`client:${f.name}`) as InstanceType<typeof m.ClientTab> | undefined)?.checkAll(); }) });
      }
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
      items.push({ label: "Color del cliente", items: TAB_COLORS.map(([col, name]) => ({ label: `${cur === col ? "✓ " : ""}${col ? name : "Sin color"}`, swatch: col || undefined, action: () => {
        const map = { ...(settings.clientColors || {}) };
        if (col) map[f.name] = col;
        else delete map[f.name];
        update({ clientColors: map });
        app.ws.groups.forEach((g) => g.renderTabs());
      } })) });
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
      walk(this.tree(app.remote.conns.filter((c) => !c.shared)));
      // El árbol común guarda sus carpetas con «t:» delante.
      const mine = [...set];
      set.clear();
      walk(this.tree(app.remote.conns.filter((c) => c.shared)));
      const team = [...set].map((k) => `t:${k}`);
      set.clear();
      [...mine, ...team].forEach((k) => set.add(k));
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
    try {
      await (await import("./trash")).toTrash(mine);
    } catch (e) {
      return toast(`No se ha borrado nada: la papelera no se puede escribir (${errMsg(e)})`, "error");
    }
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
    // «/» separa carpetas: «Voz/Datos» crearía una dentro de otra sin querer.
    const clean = n.replace(/\s*\/\s*/g, "-").trim();
    const to = parent ? `${parent}/${clean}` : clean;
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
  // En modo demo las que se ven son ficticias: se exportan las de verdad.
  const conns = await api.connList().catch(() => null);
  if (!conns) return toast("No se han podido leer las conexiones", "error");
  const path = await saveDialog({ title: "Exportar conexiones", defaultPath: joinLocal(dir, `drakode-conexiones-${today()}.json`), filters: [{ name: "Conexiones de Drakode", extensions: ["json"] }] });
  if (!path) return;
  const data = { app: "Drakode", tipo: "conexiones", version: 2, exportado: new Date().toISOString(), usuariosPorTipo: settings.userByKind || {}, conexiones: conns };
  try {
    await api.writeText(path, JSON.stringify(data, null, 2) + "\n", "utf-8", "LF");
    toast(`Exportadas ${conns.length} conexiones a ${basename(path)} (sin contraseñas)`);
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
    const j = JSON.parse(doc.text.replace(/^\uFEFF/, ""));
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
  let r;
  try {
    if (choice === "replace") {
      await (await import("./trash")).toTrash(mine);
      r = await replaceConns(mine, [...fresh, ...dups.filter(([, m]) => m).map(([c]) => c)]);
    } else r = await addConns(fresh, new Set(mine.map((c) => c.id)));
  } catch (e) {
    await app.remote.reloadConns();
    return toast(errMsg(e), "error");
  }
  const added = r.ids.size;
  if (r.failed.length) toast(`${r.failed.length} conexiones no se han podido guardar${choice === "replace" ? "; las tuyas no se han borrado" : ""}.`, "error", 9000);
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
      connTile(c),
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
  const added = (await addConns(fresh, new Set(app.remote.conns.map((c) => c.id)))).ids.size;
  await app.remote.reloadConns();
  toast(`Importadas ${added} conexiones de Remote Desktop Manager`);
}

/** Sangría con guías finas (como el árbol de WebStorm). */
function indent(depth: number): HTMLElement | null {
  if (!depth) return null;
  const el = h("span.indent");
  for (let i = 0; i < depth; i++) el.appendChild(h("i"));
  return el;
}

type ConnStateKind = "on" | "fail" | "never" | "idle";
const STATE_LABEL: Record<ConnStateKind, string> = { on: "Conectada", fail: "Falló la última vez", never: "No se ha abierto nunca", idle: "" };

/** Verde si está abierta, rojo si falló la última vez, gris si no se ha usado nunca. */
export function connState(c: Conn): ConnStateKind {
  if (app.remote.connected.has(c.id) || app.ws?.groups.some((g) => g.tabs.some((t) => t.tabConn()?.id === c.id && t.live()))) return "on";
  if (failReason(c.id) !== null) return "fail";
  if (!lastUsed(c.id)) return "never";
  return "idle";
}

// ---------- ficha al pasar el ratón ----------

let cardTimer: number | undefined;
let cardEl: HTMLElement | null = null;

function hideCard() {
  clearTimeout(cardTimer);
  cardEl?.remove();
  cardEl = null;
}

/** 2.1: la ficha se queda si el ratón pasa a ella (tiene botones). */
function leaveSoon() {
  clearTimeout(cardTimer);
  cardTimer = window.setTimeout(() => {
    if (!cardEl?.matches(":hover")) hideCard();
  }, 220);
}

function scheduleCard(row: HTMLElement, c: Conn, menu: (x: number, y: number) => void) {
  hideCard();
  cardTimer = window.setTimeout(() => {
    if (!row.isConnected || !row.matches(":hover")) return;
    showCard(row, c, menu);
  }, 550);
}

function cardActions(c: Conn, menu: (x: number, y: number) => void): HTMLElement | null {
  const p = proto(c);
  if (p === "cred") return null;
  const btn = (label: string, fn: (b: HTMLElement) => void, primary = false) => {
    const b: HTMLElement = h(`button.cc-btn${primary ? ".primary" : ""}`, { onclick: (e: MouseEvent) => { e.stopPropagation(); fn(b); } }, label);
    return b;
  };
  const client = (c.group || "").split("/")[0].trim();
  const acc = client ? accessCachedSync(client) : null;
  return h("div.cc-actions", null,
    btn(connState(c) === "on" ? "Ir a la sesión" : "Conectar", () => { hideCard(); openConn(c); }, true),
    p === "ssh" ? btn("Archivos", () => { hideCard(); import("./filestab").then((m) => m.openFiles(c.id)); }) : null,
    acc?.text ? btn("Copiar acceso", () => {
      writeClip(acc.text).then((ok) => toast(ok ? "Información de acceso copiada" : "No se pudo copiar", ok ? "info" : "error")).catch(() => {});
    }) : null,
    h("span.grow"),
    btn("⋯", (b) => { const r = b.getBoundingClientRect(); hideCard(); menu(r.left, r.bottom + 4); }));
}

function showCard(row: HTMLElement, c: Conn, menu: (x: number, y: number) => void) {
  const p = proto(c);
  const dev = deviceType(c);
  const via = c.via ? app.remote.conns.find((x) => x.id === c.via) : null;
  const state = connState(c);
  const fail = failReason(c.id);
  const addr = p === "web" ? c.url || c.host : `${c.host}${c.port ? ":" + c.port : ""}`;
  const rows: [string, string | HTMLElement][] = [
    ["Tipo", `${KIND_LABEL[connKind(c)]}${dev && DEVICE_LABEL[dev] && !["web", "linux", "windows"].includes(dev) ? " · " + DEVICE_LABEL[dev] : ""}`],
    ["Dirección", h("span.mono", null, addr)],
  ];
  if (c.user) rows.push(["Usuario", h("span.mono", null, c.user)]);
  if (via) rows.push(["Pasa por", displayName(via.name)]);
  else if (c.jump) {
    const j = app.remote.conns.find((x) => x.id === c.jump);
    if (j) rows.push(["Bastión", displayName(j.name)]);
  }
  if (c.tunnels?.length) rows.push(["Túneles", `${c.tunnels.length}`]);
  if (c.secretSource === "bitwarden") rows.push(["Contraseña", "Bitwarden"]);
  rows.push(["Última vez", whenText(lastUsed(c.id))]);
  rows.push(["Estado", state === "on" ? "Conectada" : state === "fail" ? `Falló${fail ? ": " + fail : ""}` : "Sin abrir"]);
  cardEl = h("div.conn-card", { role: "dialog", "aria-label": `Ficha de ${displayName(c.name)}`, onmouseleave: () => leaveSoon() },
    h("div.cc-head", null, connTile(c, "lg"), displayName(c.name)),
    h("div.cc-grid", null, ...rows.flatMap(([k, v]) => [h("span", null, k), h("span", null, v)])),
    c.notes ? h("div.cc-notes", null, h("div.cc-label", null, "Guía"), c.notes.split("\n").slice(0, 6).join("\n").slice(0, 320)) : null,
    accessLine(c),
    cardActions(c, menu),
  );
  document.body.appendChild(cardEl);
  const r = row.getBoundingClientRect();
  const cr = cardEl.getBoundingClientRect();
  let left = r.right + 8;
  if (left + cr.width > window.innerWidth - 8) left = Math.max(8, r.left - cr.width - 8);
  let top = r.top - 6;
  if (top + cr.height > window.innerHeight - 8) top = window.innerHeight - cr.height - 8;
  cardEl.style.left = `${left}px`;
  cardEl.style.top = `${Math.max(8, top)}px`;
}
/** 2.0: primera línea de 【ACCESO】 del cliente en la ficha (poco intrusiva). */
function accessLine(c: Conn): HTMLElement | null {
  const client = (c.group || "").split("/")[0].trim();
  const acc = client ? accessCachedSync(client) : null;
  if (!acc?.text) return null;
  let first = acc.text.split("\n").find((l) => l.trim()) || "";
  if (settings.demoMode && demoMod) first = demoMod.demoText(first);
  return h("div.cc-access", null, h("span.cc-label", null, "Acceso"), first.trim());
}

let demoMod: typeof import("./anon") | null = null;
import("./anon").then((m) => (demoMod = m));
let accessMod: typeof import("./bwkey") | null = null;
import("./bwkey").then((m) => {
  accessMod = m;
  m.clientAccess("");
});
function accessCachedSync(client: string) {
  return accessMod?.accessCached(client) || null;
}

document.addEventListener("mousedown", (e) => {
  if (!cardEl?.contains(e.target as Node)) hideCard();
}, true);
window.addEventListener("blur", hideCard);

export function connIcon() {
  return svg(I.servers);
}
