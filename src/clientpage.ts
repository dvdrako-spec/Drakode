// 2.2 (maqueta v7-1): página del cliente como una pestaña más. Equipos en
// tarjetas (clic = conectar), «Comprobar todos» (puerto + usuario), datos de la
// VPN de 【ACCESO】 para copiar, la guía CONEXIONES por equipo y la actividad.
// 2.3: vista «Lista» para revisar y corregir IP, usuario y contraseña de todos.
import { api, Conn } from "./api";
import { app } from "./app";
import { accessCached } from "./bwkey";
import { credsBox } from "./clientcreds";
import { vpnPass } from "./vpnpass";
import { secretCell } from "./conncard";
import { addressOf, editable, editInPlace, saveAddress, saveUser } from "./connedit";
import { connKind, connTile, KIND_LABEL } from "./conntype";
import { lastUsed, onConnState, whenText } from "./connstate";
import { realConn } from "./anon";
import { clientTone, inkOn } from "./clientcolor";
import { autoColor, clientColor, stripClient } from "./group";
import { logoSvg } from "./logo";
import { materialOf, materialSection } from "./material";
import { clientHop, clientHopMenu, hopConn } from "./route";
import { I } from "./icons";
import { displayName } from "./names";
import { settings, update } from "./settings";
import { CustomTab, StatusItem } from "./workspace";
import { contextMenu, toast } from "./ui";
import { clear, errCode, errMsg, h, svg } from "./util";

type Check = { state: "busy" | "ok" | "warn" | "fail"; text: string };

const pages = new Set<ClientTab>();
onConnState(() => pages.forEach((p) => p.render()));
document.addEventListener("drakode-conns", () => pages.forEach((p) => p.render()));

/** Lo que le falta a una conexión para abrirla sin preguntar nada. */
function missing(c: Conn): ("host" | "user" | "secret")[] {
  if (!editable(c)) return [];
  const k = c.protocol || "ssh";
  const out: ("host" | "user" | "secret")[] = [];
  if (k !== "cred" && !(k === "web" ? c.url || c.host : c.host)) out.push("host");
  if ((k === "ssh" || k === "rdp" || k === "sql") && !c.user) out.push("user");
  const byPassword = k === "rdp" || k === "sql" || k === "cred" || (k === "ssh" && (c.auth || "password") === "password");
  if (byPassword && (c.secretSource !== "bitwarden" || !c.secretRef)) out.push("secret");
  return out;
}

export class ClientTab extends CustomTab {
  type = "panel" as const;
  el: HTMLElement;
  private checks = new Map<string, Check>();
  private checking = false;

  constructor(public client: string) {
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
    this.loadMaterial();
  }

  private ccolor(): string {
    const any = this.conns()[0];
    return (any && clientColor(any)) || autoColor(this.client);
  }

  conns(): Conn[] {
    return app.remote.conns.filter((c) => !c.temporary && (c.group || "").split("/")[0].trim() === this.client);
  }

  render() {
    // Se está corrigiendo un dato en la lista: al terminar se repinta.
    if (this.el.querySelector(".inline-edit:focus")) return;
    const listed = settings.clientView === "list";
    const rack = settings.clientView === "rack";
    const conns = this.conns().sort((a, b) => a.name.localeCompare(b.name, "es", { numeric: true }));
    const state = (c: Conn) => (app.remote.connected.has(c.id) || app.ws.allTabs().some((t) => t.tabConn()?.id === c.id && t.live()) ? "on" : "");
    const on = conns.filter((c) => state(c) === "on").length;
    const sedes = [...new Set(conns.map((c) => (c.group || "").split("/")[1]?.trim()).filter(Boolean))];
    const color = this.ccolor();
    const acc = accessCached(this.client);

    const review = conns.filter((c) => missing(c).length).length;
    const view = (v: "cards" | "rack" | "list", label: string) => h("button", { type: "button", role: "radio", "aria-checked": String(settings.clientView === v), onclick: () => { update({ clientView: v }); this.render(); } }, label);

    const btn = (label: string, icon: string, fn: (e: MouseEvent) => void, cls = "") => h(`button.cp-btn${cls}`, { onclick: fn }, svg(icon), h("span", null, label));
    // 2.3: cabecera entera del color del cliente, con el logo de fondo.
    const via = app.remote.conns.find((x) => x.id === clientHop(this.client));
    const hopName = via ? stripClient(displayName(via.name), displayName(this.client)) : "";
    const head: HTMLElement = h("header.cp-head", { style: { "--c": clientTone(color), "--ci": inkOn(color) } },
      svg(logoSvg(300)),
      h("div.cp-title", null,
        h("h1", null, displayName(this.client)),
        h("div.cp-sub", null, `${conns.length} ${conns.length === 1 ? "equipo" : "equipos"}`, on ? h("span.cp-on", null, ` · ● ${on} conectad${on === 1 ? "o" : "os"}`) : null, sedes.length ? ` · Sede ${sedes.join(", ")}` : "", review && listed ? h("span.cp-review", null, ` · ${review} por revisar`) : null)),
      h("span.grow"),
      h("div.segmented", { role: "radiogroup", "aria-label": "Vista de los equipos" }, view("cards", "Tarjetas"), view("rack", "Armario"), view("list", "Lista")),
      btn("Añadir equipo", I.plus, () => app.remote.editConnection(undefined, { group: this.client })),
      btn(this.checking ? "Comprobando…" : "Comprobar todos", I.check, () => this.checkAll()),
      btn(hopName ? `Por ${hopName}` : "Pasar por…", I.tunnel, (e) => {
        const b = (e.currentTarget as HTMLElement).getBoundingClientRect();
        contextMenu(b.left, b.bottom + 4, clientHopMenu(this.client).items!);
      }),
      btn("Abrir varios…", I.bolt, () => import("./connections").then((m) => m.chooseAndOpen(this.client, conns)), ".primary"));

    const stateOf = (c: Conn) => {
      const ck = this.checks.get(c.id);
      return state(c) === "on" ? { cls: "on", text: "Conectado" } : ck ? { cls: ck.state, text: ck.text } : { cls: "", text: lastUsed(c.id) ? whenText(lastUsed(c.id)) : "Sin abrir" };
    };
    const card = (c: Conn) => {
      const k = connKind(c);
      const st = stateOf(c);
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
      const via = hopConn(c);
      if (via) chips.push(h("span.cp-chip.muted", null, `por ${stripClient(displayName(via.name), this.client)}`));
      return h(`div.cp-card${rack && st.cls ? `.${st.cls}` : ""}`, { role: "button", tabindex: "0", onclick: open, title: `${c.name} · ${KIND_LABEL[k]}`, onkeydown: (e: KeyboardEvent) => e.key === "Enter" && open() },
        h("div.cp-card-top", null, connTile(c, "lg"),
          h("div.cp-card-name", null, h("b", null, stripClient(displayName(c.name), this.client)), h("span", null, [KIND_LABEL[k].split(" · ").pop(), ...parts].join(" · "))),
          h(`span.cp-state.${st.cls}`, { title: st.text }, st.text)),
        h("div.cp-addr", null, k === "web" ? (rack ? (c.url || c.host).replace(/^https?:\/\//i, "") : c.url || c.host) : c.host),
        rack ? h(`i.cp-face.${k === "rdp" || k === "web" ? k : "ssh"}`, { "aria-hidden": "true" }) : null,
        h("div.cp-chips", null, ...chips));
    };

    const again = () => this.render();
    const line = (c: Conn) => {
      const lack = missing(c);
      const st = stateOf(c);
      const can = editable(c);
      const cell = (value: string, label: string, fix: string, isMissing: boolean, save: (v: string) => Promise<boolean>) => {
        const td = h("td.mono");
        const edit = () => editInPlace(td, value, `${label} de ${displayName(c.name)}`, save, again);
        if (!can) td.append(value || "—");
        else if (isMissing) td.append(h("button.cp-fix", { onclick: edit }, fix));
        else td.append(h("button.cp-edit", { onclick: edit, title: `${value || "Sin usuario"} · clic para corregir` }, value || "—"));
        return td;
      };
      return h("tr", null,
        h("td", null, h("button.cp-name", { title: `Conectar con ${displayName(c.name)}`, onclick: () => import("./connections").then((m) => m.openConn(c)) }, connTile(c), h("span", null, stripClient(displayName(c.name), this.client)))),
        h("td.muted", null, (c.group || "").split("/").slice(1).map((x) => displayName(x.trim())).filter(Boolean).join(" › ") || "—"),
        c.protocol === "cred" ? h("td.muted", null, "—") : cell(addressOf(c), "Dirección", "Poner IP", lack.includes("host"), (v) => saveAddress(c, v)),
        cell(c.user, "Usuario", "Poner usuario", lack.includes("user"), (v) => saveUser(c, v)),
        h(`td.cp-secret${lack.includes("secret") ? ".lack" : ""}`, null, secretCell(c, again)),
        h("td", null, h(`span.cp-state.${st.cls}`, { title: st.text }, st.text)));
    };
    const table = () => h("div.cp-table", null, h("table", null,
      h("thead", null, h("tr", null, ...["Equipo", "Sede", "IP o dirección", "Usuario", "Contraseña", "Estado"].map((t) => h("th", { scope: "col" }, t)))),
      h("tbody", null, ...conns.map(line))));

    const recent = conns.filter((c) => lastUsed(c.id)).sort((a, b) => lastUsed(b.id) - lastUsed(a.id)).slice(0, 6);
    const left = h("div.cp-main", null,
      h("div.cp-sec", null, "Equipos"),
      conns.length ? (listed ? table() : h(`div.cp-grid${rack ? ".rack" : ""}`, null, ...conns.map(card), rack ? h("button.cp-slot", { type: "button", onclick: () => app.remote.editConnection(undefined, { group: this.client }) }, "Añadir equipo") : null)) : h("div.side-note", null, "Este cliente aún no tiene equipos."),
      recent.length ? h("div.cp-sec", null, "Actividad reciente") : null,
      recent.length ? h("div.cp-activity", null, ...recent.map((c) => h("div.cp-act", null, h("span.when", null, whenText(lastUsed(c.id))), h("span", null, `${stripClient(displayName(c.name), this.client)} · ${KIND_LABEL[connKind(c)].split(" · ")[0]}`)))) : null,
      this.mats);

    const side = h("aside.cp-side", null,
      credsBox(acc?.creds),
      h("section.cp-box", null,
        h("div.cp-box-head", null, svg(I.openFile), h("b", null, "Guía CONEXIONES")),
        ...guide(conns, this.client)));

    clear(this.el);
    this.el.append(head, vpnPass(this.client, acc, (s) => (settings.demoMode && demoMod ? demoMod.demoText(s) : s)) || "", h(`div.cp-body${listed ? ".listed" : ""}`, null, left, side));
  }

  /** 2.5: capturas, grabaciones, salidas, informes y registros del cliente. */
  private mats = h("div.cp-material");
  private async loadMaterial() {
    const list = await materialOf(this.client);
    this.mats.replaceChildren(...materialSection(this.client, list));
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
      this.checks.set(c.id, await checkOne(realConn(c)).catch((e) => ({ state: "fail" as const, text: errMsg(e) })));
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
  let host = c.host;
  let port = Number(c.port) || (k === "rdp" ? 3389 : k === "sql" ? 1433 : k === "web" ? 443 : 22);
  if (k === "web") {
    try {
      const u = new URL(/^https?:/i.test(c.url) ? c.url : `https://${c.url || c.host}`);
      host = u.hostname;
      port = Number(u.port) || (u.protocol === "http:" ? 80 : 443);
    } catch {
      return { state: "fail", text: "Dirección no válida" };
    }
  }
  const hop = hopConn(c);
  if (hop) {
    // 2.4: desde el equipo por el que pasa, si se puede abrir sin preguntar.
    const name = stripClient(displayName(hop.name), displayName((c.group || "").split("/")[0]));
    if (!app.remote.connected.has(hop.id) && !(await app.remote.connectQuiet(hop.id))) return { state: "warn", text: `Abre antes ${name}` };
    return api.routeCheck(hop.id, host, port).then((ms) => ({ state: "ok" as const, text: `Responde por ${name} · ${ms} ms` }), () => ({ state: "fail" as const, text: `Sin respuesta por ${name}` }));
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

let demoMod: typeof import("./anon") | null = null;
import("./anon").then((m) => (demoMod = m));
export function openClientPage(client: string) {
  const key = `client:${client}`;
  const t = app.ws.find(key);
  if (t) return app.ws.activate(t);
  const p = new ClientTab(client);
  app.ws.addTab(p);
  p.render();
}
