// Panel «Conexiones» (1.2): árbol de carpetas por cliente como en RDM, con
// iconos por tipo (SSH, túnel, Escritorio remoto, web, credencial).
// La contraseña se pide al conectar y no se guarda en disco.
import { isMxOne, pcRegen } from "./pcregen";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api, Conn, normConn } from "./api";
import { app } from "./app";
import { addConns, replaceConns } from "./connstore";
import { I } from "./icons";
import { settings, update } from "./settings";
import { SidePanel } from "./sidebar";
import { chip, sideHead } from "./sidehead";
import { ask, confirm, contextMenu, iconButton, MenuItem, modal, prompt, toast } from "./ui";
import { CLIENT_COLORS, modernTone } from "./clientcolor";
import { basename, clear, errMsg, h, joinLocal, svg } from "./util";
import { displayName } from "./names";
import { folderIcon } from "./fileicon";
import { failReason, lastUsed, markUsed, onConnState } from "./connstate";
import { writeClip } from "./clip";
import { connTile, kindSvg } from "./conntype";
import { clientHopMenu, connHopMenu, hopConn, hopOf, openHop, shortName } from "./route";
import { clientTunnels, hasTunnels, openTunnels } from "./tunnelspanel";
import { cleanPath, inside, matches, pieces, remap, treeWords } from "./treefind";
import { answers } from "./waitfor";
import { ACCESO, agrupa, botonAcceso, direccion, entra, entraPor, principal, sesionDe } from "./accesos";
import { Acceso, ACCESOS, Equipo } from "./equipos";
import { fichaCliente } from "./ficha";
import { hideCard, justOpened, leaveSoon, pinSoon, scheduleCard } from "./conncard";

const QUICK_FOLDER = "Conexiones rápidas (sin guardar)";

interface Folder { name: string; path: string; folders: Map<string, Folder>; eqs: Equipo[] }

/** El nombre de la fila en el árbol: la primera de sus conexiones. */
const rid = (e: Equipo) => e.conns[0].id;
/** Los equipos del árbol. Las credenciales sueltas y las rápidas van solas. */
function rows(conns: Conn[]): Equipo[] {
  const alone = (c: Conn) => c.temporary || !(ACCESOS as string[]).includes(proto(c));
  return [...agrupa(conns.filter((c) => !alone(c))), ...conns.filter(alone).map((c): Equipo => {
    const [cliente = "", ...sede] = cleanPath(c.group).split("/");
    return { clave: c.id, nombre: c.name, cliente, sede: sede.join("/"), comun: !!c.shared, accesos: proto(c) === "cred" ? {} : { [proto(c)]: [c] }, conns: [c], produccion: c.production, repetido: false };
  })];
}
const eqName = (e: Equipo) => shortName({ ...e.conns[0], name: e.nombre });
const isOn = (e: Equipo) => e.conns.some((c) => connState(c) === "on");

function proto(c: Conn) {
  return c.protocol || "ssh";
}

export function connIconFor(c: Conn): string {
  const p = proto(c);
  if (p === "rdp") return I.rdp;
  if (p === "web") return I.web;
  if (p === "cred") return I.cred;
  if (p === "sql") return kindSvg("sql");
  return c.tunnels?.length ? I.tunnel : I.ssh;
}

function typeLabel(c: Conn): string {
  const p = proto(c);
  if (p === "rdp") return hopOf(c) ? "Escritorio remoto por túnel SSH" : "Escritorio remoto";
  if (p === "web") return hopOf(c) ? "Web por túnel SSH" : "Web";
  if (p === "cred") return "Credencial";
  if (p === "sql") return "Consultas SQL (solo lectura)";
  return c.tunnels?.length ? `SSH con ${c.tunnels.length} ${c.tunnels.length === 1 ? "túnel" : "túneles"}` : "SSH";
}

/** Comando ssh equivalente (para pegarlo en otra herramienta). */
export function sshCommand(c: Conn): string {
  const parts = ["ssh"];
  if (c.port && c.port !== 22) parts.push("-p", String(c.port));
  if (c.auth === "key" && c.keyPath) parts.push("-i", `"${c.keyPath}"`);
  const hops: string[] = [];
  for (let j = hopConn(c); j && hops.length < 6; j = hopConn(j)) hops.unshift(`${j.user ? j.user + "@" : ""}${j.host}${j.port && j.port !== 22 ? ":" + j.port : ""}`);
  if (hops.length) parts.push("-J", hops.join(","));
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
  const way = await openHop(c);
  if (way.why) throw new Error(way.why);
  if (way.hop) {
    port = await api.tunnelLocal(way.hop, c.host, port);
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
    } else if (p === "sql") {
      (await import("./sqltab")).openSql(c);
    } else if (p === "web" && settings.webMode !== "browser" && !external) {
      (await import("./webtab")).openWebTab(c);
    } else if (p === "web") {
      let url = c.url || c.host;
      if (!/^[a-z]+:\/\//i.test(url)) url = `https://${url}`;
      const way = await openHop(c);
      if (way.why) throw new Error(way.why);
      if (way.hop) {
        const u = new URL(url);
        const dport = Number(u.port) || (u.protocol === "http:" ? 80 : 443);
        const lport = await api.tunnelLocal(way.hop, u.hostname, dport);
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
  const jump = hopConn(c);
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
  const via = address && hopConn(c)?.id || c.id;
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

let panel: ConnPanel | null = null;
/** 2.3: el menú de clic derecho de una conexión, desde fuera del árbol. */
export function connMenuFor(c: Conn, x: number, y: number) {
  (panel ||= new ConnPanel()).connMenu(c, x, y);
}

export class ConnPanel implements SidePanel {
  el: HTMLElement;
  private list: HTMLElement;
  private filter: HTMLInputElement;
  /** Las marcadas: una con un clic, varias con Ctrl o Mayús. */
  private marked = new Set<string>();
  /** La última en la que se hizo clic: desde ella se cuenta con Mayús. */
  private anchor = "";
  /** Las filas de equipos tal como se ven, de arriba abajo. */
  private order: string[] = [];
  private byRow = new Map<string, Equipo>();
  /** El equipo de la pestaña abierta, y si queda por enseñar su rama. */
  private here = "";
  private pending = false;
  /** Lo que va saliendo de «Comprobar», mientras se ve en las filas. */
  private checks = new Map<string, CheckKind>();
  private checkEnd = new Map<string, number>();
  /** 2.1: filtro rápido del árbol (no se guarda: al reiniciar se ven todas). */
  private only: "" | "rdp" | "ssh" | "web" | "mxone" | "on" = "";
  private chips = h("div.side-chips", { role: "group", "aria-label": "Mostrar solo" });

  constructor() {
    panel = this;
    // 1.6: un solo campo: filtra el árbol y, con «usuario@ip», conecta sin guardar.
    this.filter = h("input.side-filter", { placeholder: "Buscar o usuario@ip", "aria-label": "Filtrar conexiones o conexión rápida", spellcheck: false }) as HTMLInputElement;
    this.filter.addEventListener("input", () => { this.render(); this.reveal(); });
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
        const r = (this.rowOf(rid(hits[0])) || this.filter).getBoundingClientRect();
        entraPor(principal(hits[0]), r.left + 24, r.bottom);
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
      const eqs = this.pickedRows();
      if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key) && !e.ctrlKey && !e.altKey) { e.preventDefault(); this.step(e.key); return; }
      if (e.key === "Escape" && eqs.length > 1) { e.preventDefault(); this.mark([]); return; }
      const picked = this.picked();
      if (e.key === "Delete" && eqs.length > 1) { e.preventDefault(); this.deleteConns(picked); return; }
      if (e.key === "Enter" && eqs.length > 1) { e.preventDefault(); this.openRows(eqs); return; }
      const q = eqs[0];
      if (!q || eqs.length > 1) return;
      if (e.key === "Enter") { e.preventDefault(); this.enter(q); return; }
      if (e.key === "F4" && !q.comun) { e.preventDefault(); this.which(q, "Editar", (c) => app.remote.editConnection(c)); return; }
      if (e.ctrlKey && e.key.toLowerCase() === "d" && !q.comun) { e.preventDefault(); this.which(q, "Duplicar", (c) => this.duplicate(c)); return; }
      if (e.key !== "Delete") return;
      e.preventDefault();
      if (q.comun) toast("Es del árbol común del equipo (solo lectura): no se puede borrar aquí", "info");
      else this.deleteConns(q.conns);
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
      const ids = draggedIds(e);
      if (ids.length) return this.moveTo(ids, "");
      const from = e.dataTransfer?.getData("text/drakode-folder");
      if (from) this.moveFolder(from, "");
    });
    onConnState(() => this.render());
    // Con el ratón encima no se mueve nada: se enseña la rama al salir.
    this.list.addEventListener("pointerleave", () => this.reveal());
    document.addEventListener("drakode-tab", () => this.follow());
    this.renderChips();
    this.el = h("div.side-pane.conn-pane", null,
      h("div.side-top", null, sideHead(this.filter, "Nueva conexión, carpeta, importar…", (x, y) => this.moreMenu(x, y), "", [
        iconButton(I.target, "Ir al equipo de la sesión", null, () => this.locate(), "icon-btn"),
        iconButton(I.foldAll, "Plegar todo", null, () => this.foldAll(), "icon-btn"),
      ], "Nueva"), this.chips),
      this.list, this.help());
  }

  /** Se ven al pulsar en el campo, y mientras haya uno puesto. */
  private renderChips() {
    clear(this.chips);
    const opts: [typeof this.only, string, string][] = [["on", "Abiertas", "Solo las conectadas"], ["ssh", "SSH", "Solo SSH"], ["rdp", "RDP", "Solo escritorio remoto"], ["web", "Web", "Solo web"], ["mxone", "MX-ONE", "Solo MX-ONE"]];
    this.chips.classList.toggle("on", !!this.only);
    this.chips.append(...opts.map(([k, label, tip]) => chip(label, this.only === k, () => {
      this.only = this.only === k ? "" : k;
      this.renderChips();
      this.render();
      this.reveal();
    }, tip)));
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

  /** Las que pueden salir en el árbol, sin filtrar. */
  private listed(): Conn[] {
    return app.remote.conns.filter((c) => !c.elevated && !(c.temporary && c.id.startsWith("sql-")));
  }

  /** Equipos que pasan el filtro: basta con una de sus conexiones, o con lo que suman todas. */
  private visible(): Equipo[] {
    const ws = treeWords(this.filter.value);
    const sum = (e: Equipo, k: "name" | "host" | "user" | "url" | "notes") => e.conns.map((c) => c[k] || "").join(" ");
    return rows(this.listed()).filter((e) => e.conns.some((c) => this.passOnly(c))
      && matches({ name: sum(e, "name"), host: sum(e, "host"), group: e.conns[0].group, user: sum(e, "user"), url: sum(e, "url"), notes: sum(e, "notes") }, ws));
  }

  private filtering(): boolean {
    return !!this.filter.value.trim() || !!this.only;
  }

  /** Las marcadas que siguen a la vista, en el orden del árbol. */
  private pickedRows(): Equipo[] {
    return this.order.filter((id) => this.marked.has(id)).flatMap((id) => this.byRow.get(id) || []);
  }
  private picked(): Conn[] {
    return this.pickedRows().flatMap((e) => e.conns);
  }

  /** Flechas, Inicio y Fin: de fila en fila. */
  private step(key: string) {
    if (!this.order.length) return;
    const at = this.order.indexOf(this.anchor);
    const to = key === "Home" ? 0 : key === "End" ? this.order.length - 1 : Math.max(0, Math.min(this.order.length - 1, at + (key === "ArrowDown" ? 1 : -1)));
    this.anchor = this.order[to];
    this.mark([this.anchor]);
    const el = this.rowOf(this.anchor);
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: "nearest" });
  }

  /** Doble clic o Intro: por el acceso principal. */
  private enter(e: Equipo) {
    const r = (this.rowOf(rid(e)) || this.list).getBoundingClientRect();
    if (proto(e.conns[0]) === "cred") void openConn(e.conns[0]);
    else entraPor(principal(e), r.left + 24, r.bottom);
  }

  /** Varios equipos a la vez, cada uno por su acceso principal. Si en alguno hay que elegir, se pregunta. */
  private openRows(eqs: Equipo[]) {
    const list = eqs.map(principal);
    if (list.some((l) => l.length > 1)) void chooseAndOpen("", list.flat());
    else void openList(list.flat());
  }

  /** Con varias conexiones en el equipo, se pregunta cuál. */
  private which(e: Equipo, what: string, run: (c: Conn) => void) {
    if (e.conns.length === 1) return run(e.conns[0]);
    const r = (this.rowOf(rid(e)) || this.list).getBoundingClientRect();
    contextMenu(r.left + 24, r.bottom, [{ title: true, label: `${what}: ¿qué conexión?` }, ...e.conns.map((c) => ({ label: accessName(c), action: () => run(c) }))]);
  }

  private mark(ids: string[]) {
    this.marked = new Set(ids);
    this.list.querySelectorAll<HTMLElement>(".conn-row").forEach((x) => x.classList.toggle("selected", this.marked.has(x.dataset.id!)));
  }

  // ----- la rama de la pestaña abierta -----

  /** Al cambiar de pestaña, el árbol va a su equipo. */
  private follow() {
    const id = app.ws.active?.tabConn()?.id || "";
    if (id === this.here) return;
    this.here = id;
    this.pending = !!id;
    this.drawBranch();
    this.reveal();
  }

  /** Abre la rama y la trae a la vista; filtrando o con el ratón encima, espera. */
  private reveal() {
    const c = this.pending && app.remote.conns.find((x) => x.id === this.here);
    if (!c || !this.list.isConnected || !this.list.offsetHeight) return;
    if (this.list.matches(":hover") || this.filtering()) return;
    // Si ya se ve (también plegada, si está conectada), basta con acercarla.
    if (!this.rowOf(c.id)) {
      const pre = c.shared ? "t:" : "";
      const g = c.temporary ? QUICK_FOLDER : cleanPath(c.group);
      const shut = new Set([pre + g, pre + g.split("/")[0], c.shared ? "§equipo" : "§personal"]);
      update({ connFolded: (settings.connFolded || []).filter((k) => !shut.has(k)) });
      this.render();
    }
    this.pending = false;
    this.rowOf(c.id)?.scrollIntoView({ block: "nearest" });
  }

  private rowOf(id: string): HTMLElement | null {
    return this.list.querySelector<HTMLElement>(`.conn-row[data-ids~="${CSS.escape(id)}"]`);
  }

  /** El equipo que se ve lleva una línea blanca a la izquierda. */
  private drawBranch() {
    this.list.querySelectorAll(".here").forEach((x) => x.classList.remove("here"));
    if (this.here) this.rowOf(this.here)?.classList.add("here");
  }

  /** «Ir al equipo de la sesión»: quita el filtro y abre su rama. */
  private locate() {
    const id = app.ws.active?.tabConn()?.id || "";
    if (!id) return toast("No hay ninguna sesión delante");
    this.filter.value = "";
    this.only = "";
    this.renderChips();
    this.render();
    this.here = id;
    this.pending = true;
    this.reveal();
    this.drawBranch();
  }

  /** La primera vez: cómo se entra en un equipo. */
  private help(): HTMLElement | null {
    if (settings.treeHelp === false) return null;
    const el = h("div.arbol-ayuda", { role: "note" },
      h("p", null, h("b", null, "Para entrar en un equipo"), " pulsa uno de sus botones:"),
      h("dl", null, ...([["ssh", "consola de comandos"], ["rdp", "escritorio remoto"], ["web", "página de gestión"], ["sql", "base de datos"]] as [Acceso, string][])
        .flatMap(([a, que]) => { const t = h(`dt.k-${a}`); t.innerHTML = kindSvg(a); t.append(h("span", null, ACCESO[a].corto)); return [t, h("dd", null, que)]; })),
      h("p", null, h("i.punto"), " El punto verde indica que ya está abierto. Con el botón derecho hay más opciones."),
      h("button.btn", { type: "button", onclick: () => { update({ treeHelp: false }); el.remove(); } }, "Cerrar la ayuda"));
    return el;
  }

  onShow() {
    this.render();
    this.follow();
    this.reveal();
  }

  /** `empty`: carpetas creadas a mano, que se ven aunque no tengan nada. */
  private tree(eqs: Equipo[], empty: string[] = []): Folder {
    const root: Folder = { name: "", path: "", folders: new Map(), eqs: [] };
    const at = (parts: string[]) => {
      let f = root;
      for (const p of parts) {
        if (!f.folders.has(p)) f.folders.set(p, { name: p, path: f.path ? `${f.path}/${p}` : p, folders: new Map(), eqs: [] });
        f = f.folders.get(p)!;
      }
      return f;
    };
    for (const path of empty) at(path.split("/"));
    for (const e of eqs) at(e.conns[0].temporary ? [QUICK_FOLDER] : cleanPath(e.conns[0].group).split("/").filter(Boolean)).eqs.push(e);
    return root;
  }

  private allRows(f: Folder): Equipo[] {
    return [...f.eqs, ...[...f.folders.values()].flatMap((x) => this.allRows(x))];
  }
  private all(f: Folder): Conn[] {
    return this.allRows(f).flatMap((e) => e.conns);
  }

  render() {
    const focused = this.list.contains(document.activeElement);
    clear(this.list);
    this.order = [];
    this.byRow.clear();
    const q = this.filter.value.trim();
    const ws = treeWords(q);
    const eqs = this.visible();
    const filtering = this.filtering();
    const made = filtering ? [] : settings.connFolders || [];
    if (!app.remote.conns.length && !(settings.connFolders || []).length) {
      this.list.appendChild(h("div.side-note", null, "Aún no hay conexiones. Pulsa + para crear una o importarlas."));
      this.list.appendChild(h("button.btn.small", { style: { margin: "0 14px" }, onclick: () => app.remote.editConnection() }, "Nueva conexión"));
      return;
    }
    const folded = new Set(settings.connFolded || []);
    const put = (list: Equipo[], inClient: boolean, sub = false) => {
      for (const e of [...list].sort((a, b) => a.nombre.localeCompare(b.nombre, "es", { numeric: true }))) {
        this.order.push(rid(e));
        this.byRow.set(rid(e), e);
        const el = this.row(e, inClient, ws);
        if (sub) el.classList.add("sub");
        this.list.appendChild(el);
      }
    };
    const vacia = () => this.list.appendChild(h("div.conn-empty", null, "Vacía. Suelta equipos aquí"));
    const live = (list: Equipo[]) => list.filter(isOn);
    const byName = (f: Folder) => [...f.folders.values()].sort((a, b) => a.name.localeCompare(b.name, "es"));
    // Las sedes son rótulos dentro del cliente, todos al mismo nivel: una carpeta
    // dentro de otra lleva los dos nombres.
    const sedes = (f: Folder, names: string[], pre: string) => {
      for (const s of byName(f)) {
        const path = [...names, s.name];
        if (s.eqs.length || !s.folders.size) {
          const open = filtering || !folded.has(pre + s.path);
          this.list.appendChild(this.sedeRow(s, path, open, pre, ws));
          put(open ? s.eqs : live(s.eqs), true, true);
          if (open && !s.eqs.length) vacia();
        }
        sedes(s, path, pre);
      }
    };
    const walk = (root: Folder, pre: string) => {
      // Filtrando se dice cuántos hay de cuántos.
      const whole = filtering ? this.tree(rows(this.listed()).filter((e) => e.comun === (pre === "t:"))) : root;
      for (const s of byName(root)) {
        const open = filtering || !folded.has(pre + s.path);
        const all = this.allRows(s);
        this.list.appendChild(this.folderRow(s, open, all.length, this.allRows(whole.folders.get(s.name) || s).length, pre, ws));
        // Plegado, lo que está conectado sigue a la vista.
        if (!open) put(live(all), true);
        else {
          put(s.eqs, true);
          if (!s.eqs.length && !s.folders.size) vacia();
          sedes(s, [], pre);
        }
      }
      put(root.eqs, false);
    };
    // 1.6: árbol COMÚN del equipo (solo lectura) arriba y el PERSONAL debajo.
    const team = eqs.filter((e) => e.comun);
    const mine = eqs.filter((e) => !e.comun);
    const hasTeam = app.remote.conns.some((c) => c.shared) || !!app.remote.teamError;
    if (hasTeam) {
      const section = (key: string, label: string, tip: string, n: number) => {
        const open = filtering || !folded.has(key);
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
        walk(this.tree(team), "t:");
      }
      if (section("§personal", "Personal", "Tus conexiones: solo las ves tú.", mine.length)) walk(this.tree(mine, made), "");
    } else {
      walk(this.tree(mine, made), "");
    }
    if (!eqs.length && filtering) this.list.appendChild(h("div.side-note", null, /@/.test(q) ? "Intro: conectar sin guardar" : "Sin coincidencias",
      h("button.btn.small", { type: "button", onclick: () => { this.filter.value = ""; this.only = ""; this.renderChips(); this.render(); this.filter.focus(); } }, "Quitar el filtro")));
    this.drawBranch();
    // Al repintar no se pierde el teclado (Supr, F4…).
    if (focused && this.marked.size) this.rowOf(this.marked.has(this.anchor) ? this.anchor : [...this.marked][0])?.focus({ preventScroll: true });
  }

  /** Menú del árbol común (clic derecho en «Equipo»). */
  private teamMenu(x: number, y: number) {
    contextMenu(x, y, [
      { title: true, label: settings.teamFile || (settings.bitwardenTeam ? "Bóveda de la empresa" : "Árbol común") },
      ...(settings.bitwardenTeam ? [{ label: "Actualizar desde la bóveda de la empresa", action: () => updateTeam() }] : []),
      ...(settings.teamFile || !settings.bitwardenTeam ? [{ label: "Volver a leer el árbol común", action: () => app.remote.loadTeam(false).then(() => this.render()) }] : []),
      { label: "Cambiar el archivo del árbol común…", action: () => import("./settingsview").then((m) => m.openSettings("conexiones")) },
    ]);
  }

  private toggle(key: string, open: boolean) {
    const set = new Set(settings.connFolded || []);
    if (open) set.add(key);
    else set.delete(key);
    // Lo que se pliega a mano se queda plegado.
    this.pending = false;
    update({ connFolded: [...set] });
    this.render();
  }

  /** Lo que comparten el cliente y sus sedes: menú, arrastrar y soltar. */
  private folderProps(f: Folder, shared: boolean) {
    const over = (e: DragEvent, on: boolean) => (e.currentTarget as HTMLElement).classList.toggle("drop", on);
    return {
      title: f.path,
      draggable: shared ? "false" : "true",
      ondragstart: (e: DragEvent) => { if (!shared) e.dataTransfer?.setData("text/drakode-folder", f.path); },
      oncontextmenu: (e: MouseEvent) => {
        e.preventDefault();
        this.folderMenu(f, e.clientX, e.clientY, shared);
      },
      ondragover: (e: DragEvent) => {
        if (shared || !(e.dataTransfer?.types.includes("text/drakode-conn") || e.dataTransfer?.types.includes("text/drakode-folder"))) return;
        e.preventDefault();
        over(e, true);
      },
      ondragleave: (e: DragEvent) => over(e, false),
      ondrop: (e: DragEvent) => {
        over(e, false);
        if (shared) return;
        e.preventDefault();
        e.stopPropagation();
        const ids = draggedIds(e);
        if (ids.length) return this.moveTo(ids, f.path);
        const from = e.dataTransfer?.getData("text/drakode-folder");
        if (from) this.moveFolder(from, f.path);
      },
    };
  }

  private folderRow(f: Folder, open: boolean, count: number, total: number, pre: string, ws: string[]): HTMLElement {
    const shared = pre === "t:";
    const quick = f.path === QUICK_FOLDER;
    // 2.0: el cliente (primer nivel) queda fijado arriba al desplazar, con
    // cuántos equipos tiene y cuántos están conectados.
    const on = this.allRows(f).filter(isOn).length;
    const act = (label: string, tip: string, run: () => void) => h("button.fold-act", { type: "button", "data-tip": tip, "aria-label": tip, onclick: (e: MouseEvent) => { e.stopPropagation(); run(); } }, label);
    return h("div.node.conn-folder.top", {
      ...this.folderProps(f, shared || quick),
      // 2.2: clic en el nombre del cliente = su página; doble clic o la flecha pliegan.
      onclick: (e: MouseEvent) => {
        const onName = !!(e.target as HTMLElement).closest(".label");
        if (onName && e.detail === 1) import("./clientpage").then((m) => m.openClientPage(f.name));
        else if (!onName || e.detail === 2) this.toggle(pre + f.path, open);
      },
    },
      h("span.chev", null, svg(open ? I.chevronDown : I.chevronRight)),
      quick ? folderIcon(open) : fichaCliente(f.name),
      h("span.label", null, ...marked(displayName(f.name), ws)),
      !open && on ? h("i.punto", { role: "img", "aria-label": on === 1 ? "1 abierto" : `${on} abiertos`, "data-tip": on === 1 ? "1 abierto" : `${on} abiertos` }) : null,
      // Cuántos equipos tiene; al filtrar, cuántos coinciden.
      h("span.meta", { "aria-label": `${count} equipos` }, count < total ? `${count} de ${total}` : count ? String(count) : null),
      h("span.fold-acts", null,
        count ? act("Comprobar", `Ver qué equipos de ${displayName(f.name)} contestan`, () => this.checkFolder(f, pre)) : null,
        shared || quick ? null : act("+", `Nueva conexión en ${displayName(f.name)}`, () => app.remote.editConnection(undefined, { group: f.path }))),
    );
  }

  /** La sede, como rótulo entre los equipos del cliente. */
  private sedeRow(f: Folder, names: string[], open: boolean, pre: string, ws: string[]): HTMLElement {
    return h(`div.node.conn-folder.sede${open ? "" : ".shut"}`, { ...this.folderProps(f, pre === "t:"), onclick: () => this.toggle(pre + f.path, open) },
      h("span.chev", null, svg(open ? I.chevronDown : I.chevronRight)),
      h("span.label", null, ...marked(names.map(displayName).join(" › "), ws)),
      open ? null : h("span.meta", null, String(f.eqs.length)));
  }

  /** Clic en una fila: sola, con Ctrl añade o quita, con Mayús todas las de en medio. */
  private pick(id: string, e: MouseEvent): boolean {
    if (e.shiftKey && this.order.includes(this.anchor)) {
      const [a, b] = [this.order.indexOf(this.anchor), this.order.indexOf(id)].sort((x, y) => x - y);
      this.mark(this.order.slice(a, b + 1));
      return true;
    }
    this.anchor = id;
    if (!e.ctrlKey) {
      this.mark([id]);
      return false;
    }
    const set = new Set(this.marked);
    if (!set.delete(id)) set.add(id);
    this.mark([...set]);
    return true;
  }

  private row(q: Equipo, inClient: boolean, ws: string[]): HTMLElement {
    const id = rid(q);
    const c = principal(q)[0];
    const cred = proto(c) === "cred";
    const meta = cred ? c.user : proto(c) === "web" && !q.accesos.ssh && !q.accesos.rdp ? (c.url || c.host).replace(/^https?:\/\//, "") : direccion(c);
    const menu = (x: number, y: number) => this.rowMenu(q, x, y);
    // La IP se esconde con el árbol estrecho, salvo que se esté buscando o haga falta para no confundir dos equipos.
    const ip = meta ? h("span.cmeta", null, ...marked(meta, ws)) : null;
    if (ip && (q.repetido || cred || ip.querySelector("mark"))) ip.classList.add("fija");
    const el = h(`div.node.conn-row${inClient ? ".in" : ""}${this.marked.has(id) ? ".selected" : ""}${isOn(q) ? ".viva" : ""}`, {
      "aria-label": displayName(q.nombre),
      title: displayName(q.conns.length > 1 ? q.nombre : c.name),
      "data-id": id,
      "data-ids": q.conns.map((x) => x.id).join(" "),
      draggable: q.comun ? "false" : "true",
      tabindex: "-1",
      onclick: (e: MouseEvent) => {
        el.focus({ preventScroll: true });
        if (this.pick(id, e)) return hideCard();
        // 2.3: un clic fija la ficha; el doble clic conecta (y no la enseña).
        if (e.detail < 2) pinSoon(el, c, (x, y) => this.connMenu(c, x, y), q.conns);
      },
      ondblclick: (e: MouseEvent) => {
        if (e.ctrlKey || e.shiftKey) return;
        justOpened(...q.conns.map((x) => x.id));
        this.enter(q);
      },
      ondragstart: (e: DragEvent) => this.dragRows(q, e),
      ondragend: () => this.list.querySelectorAll(".gone").forEach((x) => x.classList.remove("gone")),
      oncontextmenu: (e: MouseEvent) => {
        e.preventDefault();
        hideCard();
        const many = this.marked.has(id) ? this.pickedRows() : [];
        if (many.length > 1) return this.manyMenu(many, e.clientX, e.clientY);
        this.anchor = id;
        this.mark([id]);
        // Encima de un botón, el menú de ese acceso.
        const a = (e.target as HTMLElement).closest<HTMLElement>(".acc-b")?.dataset.acceso as Acceso | undefined;
        const l = a && q.accesos[a];
        if (l?.length === 1) this.connMenu(l[0], e.clientX, e.clientY);
        else menu(e.clientX, e.clientY);
      },
      onmouseover: (e: MouseEvent) => {
        const inBtn = !!(e.target as HTMLElement).closest(".acc-b");
        // Sobre un botón sale adónde lleva, no la ficha.
        if (inBtn) leaveSoon();
        else if (!el.contains(e.relatedTarget as Node | null) || (e.relatedTarget as HTMLElement | null)?.closest?.(".acc-b")) scheduleCard(el, c, (x, y) => this.connMenu(c, x, y), q.conns);
      },
      onmouseleave: () => leaveSoon(),
    },
      cred ? connTile(c) : null,
      h("span.label", null, q.produccion ? h("b.prod-tag", { "data-tip": "Equipo en producción: se confirman los comandos peligrosos" }, "PROD") : null, ...marked(eqName(q), ws)),
      this.checkOf(q) || ip,
      cred ? null : h("span.accesos", null, ...ACCESOS.filter((a) => q.accesos[a]).map((a) => botonAcceso(q, a, () => { hideCard(); justOpened(...q.conns.map((x) => x.id)); this.anchor = id; this.mark([id]); }))),
    );
    return el;
  }

  /** Lo que va saliendo de «Comprobar». Si no todos sus accesos contestan, se dice cuál. */
  private checkOf(q: Equipo): HTMLElement | null {
    const l = q.conns.flatMap((c) => { const k = this.checks.get(c.id); return k ? [{ c, k }] : []; });
    if (!l.length) return null;
    const one = l.find((x) => x.k === "wait") || (l.every((x) => x.k === l[0].k) ? l[0] : null);
    if (one) return checkLabel(one.c, one.k);
    const tip = l.map(({ c, k }) => `${accessName(c)}: ${CHECK[k]}`).join("\n");
    const bad = l.filter((x) => x.k === "no").map((x) => ACCESO[proto(x.c) as Acceso].corto);
    return h(`span.cres.${bad.length ? "no" : "hop"}`, { "data-tip": tip }, bad.length ? `${[...new Set(bad)].join(" y ")} no contesta` : "contesta en parte");
  }

  /** Menú de la fila: con un solo acceso, el de siempre. */
  private rowMenu(q: Equipo, x: number, y: number) {
    if (q.conns.length === 1) return this.connMenu(q.conns[0], x, y);
    const ssh = q.accesos.ssh || [];
    const user = (c: Conn) => (q.accesos[proto(c) as Acceso]!.length > 1 ? ` · ${c.user || "sin usuario"}` : "");
    const ips = [...new Set(q.conns.map((c) => c.host).filter(Boolean))];
    const copy = (text: string, what: string) => writeClip(text).then((ok) => toast(ok ? `${what} copiada` : "No se pudo copiar", ok ? "info" : "error")).catch(() => {});
    const open = q.conns.filter((c) => sesionDe(c));
    contextMenu(x, y, [
      { title: true, label: `${displayName(q.nombre)} · ${direccion(principal(q)[0])}` },
      ...ACCESOS.flatMap((a) => q.accesos[a] || []).map((c) => ({ label: `${sesionDe(c) ? "Ir a" : "Abrir"} ${ACCESO[proto(c) as Acceso].largo}${user(c)}`, action: () => void entra(c) })),
      ...(open.length ? [{ label: "Abrir otra sesión", items: open.map((c) => ({ label: accessName(c), action: () => void openConn(c) })) }] : []),
      ...ssh.map((c) => ({ label: `Abrir archivos (SFTP)${user(c)}`, action: () => void import("./filestab").then((m) => m.openFiles(c.id)) })),
      { separator: true, label: "" },
      ...ips.map((ip) => ({ label: ips.length > 1 ? `Copiar IP ${ip}` : "Copiar IP", action: () => void copy(ip, "IP") })),
      { label: "Comprobar si contesta", action: () => void this.check(q.conns) },
      { label: "Más opciones de", items: q.conns.map((c) => ({ label: `${accessName(c)}…`, action: () => this.connMenu(c, x, y) })) },
      ...(q.comun ? [] : [
        { separator: true, label: "" },
        { label: "Editar…", items: q.conns.map((c) => ({ label: accessName(c), action: () => void app.remote.editConnection(c) })) },
        { label: `Borrar sus ${q.conns.length} conexiones…`, key: "Supr", action: () => void this.deleteConns(q.conns) },
      ]),
    ]);
  }

  /** Se arrastra lo marcado si la fila es una de ellas; si no, solo ella. */
  private dragRows(q: Equipo, e: DragEvent) {
    const dt = e.dataTransfer;
    if (!dt || q.comun) return;
    const list = this.marked.has(rid(q)) ? this.pickedRows().filter((x) => !x.comun) : [q];
    dt.setData("text/drakode-conn", principal(q)[0].id);
    dt.setData("text/drakode-conns", JSON.stringify(list.flatMap((x) => x.conns.map((c) => c.id))));
    if (list.length < 2) return;
    const ghost = h("div.drag-many", null, `Mover ${list.length} equipos`);
    document.body.appendChild(ghost);
    dt.setDragImage(ghost, -12, -8);
    setTimeout(() => {
      ghost.remove();
      list.forEach((x) => this.rowOf(rid(x))?.classList.add("gone"));
    });
  }

  private manyMenu(eqs: Equipo[], x: number, y: number) {
    const list = eqs.flatMap((e) => e.conns);
    const mine = list.filter((c) => !c.shared);
    contextMenu(x, y, [
      { title: true, label: `${eqs.length} equipos marcados` },
      { label: `Abrir los ${eqs.length}`, key: "Intro", action: () => this.openRows(eqs) },
      { label: "Comprobar si contestan", action: () => this.check(list) },
      ...(mine.length === list.length ? [{ separator: true, label: "" }, { label: `Borrar los ${eqs.length}…`, key: "Supr", action: () => this.deleteConns(mine) }] : []),
    ]);
  }

  // ----- comprobar desde el árbol -----

  private checkFolder(f: Folder, pre: string) {
    // Plegado no se vería: se despliega.
    const shut = (settings.connFolded || []).filter((k) => !k.startsWith(pre) || !inside(k.slice(pre.length), f.path));
    if (shut.length !== (settings.connFolded || []).length) update({ connFolded: shut });
    return this.check(this.all(f));
  }

  /** Solo si se llega a su puerto; las contraseñas se comprueban en la página del cliente. */
  private async check(list: Conn[]) {
    const run = Date.now() + Math.random();
    const todo = list.filter((c) => proto(c) !== "cred");
    if (!todo.length) return;
    for (const c of todo) {
      this.checks.set(c.id, "wait");
      this.checkEnd.set(c.id, run);
    }
    this.render();
    const queue = [...todo];
    const worker = async () => {
      for (let c = queue.shift(); c; c = queue.shift()) {
        // Pasa por otro equipo que no está abierto: desde aquí no se puede saber.
        const hop = hopOf(c);
        const r: CheckKind = hop && !app.remote.connected.has(hop) ? "hop" : (await answers(c).catch(() => false)) ? "ok" : "no";
        if (this.checkEnd.get(c.id) !== run) continue;
        this.checks.set(c.id, r);
        const el = this.rowOf(c.id);
        const q = el && this.byRow.get(el.dataset.id!);
        const now = q && this.checkOf(q);
        if (now) el.querySelector(".cres")?.replaceWith(now);
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    setTimeout(() => {
      for (const c of todo) if (this.checkEnd.get(c.id) === run) {
        this.checks.delete(c.id);
        this.checkEnd.delete(c.id);
      }
      this.render();
    }, 12000);
  }

  connMenu(c: Conn, x: number, y: number) {
    const p = proto(c);
    const on = app.remote.connected.has(c.id);
    const copy = (text: string, what: string) => writeClip(text).then((ok) => toast(ok ? `${what} copiado` : "No se pudo copiar", ok ? "info" : "error")).catch(() => {});
    // 1.9: menú corto: lo de siempre arriba y el resto en submenús (Abrir, Copiar, Más).
    const items: MenuItem[] = [{ title: true, label: `${typeLabel(c)} · ${c.user ? c.user + "@" : ""}${p === "web" ? c.url : c.host}` }];
    const openMore: MenuItem[] = [];
    const more: MenuItem[] = [];
    if (p === "ssh") {
      items.push(
        ...(sesionDe(c) ? [{ label: "Ir a su terminal", key: "Intro", action: () => void entra(c) }] : []),
        { label: sesionDe(c) ? "Abrir otra terminal" : "Abrir terminal", key: sesionDe(c) ? undefined : "Intro", action: () => import("./terminal").then((m) => m.openTerminal(c.id)) },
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
      openMore.push({ label: "Qué llena el disco", action: () => import("./diskview").then((m) => m.openDisk(c)) });
      more.push({ label: "Reiniciar y volver a entrar…", action: () => import("./admin").then((m) => m.rebootAndBack(c)) });
      more.push({ label: "Copia de configuración", action: () => import("./backupcfg").then((m) => m.configBackup(c)) });
      if (isMxOne(c)) more.push({ label: "PC-Regen: recoger y bajar el zip", action: () => pcRegen(c) });
      more.push({ label: "Túneles…", action: () => openTunnels(c) });
      more.push({ label: "Instalar mi clave pública en el servidor…", action: () => import("./conndialog").then((m) => m.installPublicKey(c)) });
    } else {
      items.push({ label: p === "rdp" ? "Abrir Escritorio remoto" : p === "web" ? "Abrir la web" : p === "sql" ? "Consultar" : "Copiar usuario", key: "Intro", action: () => openConn(c) });
      if (p === "web") openMore.push({ label: settings.webMode === "browser" ? "En una pestaña de Drakode" : "En el navegador de Windows", action: () => (settings.webMode === "browser" ? import("./webtab").then((m) => m.openWebTab(c)) : openConn(c, true)) });
      if (p === "rdp") openMore.push({ label: "Consultas SQL de este servidor (solo lectura)", action: () => import("./sqltab").then((m) => m.openSqlOf(c)).catch((e) => toast(errMsg(e), "error")) });
      if (p === "rdp") openMore.push({ label: settings.rdpMode === "mstsc" ? "En una pestaña de Drakode" : "Con mstsc (Windows)", action: () => (settings.rdpMode === "mstsc" ? import("./rdp").then((m) => m.openRdp(c)) : openConn(c, true)) });
    }
    // 2.4: apagado o reiniciando: esperar y entrar en cuanto conteste.
    if (p !== "cred" && !on) openMore.push({ label: "Cuando responda", action: () => import("./waitfor").then((m) => m.waitFor(c)) });
    if (openMore.length) items.push({ label: "Abrir", items: openMore });
    const hopMenu = connHopMenu(c);
    if (hopMenu) more.unshift(hopMenu);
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
        accItems.push({ label: "Copiar usuario", action: () => import("./bwkey").then((m) => m.copyItem(e.id, "username", short, e.vault)) });
        accItems.push({ label: "Copiar contraseña (se borra a los 30 s)", action: () => import("./bwkey").then((m) => m.copyItem(e.id, "password", short, e.vault)) });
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
      this.marked = new Set([saved.id]);
      this.render();
      const fresh = app.remote.conns.find((x) => x.id === saved.id);
      if (fresh) app.remote.editConnection(fresh);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  private foldAll() {
    const keys: string[] = [];
    const walk = (x: Folder, pre: string) => x.folders.forEach((s) => { keys.push(pre + s.path); walk(s, pre); });
    const all = rows(this.listed());
    walk(this.tree(all.filter((e) => !e.comun), settings.connFolders || []), "");
    // El árbol común guarda sus carpetas con «t:» delante.
    walk(this.tree(all.filter((e) => e.comun)), "t:");
    this.pending = false;
    update({ connFolded: keys });
    this.render();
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
      if (!f.path.includes("/")) {
        items.push(clientHopMenu(f.name));
        if (hasTunnels(f.name)) items.push({ label: "Túneles", items: [
          { label: "Encender todos", action: () => clientTunnels(f.name, true) },
          { label: "Apagar todos", action: () => clientTunnels(f.name, false) },
          { label: "Verlos…", action: () => openTunnels() },
        ] });
      }
      items.push({ label: `Abrir todas (${all.filter((c) => proto(c) !== "cred").length})`, action: () => openList(all) });
      items.push({ label: "Abrir varias…", action: () => chooseAndOpen(f.path, all) });
      items.push({ label: "Copia de configuración de todas", action: () => import("./backupcfg").then((m) => m.configBackupAll(all)) });
      items.push({ separator: true, label: "" });
      if (shared) {
        items.push({ label: `Copiar la carpeta a mi árbol personal (${all.length})`, action: async () => { for (const c of all) await this.copyToMine(c, true); toast(`Copiadas ${all.length} conexiones a tu árbol`); } });
        if (all.some((c) => c.vault === "team")) items.push({ label: "Actualizar desde la bóveda de la empresa", action: () => updateTeam() });
        if (settings.teamFile) items.push({ label: "Volver a leer el árbol común", action: () => app.remote.loadTeam(false).then(() => this.render()) });
        contextMenu(x, y, items);
        return;
      }
    }
    // Una carpeta dentro de otra no tiene fila propia para la de encima.
    const up = f?.path.split("/").slice(0, -1).join("/") || "";
    if (f && up.includes("/")) {
      const parent = up.split("/").reduce<Folder | undefined>((x, n) => x?.folders.get(n), this.tree(rows(this.listed()).filter((e) => !e.comun), settings.connFolders || []));
      if (parent) items.push({ label: `Carpeta «${parent.name}»…`, action: () => this.folderMenu(parent, x, y) });
    }
    items.push({ label: "Nueva conexión aquí", action: () => app.remote.editConnection(undefined, { group: f?.path || "" }) });
    items.push({ label: "Nuevo enlace web aquí…", action: () => app.remote.editConnection(undefined, { group: f?.path || "", protocol: "web" }) });
    const webs = f ? this.all(f).filter((c) => proto(c) === "web") : [];
    if (webs.length) items.push({ label: `Abrir sus webs (${webs.length})`, action: () => webs.forEach((c) => openConn(c)) });
    items.push({ label: "Nueva carpeta…", action: async () => {
      const n = await prompt("Nueva carpeta", f ? `Dentro de «${f.path}»` : "Nombre (p. ej. el cliente)", "", { okLabel: "Crear" });
      if (n) this.newFolder(n, f?.path);
    } });
    if (f && !f.path.includes("/")) {
      // 1.7: color del cliente (raya fina en sus pestañas) y reconectar todo el cliente.
      const cur = modernTone(settings.clientColors?.[f.name] || "");
      items.push({ separator: true, label: "" });
      items.push({ label: "Color del cliente", items: CLIENT_COLORS.map(([col, name]) => ({ label: `${cur === col ? "✓ " : ""}${name}`, swatch: col || undefined, action: () => {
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
    items.push({ label: "Plegar todas", action: () => this.foldAll() });
    items.push({ label: "Desplegar todas", action: () => { update({ connFolded: [] }); this.render(); } });
    contextMenu(x, y, items);
  }

  /** Borra conexiones del árbol personal (una, o todas las de una carpeta). */
  private async deleteConns(list: Conn[], folder = "") {
    const mine = list.filter((c) => !c.shared);
    const forget = () => update({
      connFolders: remap(settings.connFolders || [], folder, ""),
      connFolded: remap(settings.connFolded || [], folder, ""),
    });
    if (!mine.length) {
      // Una carpeta vacía se quita sin más.
      if (folder) {
        forget();
        this.render();
      }
      return;
    }
    const many = !folder && mine.length > 1;
    const eqs = rows(mine);
    const title = many && eqs.length === 1 ? `¿Borrar «${displayName(eqs[0].nombre)}» y sus ${mine.length} conexiones?` : many && eqs.length < mine.length ? `¿Borrar ${eqs.length} equipos (${mine.length} conexiones)?` : many ? `¿Borrar ${mine.length} conexiones?` : folder ? `¿Borrar la carpeta «${folder}»?` : `¿Borrar la conexión «${mine[0].name}»?`;
    const text = folder
      ? `Se borran sus ${mine.length} ${mine.length === 1 ? "conexión" : "conexiones"} (también las de sus subcarpetas). No afecta a los servidores ni a Bitwarden.`
      : many ? `${mine.slice(0, 6).map((c) => (eqs.length === 1 ? accessName(c) : eqs.length < mine.length ? `${displayName(c.name)} (${ACCESO[proto(c) as Acceso]?.corto || "credencial"})` : displayName(c.name))).join(", ")}${mine.length > 6 ? ` y ${mine.length - 6} más` : ""}. No afecta a los servidores ni a Bitwarden.`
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
    if (folder && !fail) forget();
    this.marked.clear();
    await app.remote.reloadConns();
    this.render();
    const ok = mine.length - fail;
    toast(fail ? `Borradas ${ok}; ${fail} no se pudieron borrar` : folder ? `Carpeta borrada (${ok} ${ok === 1 ? "conexión" : "conexiones"})` : many ? `Borradas ${ok} conexiones` : `«${mine[0].name}» borrada`, fail ? "error" : "info");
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
    this.moveMade(f.path, to);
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
    if (!list.length && !(settings.connFolders || []).some((p) => inside(p, from))) return;
    for (const c of list) {
      const g = c.group.split("/").map((x) => x.trim()).filter(Boolean).join("/");
      await api.connSave({ ...c, group: to + g.slice(from.length) }).catch((e) => toast(errMsg(e), "error"));
    }
    this.moveMade(from, to);
    await app.remote.reloadConns();
    this.render();
    toast(`«${name}» movida${into ? ` a ${into.split("/").join(" › ")}` : " a la raíz"}${list.length ? ` (${list.length} ${list.length === 1 ? "conexión" : "conexiones"})` : ""}`);
  }

  /** Las carpetas creadas a mano y las plegadas siguen a la que se mueve o cambia de nombre. */
  private moveMade(from: string, to: string) {
    update({ connFolders: remap(settings.connFolders || [], from, to), connFolded: remap(settings.connFolded || [], from, to) });
  }

  /** Lleva una o varias a otra carpeta. */
  private async moveTo(ids: string[], folder: string) {
    const list = ids.flatMap((id) => app.remote.conns.find((x) => x.id === id && !x.shared && cleanPath(x.group) !== folder) || []);
    if (!list.length) return;
    const before = new Map(list.map((c) => [c.id, c.group]));
    const put = async (where: (c: Conn) => string) => {
      const done: Conn[] = [];
      let why = "";
      for (const { id } of list) {
        const c = app.remote.conns.find((x) => x.id === id);
        if (c) await api.connSave({ ...c, group: where(c) }).then(() => done.push(c), (e) => (why = errMsg(e)));
      }
      await app.remote.reloadConns();
      this.render();
      if (why) toast(`No se han podido mover ${list.length - done.length} de ${list.length}: ${why}`, "error");
      return done.length;
    };
    const moved = rows(list);
    const n = await put(() => folder);
    if (n) toast(`${moved.length === 1 ? `«${eqName(moved[0])}» movido` : `Movidos ${moved.length} equipos`} ${folder ? `a ${folder.split("/").map(displayName).join(" › ")}` : "fuera de las carpetas"}`, "info", 6000, ["Deshacer", () => void put((c) => before.get(c.id) || "")]);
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
      { label: "Túneles…", action: () => openTunnels() },
      { label: `${settings.treeAuto === false ? "✓ " : ""}Dejar el árbol fijo al conectar`, action: () => app.sidebar.pin(settings.treeAuto !== false) },
      { label: "Filas del árbol", items: ([["comfy", "Cómoda"], ["compact", "Compacta"]] as const).map(([k, l]) => ({ label: `${(settings.rowHeight || "comfy") === k ? "✓ " : ""}${l}`, action: () => { update({ rowHeight: k }); app.sidebar.setVisible(settings.sidebar); } })) },
      { label: "Árbol común del equipo…", action: () => import("./settingsview").then((m) => m.openSettings("conexiones")) },
      { label: "Generar una clave SSH…", action: () => import("./conndialog").then((m) => m.generateKey("drakode")) },
      { label: "Usuario por tipo de equipo…", action: () => import("./settingsview").then((m) => m.openSettings("conexiones")) },
    ]);
  }

  private async folderMenuNew() {
    const n = await prompt("Nueva carpeta", "Nombre (p. ej. el cliente)", "", { okLabel: "Crear" });
    if (!n) return;
    this.newFolder(n);
  }

  /** Una carpeta vacía: se recuerda en los ajustes hasta que se borre. */
  private newFolder(name: string, into = "") {
    const clean = name.replace(/\s*\/\s*/g, "-").trim();
    if (!clean) return;
    const path = into ? `${into}/${clean}` : clean;
    const pre = (settings.connFolded || []).filter((k) => !inside(path, k) && k !== "§personal");
    update({ connFolders: [...new Set([...(settings.connFolders || []), path])], connFolded: pre });
    // Con el filtro puesto no se vería.
    this.filter.value = "";
    this.render();
    this.list.querySelectorAll<HTMLElement>(".conn-folder").forEach((x) => { if (x.title === path) x.scrollIntoView({ block: "nearest" }); });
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
    conexiones: conns.map((c) => ({ ...c, id: "", shared: undefined, secretRef: c.secretSource === "bitwarden" && !c.vault ? c.secretRef : "", vault: undefined, commands: c.commands || [] })),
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
/** Lo que se está arrastrando: varias marcadas, o una. */
function draggedIds(e: DragEvent): string[] {
  const many = e.dataTransfer?.getData("text/drakode-conns");
  const one = e.dataTransfer?.getData("text/drakode-conn");
  try {
    if (many) return JSON.parse(many) as string[];
  } catch { /* vale la primera */ }
  return one ? [one] : [];
}

/** El texto, con lo que coincide con el filtro marcado. */
function marked(text: string, ws: string[]): (string | HTMLElement)[] {
  return ws.length ? pieces(text, ws).map((p) => (p.hit ? h("mark", null, p.t) : p.t)) : [text];
}

/** «SSH · root@192.0.2.10»: una de las conexiones de un equipo. */
function accessName(c: Conn): string {
  return `${ACCESO[proto(c) as Acceso]?.corto || "Credencial"} · ${c.user ? c.user + "@" : ""}${direccion(c)}`;
}

type CheckKind = "wait" | "ok" | "no" | "hop";
const CHECK: Record<CheckKind, string> = { wait: "probando…", ok: "contesta", no: "no contesta", hop: "sin probar" };
function checkLabel(c: Conn, k: CheckKind): HTMLElement {
  const via = k === "hop" ? hopConn(c) : null;
  return h(`span.cres.${k}`, via ? { "data-tip": `Se llega por ${displayName(via.name)}, que no está abierto` } : null, CHECK[k]);
}

type ConnStateKind = "on" | "fail" | "never" | "idle";

/** Verde si está abierta, rojo si falló la última vez, gris si no se ha usado nunca. */
export function connState(c: Conn): ConnStateKind {
  if (app.remote.connected.has(c.id) || app.ws?.groups.some((g) => g.tabs.some((t) => t.tabConn()?.id === c.id && t.live()))) return "on";
  if (failReason(c.id) !== null) return "fail";
  if (!lastUsed(c.id)) return "never";
  return "idle";
}

/** Pone al día «Equipo» con la bóveda de la empresa (al desbloquearla ya se hace solo). */
async function updateTeam() {
  const bw = await import("./bwkey");
  if (!bw.bwState(true).unlocked) return void bw.unlock(true);
  bw.loadTeamVault().then((p) => toast(`Árbol «Equipo» al día: ${p.conns.length} conexiones`)).catch((e) => toast(errMsg(e), "error", 9000));
}

let accessMod: typeof import("./bwkey") | null = null;
import("./bwkey").then((m) => {
  accessMod = m;
  m.clientAccess("");
});
function accessCachedSync(client: string) {
  return accessMod?.accessCached(client) || null;
}

export function connIcon() {
  return svg(I.servers);
}
