// Entrar en un equipo por uno de sus accesos: los botones SSH, Windows, Web y
// SQL del árbol, Inicio, la página del cliente y la sesión.
import type { Conn } from "./api";
import { app } from "./app";
import { connState, openConn } from "./connections";
import { failReason } from "./connstate";
import { kindSvg } from "./conntype";
import { Acceso, ACCESOS, destino, Equipo, equipos } from "./equipos";
import { stripClient } from "./group";
import { displayName } from "./names";
import { hopConn } from "./route";
import type { Tab } from "./tabs";
import { contextMenu } from "./ui";
import { h } from "./util";

export const ACCESO: Record<Acceso, { corto: string; largo: string }> = {
  ssh: { corto: "SSH", largo: "SSH" },
  rdp: { corto: "Windows", largo: "escritorio remoto" },
  web: { corto: "Web", largo: "web" },
  sql: { corto: "SQL", largo: "consultas SQL" },
};
const PRINCIPAL: Acceso[] = ["ssh", "rdp", "web", "sql"];
const PUERTO: Record<string, number> = { ssh: 22, rdp: 3389, web: 443, sql: 1433 };

export const agrupa = (conns: Conn[]): Equipo[] => equipos(conns, stripClient);
export const equipoDe = (c: Conn): Equipo | undefined => agrupa(app.remote.conns.filter((x) => x.group === c.group || x.id === c.id)).find((e) => e.conns.some((x) => x.id === c.id));

/** La IP, y el puerto si no es el de siempre. */
export function direccion(c: Conn): string {
  const d = destino(c);
  return d.puerto && d.puerto !== PUERTO[c.protocol] ? `${d.host}:${d.puerto}` : d.host;
}
/** «root@192.0.2.10:22, por Servidor puente»: adónde lleva un botón, sin abreviar nada. */
export function destinoTexto(c: Conn): string {
  const d = destino(c);
  const hop = hopConn(c);
  return `${c.user ? c.user + "@" : ""}${d.host}:${d.puerto}${hop ? `, por ${displayName(hop.name)}` : ""}`;
}

/** La pestaña de la sesión de esa conexión. Las de archivos no cuentan. */
export function sesionDe(c: Conn): Tab | undefined {
  const l = app.ws.allTabs().filter((t) => t.live() !== null && t.tabConn()?.id === c.id);
  return l.find((t) => t === app.ws.active) || l.find((t) => t.live()) || l[0];
}
/** Va a su pestaña si ya está abierta; si no, la abre. */
export function entra(c: Conn): Promise<void> | void {
  const t = sesionDe(c);
  if (t) app.ws.activate(t);
  else return openConn(c);
}

/** Las conexiones del acceso principal: SSH y, si no hay, Windows, Web o SQL. */
export function principal(e: Equipo): Conn[] {
  for (const a of PRINCIPAL) if (e.accesos[a]) return e.accesos[a]!;
  return e.conns;
}

/** Con dos del mismo tipo (dos usuarios) se pregunta: nunca se elige uno por sorpresa. */
export function entraPor(l: Conn[], x: number, y: number, otra = false) {
  const go = (c: Conn) => (otra ? openConn(c) : entra(c));
  if (l.length === 1) return void go(l[0]);
  contextMenu(x, y, [
    { title: true, label: `${ACCESO[l[0].protocol as Acceso]?.corto || ""}: ¿con qué usuario?` },
    ...l.map((c) => ({ label: `${sesionDe(c) && !otra ? "Ir a " : ""}${c.user || "sin usuario"}  ·  ${direccion(c)}`, action: () => void go(c) })),
  ]);
}

export function botonAcceso(e: Equipo, a: Acceso, hecho?: () => void): HTMLElement {
  const l = e.accesos[a]!;
  const on = l.some((c) => connState(c) === "on");
  const why = on ? undefined : l.map((c) => failReason(c.id)).find((x) => x !== null);
  const que = `${on ? "Ir a" : "Abrir"} ${ACCESO[a].largo} · ${displayName(e.nombre)}`;
  const tip = l.length > 1 ? `${que}\n${l.map(destinoTexto).join("\n")}` : `${que}\n${destinoTexto(l[0])}${why === undefined ? "" : `\nFalló la última vez${why ? ": " + why : ""}`}`;
  const el: HTMLElement = h(`button.acc-b.k-${a}${on ? ".on" : why !== undefined ? ".fail" : ""}`, {
    type: "button", tabindex: "-1", "data-acceso": a, "data-tip": tip, "aria-label": tip.replace(/\n/g, ", "),
    onclick: (ev: MouseEvent) => {
      ev.stopPropagation();
      const r = el.getBoundingClientRect();
      hecho?.();
      entraPor(l, r.left, r.bottom + 4);
    },
    ondblclick: (ev: MouseEvent) => ev.stopPropagation(),
  });
  el.innerHTML = kindSvg(a);
  el.append(h("span.acc-n", null, ACCESO[a].corto));
  if (l.length > 1) el.append(h("span.acc-x", null, String(l.length)));
  if (on || why !== undefined) el.append(h("i.punto"));
  return el;
}

export const botonesAcceso = (e: Equipo, hecho?: () => void): HTMLElement =>
  h("span.accesos", null, ...ACCESOS.filter((a) => e.accesos[a]).map((a) => botonAcceso(e, a, hecho)));
