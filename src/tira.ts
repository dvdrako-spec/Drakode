// La tira de la sesión: de quién es (cuando la cabecera no lo dice), las
// pestañas de su cliente, los otros accesos del mismo equipo y las acciones.
import { ACCESO, agrupa, direccion, entraPor, equipoDe, principal } from "./accesos";
import { app } from "./app";
import { fichaTira } from "./clientes";
import { connState } from "./connections";
import { kindSvg } from "./conntype";
import { delanteDe, esCliente, nombreTira, tiraDe } from "./delante";
import { type Acceso, ACCESOS } from "./equipos";
import { clienteDe, ESTE_PC } from "./dequien";
import type { Group } from "./group";
import { stripClient } from "./group";
import { I } from "./icons";
import { displayName } from "./names";
import type { Tab } from "./tabs";
import { contextMenu, iconButton, type MenuItem } from "./ui";
import { clear, h, svg } from "./util";

const ampliada = () => ["term-full", "focus-mode"].some((c) => document.body.classList.contains(c));
const esAhora = (t: Tab) => (t as { type?: string }).type;

/** «MX-ONE principal · CLIENTE EJEMPLO», para el botón de volver. */
function adonde(t: Tab): string {
  const d = delanteDe(t);
  const quien = nombreTira(d.tira);
  const que = d.conn ? stripClient(displayName(d.conn.name), displayName(d.cliente)) : t.title();
  return que === quien ? que : `${que} · ${quien}`;
}
export function volver(): Tab | null {
  return app.ws.lastUsed(app.ws.allTabs().filter((t) => tiraDe(t)));
}

/** El «+»: los demás equipos del cliente, o lo que se abre en este PC. */
export function botonMas(tira: string): HTMLElement {
  const nombre = nombreTira(tira);
  const label = esCliente(tira) ? `Abrir otro equipo de ${nombre}` : "Abrir otra cosa";
  const b: HTMLElement = iconButton(I.plus, label, null, () => {
    const r = b.getBoundingClientRect();
    if (!esCliente(tira)) return void import("./toolbar").then((m) => m.newTabMenu(r.left, r.bottom + 4));
    const equipos = agrupa(app.remote.conns.filter((c) => clienteDe(c) === tira && (c.protocol || "ssh") !== "cred"));
    const items: MenuItem[] = equipos.map((e) => ({
      label: stripClient(displayName(e.nombre), nombre), key: direccion(e.conns[0]),
      action: () => entraPor(principal(e), r.left, r.bottom + 4),
    }));
    contextMenu(r.left, r.bottom + 4, [
      { title: true, label: nombre },
      ...items,
      { separator: true, label: "" },
      { label: "Página del cliente", action: () => import("./clientpage").then((m) => m.openClientPage(tira)) },
    ]);
  }, "icon-btn.tira-mas");
  b.setAttribute("aria-haspopup", "menu");
  return b;
}

export class Tira {
  el: HTMLElement;
  private deQuien = h("div.de-quien");
  private saltos = h("div.saltos", { role: "group", "aria-label": "Accesos de este equipo" });
  private acciones = h("div.acciones", { role: "toolbar", "aria-label": "Acciones" });
  private visto = "";
  constructor(private g: Group, tabbar: HTMLElement) {
    this.el = h("div.tira", null, this.deQuien, tabbar, this.saltos, this.acciones);
  }

  pinta() {
    const t = this.g.active;
    const tira = t ? tiraDe(t) : "";
    const d = delanteDe(t);
    const e = d.conn && (d.conn.protocol || "ssh") !== "cred" ? equipoDe(d.conn) : undefined;
    const accesos = e ? ACCESOS.filter((a) => e.accesos[a]) : [];
    const quick = t?.quick() || [];
    const back = t && !tira ? volver() : null;
    // Solo se rehace si cambia algo: un botón que se repinta bajo el ratón no se puede pulsar.
    const clave = JSON.stringify([t?.id, tira, nombreTira(tira), d.conn?.id, accesos.map((a) => e!.accesos[a]!.map((c) => [c.id, connState(c)])), quick.map((q) => [q.label, q.pressed]), ampliada(), back && adonde(back)]);
    if (clave === this.visto) return;
    this.visto = clave;

    this.deQuien.replaceChildren(...(tira ? [fichaTira(tira), h("span", null, nombreTira(tira))] : []));
    this.deQuien.title = tira ? nombreTira(tira) : "";

    // Las otras puertas del mismo equipo: pasar de su SSH a su web es un clic.
    clear(this.saltos);
    if (e && accesos.length > 1 && t?.live() !== undefined) {
      const aqui = (d.conn!.protocol || "ssh") as Acceso;
      for (const a of accesos) {
        const l = e.accesos[a]!;
        const on = l.some((c) => connState(c) === "on");
        const esta = a === aqui && t!.live() !== null;
        const tip = esta ? `Estás en ${ACCESO[a].largo}` : `${on ? "Ir a" : "Abrir"} ${ACCESO[a].largo} · ${displayName(e.nombre)}`;
        const b: HTMLElement = h(`button.salto.k-${a}${on ? ".on" : ""}`, {
          type: "button", "aria-pressed": String(esta), "data-tip": tip, "aria-label": tip, "data-acceso": a,
          onclick: () => { if (!esta || l.length > 1) { const r = b.getBoundingClientRect(); entraPor(l, r.left, r.bottom + 4); } },
        });
        b.innerHTML = kindSvg(a);
        b.append(h("span", null, ACCESO[a].corto));
        this.saltos.append(b);
      }
    }

    clear(this.acciones);
    if (!t) return;
    if (!tira) {
      // Ajustes, Túneles, Trazas…: no son de nadie, así que se dice adónde se vuelve.
      this.acciones.append(back
        ? h("button.volver", { type: "button", onclick: () => app.ws.activate(back) }, svg(I.back), h("span", null, `Volver a ${adonde(back)}`))
        : h("button.volver", { type: "button", onclick: () => app.ws.closeTab(t) }, svg(I.x), h("span", null, "Cerrar")));
      return;
    }
    const conTexto = (icon: string, texto: string, tip: string, run: () => void) =>
      h("button.icon-btn.con-texto", { type: "button", "aria-label": tip, "data-tip": tip, onclick: () => { app.ws.focusGroup(this.g); run(); } }, svg(icon), h("span", null, texto));
    const ssh = esAhora(t) === "terminal" && tira !== ESTE_PC;
    if (ssh) this.acciones.append(conTexto(I.folder, "Archivos", "Archivos de este equipo", () => app.sidebar.setView("files")));
    for (const a of quick) {
      const b: HTMLElement = iconButton(a.icon, a.label, a.key || null, () => a.run(b), esAhora(t) === "terminal" ? "icon-btn rapida" : "icon-btn");
      if (a.pressed !== undefined) b.setAttribute("aria-pressed", String(a.pressed));
      this.acciones.append(b);
    }
    const escribe = (t as { typeSecret?: () => void }).typeSecret;
    if (ssh && escribe) this.acciones.append(conTexto(I.key, "Contraseña", "Usuario y contraseña de este equipo", () => escribe.call(t)));
    const full = ampliada();
    this.acciones.append(iconButton(full ? I.shrink : I.grow, full ? "Volver a la ventana" : "Solo la sesión", "F11", () => { app.ws.activate(t); import("./commands").then((m) => m.toggleF11()); }, "icon-btn"));
    const mas: HTMLElement = iconButton(I.more, "Más acciones", null, () => {
      app.ws.focusGroup(this.g);
      const r = mas.getBoundingClientRect();
      const own = t.sessionMenu();
      if (own.length) contextMenu(r.right - 300, r.bottom + 4, own);
      else app.ws.tabMenu(t, r.right - 300, r.bottom + 4);
    }, "icon-btn");
    mas.setAttribute("aria-haspopup", "menu");
    this.acciones.append(mas);
  }
}
