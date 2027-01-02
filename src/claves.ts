// Claves: el usuario y la contraseña del equipo abierto y de los demás de su
// cliente. Aquí no hay ningún secreto: la contraseña se pide a Bitwarden al
// copiarla o al verla, y al taparla sale del HTML.
import { api, BwAccess, Conn } from "./api";
import { app } from "./app";
import { direccion } from "./accesos";
import { bwState, clientAccess, copyFromVault, innerMenu, lockNow, ofTeam, onBwChange, sync, unlock } from "./bwkey";
import { credRow } from "./clientcreds";
import { esCliente, delante } from "./delante";
import { clienteDe, SIN_CLIENTE } from "./dequien";
import { fichaCliente } from "./ficha";
import { I } from "./icons";
import { displayName } from "./names";
import { P } from "./presentstate";
import { clientName, shortName } from "./route";
import { settings } from "./settings";
import type { SidePanel } from "./sidebar";
import { nada, secBoton, secCabeza } from "./sidehead";
import { contextMenu, toast } from "./ui";
import { clear, errCode, errMsg, h } from "./util";

const TAPADA = "••••••••••";
const VER_S = 15;
/** Por qué no se puede ver ahora, o "". */
const sinVer = () => (settings.demoMode ? "En el modo demo no se enseñan contraseñas" : P.on ? "Presentando no se enseñan contraseñas" : "");

/** Una por credencial: el mismo usuario por SSH y por web con la misma entrada sale una vez. */
export function credenciales(conns: Conn[]): Conn[] {
  const vistas = new Set<string>();
  return conns.filter((c) => {
    if (!c.user && c.secretSource !== "bitwarden") return false;
    const k = [c.host || c.url, c.user, c.secretSource === "bitwarden" ? c.secretRef : ""].join("\n");
    return !vistas.has(k) && !!vistas.add(k);
  });
}

export class KeysPanel implements SidePanel {
  el: HTMLElement;
  private cuerpo = h("div.sec-lista");
  private boveda = h("div.boveda");
  private firma = "";
  /** Tapa la que se está viendo, si hay alguna. */
  private tapa: (() => void) | null = null;
  private acceso: { cliente: string; datos: BwAccess | null } | null = null;

  constructor() {
    this.el = h("section.side-pane.seccion.keys-pane", { "aria-label": "Claves" },
      secCabeza("Claves", secBoton(I.refresh, "Actualizar", "Traer los cambios de Bitwarden", () => this.actualiza())),
      h("p.sec-frase", null, "Usuarios y contraseñas guardados en Bitwarden. Drakode no guarda ninguna."),
      this.boveda, this.cuerpo);
    document.addEventListener("drakode-tab", () => this.pinta());
    document.addEventListener("drakode-home", () => this.pinta());
    document.addEventListener("drakode-conns", () => this.pinta(true));
    onBwChange(() => this.pinta());
    window.addEventListener("blur", () => this.tapa?.());
  }

  onShow() {
    this.pinta(true);
  }
  onHide() {
    this.tapa?.();
  }

  private async actualiza() {
    const team = this.enEquipo();
    if (!bwState(team).unlocked && !(await unlock(team))) return;
    await sync(false, team);
    this.acceso = null;
    this.pinta(true);
  }

  /** El cliente que se ve y el equipo de delante. */
  private quien(): { cliente: string; conn: Conn | null; suyas: Conn[] } | null {
    const d = delante();
    if (!esCliente(d.tira) && d.tira !== SIN_CLIENTE) return null;
    if (d.tira === SIN_CLIENTE && !d.conn) return null;
    // Sin carpeta de cliente no se sabe qué más es suyo: solo la de delante.
    const suyas = d.cliente ? app.remote.conns.filter((c) => clienteDe(c) === d.cliente && c.protocol !== "cred") : [d.conn!];
    return { cliente: d.cliente, conn: d.conn, suyas };
  }
  /** ¿Las de este cliente están en la bóveda de la empresa? */
  private enEquipo(): boolean {
    const q = this.quien();
    return !!q && (q.conn?.secretSource === "bitwarden" ? ofTeam(q.conn) : q.suyas.some(ofTeam));
  }

  private pinta(force = false) {
    if (!app.ready || !this.el.isConnected) return this.tapa?.();
    const q = this.quien();
    const team = this.enEquipo();
    const abierta = bwState(team).unlocked;
    const firma = JSON.stringify([q?.cliente, q?.conn?.id, team, abierta, settings.demoMode, P.on, !!this.escribe()]);
    if (!force && firma === this.firma) return;
    this.firma = firma;
    this.tapa?.();
    clear(this.boveda);
    this.boveda.append(h(`span.punto${abierta ? "" : ".apagado"}`), h("span", null, `${team ? "Bóveda de la empresa" : "Bitwarden"} ${abierta ? (team ? "abierta" : "abierto") : team ? "bloqueada" : "bloqueado"}`),
      h("button.btn.small", { type: "button", onclick: () => (abierta ? lockNow(team) : unlock(team)) }, abierta ? "Bloquear" : "Desbloquear…"));
    const top = this.cuerpo.scrollTop;
    clear(this.cuerpo);
    if (!q) return void this.cuerpo.append(nada("Abre un equipo", "Aquí saldrán su usuario y su contraseña, y los de los demás equipos de su cliente."));
    const este = q.conn;
    const otras = credenciales([...(este ? [este] : []), ...q.suyas]).filter((c) => c.id !== este?.id);
    if (este && este.protocol !== "cred") this.cuerpo.append(h("div.grupo", null, "El equipo abierto"), this.una(este, true));
    if (otras.length) this.cuerpo.append(h("div.grupo", null, fichaCliente(q.cliente), h("span", null, este ? `Los demás de ${displayName(q.cliente)}` : displayName(q.cliente))), ...otras.map((c) => this.una(c, false)));
    if (!este && !otras.length) this.cuerpo.append(nada("Sin usuarios guardados", "Este cliente no tiene ningún equipo con usuario o enlazado a Bitwarden."));
    if (q.cliente) this.masDelCliente(q.cliente);
    this.cuerpo.scrollTop = top;
  }

  /** La VPN y los programas de dentro de los servidores: entradas que no son un equipo. */
  private masDelCliente(cliente: string) {
    const pon = (a: BwAccess | null) => {
      const l = [...(a?.entries || []), ...(a?.creds || [])];
      if (l.length) this.cuerpo.append(h("div.grupo", null, "VPN, programas y otros accesos"), h("div.cp-creds", null, ...l.map(credRow)));
    };
    if (settings.demoMode) return;
    if (this.acceso?.cliente === cliente) return pon(this.acceso.datos);
    const firma = this.firma;
    clientAccess(cliente).then((datos) => {
      this.acceso = { cliente, datos };
      // Mientras se leía se ha podido cambiar de cliente.
      if (this.firma === firma && this.quien()?.cliente === cliente) this.pinta(true);
    }).catch(() => {});
  }

  /** La terminal de delante, si admite que se le escriba la contraseña. */
  private escribe(): (() => void) | null {
    const t = app.ws.active as { typeSecret?: () => void; mode?: string; live?: () => unknown } | null;
    return t?.typeSecret && t.mode === "ssh" && t.live?.() ? () => t.typeSecret!() : null;
  }

  private una(c: Conn, esta: boolean): HTMLElement {
    const enlazada = c.secretSource === "bitwarden";
    const clave = h("dd.clave", null, enlazada ? TAPADA : "No está en Bitwarden: se pide al conectar");
    const b = (t: string, run: () => void, tip = "") => h("button.btn.small", { type: "button", "data-tip": tip || undefined, onclick: run }, t);
    const ver: HTMLElement = b("Ver", () => this.ver(c, clave, ver), `Se vuelve a tapar en ${VER_S} s`);
    ver.setAttribute("aria-pressed", "false");
    const dentro = innerMenu(c);
    const mas: HTMLElement = b("Dentro del escritorio…", () => { const r = mas.getBoundingClientRect(); contextMenu(r.left, r.bottom + 4, dentro); }, "Lo que se usa en los programas de ese servidor");
    const escribe = esta && enlazada ? this.escribe() : null;
    return h(`article.tarjeta${esta ? ".esta" : ""}`, { "aria-label": shortName(c), "data-id": c.id },
      h("div.tarjeta-cabeza", null, h("strong", null, shortName(c)), h("span.fila-dato", null, direccion(c))),
      h("dl.camino", null, h("dt", null, "Usuario"), h("dd", null, c.user || "El de la entrada de Bitwarden"), h("dt", null, "Contraseña"), clave),
      h("div.tarjeta-pie", null,
        enlazada ? b("Copiar contraseña", () => copyFromVault(c, "password"), "Se borra del portapapeles a los 30 s") : null,
        c.user || enlazada ? b("Copiar usuario", () => copyFromVault(c, "username")) : null,
        enlazada ? ver : null,
        escribe ? b("Escribirla en la terminal", escribe, "Si el equipo la está pidiendo. Ctrl+Mayús+P") : null,
        dentro.length ? mas : null,
        enlazada || c.shared || settings.demoMode ? null : b("Enlazar…", () => import("./connedit").then(async (m) => { if (await m.linkEntry(c)) this.pinta(true); }), "Elegir su entrada de Bitwarden")));
  }

  private async ver(c: Conn, donde: HTMLElement, boton: HTMLElement): Promise<void> {
    const era = boton.getAttribute("aria-pressed") === "true";
    this.tapa?.();
    if (era) return;
    const no = sinVer();
    if (no) return toast(no);
    const team = ofTeam(c);
    const firma = this.firma;
    if (!bwState(team).unlocked) {
      // Al desbloquear se repinta todo: se vuelve a pulsar sobre lo nuevo.
      await unlock(team);
      return;
    }
    try {
      const pw = await api.bwCopy(c.id, "password", true);
      // Mientras llegaba se ha podido cambiar de cliente, de panel o bloquear.
      if (!donde.isConnected || firma !== this.firma || clientName(c) !== (this.quien()?.cliente ?? null) || sinVer()) return;
      this.tapa?.();
      donde.textContent = pw;
      donde.classList.add("vista");
      boton.textContent = "Ocultar";
      boton.setAttribute("aria-pressed", "true");
      const reloj = window.setTimeout(() => this.tapa?.(), VER_S * 1000);
      this.tapa = () => {
        this.tapa = null;
        clearTimeout(reloj);
        donde.textContent = TAPADA;
        donde.classList.remove("vista");
        boton.textContent = "Ver";
        boton.setAttribute("aria-pressed", "false");
      };
    } catch (e) {
      if (errCode(e) === "locked") return void (await unlock(team));
      toast(errMsg(e), "error");
    }
  }
}
