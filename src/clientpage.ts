// 2.2 (maqueta v7-1): página del cliente como una pestaña más. Equipos en
// tarjetas (clic = conectar), «Comprobar todos» (puerto + usuario), datos de la
// VPN de 【ACCESO】 para copiar, la guía CONEXIONES por equipo y la actividad.
import { api, Conn } from "./api";
import { app } from "./app";
import { connKind, connTile, KIND_LABEL } from "./conntype";
import { lastUsed, onConnState, whenText } from "./connstate";
import { autoColor, clientColor, stripClient } from "./group";
import { I } from "./icons";
import { displayName } from "./names";
import { settings } from "./settings";
import { CustomTab, StatusItem } from "./workspace";
import { toast } from "./ui";
import { clear, errCode, errMsg, h, svg } from "./util";
import { writeClip } from "./clip";

type Check = { state: "busy" | "ok" | "warn" | "fail"; text: string };

const pages = new Set<ClientTab>();
onConnState(() => pages.forEach((p) => p.render()));

export class ClientTab extends CustomTab {
  type = "panel" as const;
  el: HTMLElement;
  private checks = new Map<string, Check>();
  private checking = false;

  constructor(readonly client: string) {
    super();
    this.el = h("div.cpage");
    pages.add(this);
  }
  title() {
    return displayName(this.client);
  }
  key() {
    return `client:${this.client}`;
  }
  color() {
    return this.ccolor();
  }
  status(): StatusItem[] {
    return [];
  }
  dispose() {
    pages.delete(this);
  }
  onShow() {
    this.render();
  }

  private ccolor(): string {
    const any = this.conns()[0];
    return (any && clientColor(any)) || autoColor(this.client);
  }

  conns(): Conn[] {
    return app.remote.conns.filter((c) => !c.temporary && (c.group || "").split("/")[0].trim() === this.client);
  }

  render() {
    const conns = this.conns().sort((a, b) => a.name.localeCompare(b.name, "es", { numeric: true }));
    const state = (c: Conn) => (app.remote.connected.has(c.id) || app.ws.allTabs().some((t) => t.tabConn()?.id === c.id && t.live()) ? "on" : "");
    const on = conns.filter((c) => state(c) === "on").length;
    const sedes = [...new Set(conns.map((c) => (c.group || "").split("/")[1]?.trim()).filter(Boolean))];
    const color = this.ccolor();
    const initials = this.client.split(/\s+/).filter((w) => /^[A-Za-zÁÉÍÓÚÑ0-9]/.test(w)).slice(0, 2).map((w) => w[0].toUpperCase()).join("") || "?";
    const acc = accessCached(this.client);

    const btn = (label: string, icon: string, fn: () => void, cls = "") => h(`button.cp-btn${cls}`, { onclick: fn }, svg(icon), h("span", null, label));
    const head = h("header.cp-head", null,
      h("span.cp-avatar", { style: { background: color } }, initials),
      h("div.cp-title", null,
        h("h1", null, displayName(this.client)),
        h("div.cp-sub", null, `${conns.length} ${conns.length === 1 ? "equipo" : "equipos"}`, on ? h("span.cp-on", null, ` · ● ${on} conectad${on === 1 ? "o" : "os"}`) : null, sedes.length ? ` · Sede ${sedes.join(", ")}` : "")),
      h("span.grow"),
      btn(this.checking ? "Comprobando…" : "Comprobar todos", I.check, () => this.checkAll()),
      acc?.text ? btn("Copiar datos VPN", I.copy, () => copyText(acc.text, "Datos de la VPN")) : null,
      btn("Abrir varios…", I.bolt, () => import("./connections").then((m) => m.chooseAndOpen(this.client, conns)), ".primary"));

    const card = (c: Conn) => {
      const k = connKind(c);
      const ck = this.checks.get(c.id);
      const st = state(c) === "on" ? { cls: "on", text: "Conectado" } : ck ? { cls: ck.state, text: ck.text } : { cls: "", text: lastUsed(c.id) ? whenText(lastUsed(c.id)) : "Sin abrir" };
      const parts = (c.group || "").split("/").slice(1).map((x) => x.trim()).filter(Boolean);
      const chips: HTMLElement[] = [];
      const chip = (label: string, fn?: () => void) => chips.push(h("button.cp-chip", { onclick: (e: MouseEvent) => { e.stopPropagation(); fn ? fn() : open(); } }, label));
      const open = () => import("./connections").then((m) => m.openConn(c));
      if (k === "ssh") {
        chip("SSH");
        chip("SFTP", () => import("./filestab").then((m) => m.openFiles(c.id)));
      } else if (k === "rdp") chip("RDP");
      else if (k === "web") chip("WEB");
      else if (k === "vpn") chip("VPN");
      const via = c.via ? app.remote.conns.find((x) => x.id === c.via) : null;
      if (via) chips.push(h("span.cp-chip.muted", null, `por ${stripClient(displayName(via.name), this.client)}`));
      return h("div.cp-card", { role: "button", tabindex: "0", onclick: open, title: `${c.name} · ${KIND_LABEL[k]}`, onkeydown: (e: KeyboardEvent) => e.key === "Enter" && open() },
        h("div.cp-card-top", null, connTile(c, "lg"),
          h("div.cp-card-name", null, h("b", null, stripClient(displayName(c.name), this.client)), h("span", null, [KIND_LABEL[k].split(" · ").pop(), ...parts].join(" · "))),
          h(`span.cp-state.${st.cls}`, { title: st.text }, st.text)),
        h("div.cp-addr", null, k === "web" ? c.url || c.host : c.host),
        h("div.cp-chips", null, ...chips));
    };

    const recent = conns.filter((c) => lastUsed(c.id)).sort((a, b) => lastUsed(b.id) - lastUsed(a.id)).slice(0, 6);
    const left = h("div.cp-main", null,
      h("div.cp-sec", null, "Equipos"),
      conns.length ? h("div.cp-grid", null, ...conns.map(card)) : h("div.side-note", null, "Este cliente aún no tiene equipos."),
      recent.length ? h("div.cp-sec", null, "Actividad reciente") : null,
      recent.length ? h("div.cp-activity", null, ...recent.map((c) => h("div.cp-act", null, h("span.when", null, whenText(lastUsed(c.id))), h("span", null, `${stripClient(displayName(c.name), this.client)} · ${KIND_LABEL[connKind(c)].split(" · ")[0]}`)))) : null);

    const side = h("aside.cp-side", null,
      acc ? h("section.cp-box", null,
        h("div.cp-box-head", null, svg(I.key), h("b", null, "Acceso VPN"), h("span.muted", null, "de 【ACCESO】")),
        acc.text ? h("pre.cp-acc", null, settings.demoMode && demoMod ? demoMod.demoText(acc.text) : acc.text) : null,
        ...acc.entries.map((e) => {
          const short = e.name.split(">").pop()?.trim() || e.name;
          return h("div.cp-entry", null, h("span.grow", null, short),
            h("button.cp-mini", { onclick: () => import("./bwkey").then((m) => m.copyItem(e.id, "username", short)) }, "Usuario"),
            h("button.cp-mini", { onclick: () => import("./bwkey").then((m) => m.copyItem(e.id, "password", short)), title: "Se borra del portapapeles a los 30 s" }, "Contraseña"));
        })) : null,
      h("section.cp-box", null,
        h("div.cp-box-head", null, svg(I.openFile), h("b", null, "Guía CONEXIONES")),
        ...guide(conns, this.client)));

    clear(this.el);
    this.el.append(head, h("div.cp-body", null, left, side));
  }

  /** Puerto y, si hay contraseña en el gestor, el usuario. Las que van por túnel se dejan. */
  async checkAll() {
    if (this.checking) return;
    this.checking = true;
    const conns = this.conns();
    for (const c of conns) this.checks.set(c.id, { state: "busy", text: "Comprobando…" });
    this.render();
    let i = 0;
    const next = async (): Promise<void> => {
      const c = conns[i++];
      if (!c) return;
      this.checks.set(c.id, await checkOne(c).catch((e) => ({ state: "fail" as const, text: errMsg(e) })));
      this.render();
      return next();
    };
    await Promise.all([next(), next(), next()]);
    this.checking = false;
    this.render();
    const bad = [...this.checks.values()].filter((x) => x.state === "fail").length;
    toast(bad ? `${bad} de ${conns.length} equipos con problemas` : `Los ${conns.length} equipos responden`, bad ? "error" : "info", 6000);
  }
}

async function checkOne(c: Conn): Promise<Check> {
  const k = connKind(c);
  if (k === "vpn") return { state: "warn", text: "Credencial" };
  if (c.via) return { state: "warn", text: "Por túnel: ábrela" };
  let host = c.host;
  let port = Number(c.port) || (k === "rdp" ? 3389 : k === "web" ? 443 : 22);
  if (k === "web") {
    try {
      const u = new URL(/^https?:/i.test(c.url) ? c.url : `https://${c.url || c.host}`);
      host = u.hostname;
      port = Number(u.port) || (u.protocol === "http:" ? 80 : 443);
    } catch {
      return { state: "fail", text: "Dirección no válida" };
    }
  }
  const p = await api.testProbe(host, port).catch((e) => ({ ok: false, ms: 0, error: errMsg(e) }));
  if (!p.ok) return { state: "fail", text: "Sin respuesta" };
  if (k === "web" || c.secretSource !== "bitwarden") return { state: "ok", text: `Responde · ${p.ms} ms` };
  try {
    if (k === "ssh") await api.sftpTest(c);
    else await api.rdpCheck(c.id, null, null);
    return { state: "ok", text: `Usuario OK · ${p.ms} ms` };
  } catch (e) {
    const code = errCode(e);
    if (code === "auth_failed") return { state: "fail", text: "Usuario rechazado" };
    if (code === "need_secret") return { state: "warn", text: "Responde · sin contraseña" };
    // Huella o certificado sin aceptar: el puerto responde; se acepta al abrirla.
    if (/hostkey|cert_/.test(code)) return { state: "warn", text: "Responde · huella nueva" };
    return { state: "warn", text: `Responde · ${errMsg(e).slice(0, 40)}` };
  }
}

function guide(conns: Conn[], client: string): HTMLElement[] {
  const withNotes = conns.filter((c) => (c.notes || "").trim());
  if (!withNotes.length) return [h("div.side-note", null, "Sin guía: se rellena con la nota CONEXIONES de Bitwarden.")];
  return withNotes.map((c) => {
    let text = c.notes.trim().split("\n").slice(0, 8).join("\n");
    if (settings.demoMode && demoMod) text = demoMod.demoText(text);
    return h("div.cp-guide", null, connTile(c), h("div", null, h("b", null, stripClient(displayName(c.name), client)), h("pre", null, text)));
  });
}

function copyText(text: string, what: string) {
  writeClip(text).then((ok) => toast(ok ? `${what} copiados` : "No se pudo copiar", ok ? "info" : "error")).catch(() => {});
}

let demoMod: typeof import("./anon") | null = null;
import("./anon").then((m) => (demoMod = m));
let bw: typeof import("./bwkey") | null = null;
import("./bwkey").then((m) => (bw = m));
function accessCached(client: string) {
  return bw?.accessCached(client) || null;
}

export function openClientPage(client: string) {
  const key = `client:${client}`;
  const t = app.ws.find(key);
  if (t) return app.ws.activate(t);
  const p = new ClientTab(client);
  app.ws.addTab(p);
  p.render();
}
