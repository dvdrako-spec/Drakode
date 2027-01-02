// La barra de estado de lo que se ve: cliente › sede › equipo, si es de
// producción, por dónde se ha entrado y si sigue conectado. Con un archivo de
// texto delante la pinta el editor (línea, codificación, lenguaje…).
import { ACCESO, direccion } from "./accesos";
import { app } from "./app";
import { delanteDe, esCliente, nombreTira } from "./delante";
import type { Acceso } from "./equipos";
import { stripClient } from "./group";
import { displayName } from "./names";
import { hopConn } from "./route";
import type { Tab } from "./tabs";
import { clear, h } from "./util";

function estado(t: Tab): [string, string] | null {
  if (t.live() === null) {
    const c = t.tabConn();
    return c && app.remote.connected.has(c.id) ? ["Conectado", "on"] : null;
  }
  if (t.live()) return ["Conectado", "on"];
  if (t.connecting()) return ["Conectando…", "wait"];
  return [t.isCut() ? "Se ha cortado" : "Desconectado", "off"];
}

export function paintStatus(el: HTMLElement, t: Tab | null) {
  clear(el);
  if (!t) return;
  const d = delanteDe(t);
  const c = d.conn;
  const migas: string[] = [];
  if (esCliente(d.tira)) {
    migas.push(nombreTira(d.tira));
    if (c) migas.push(...(c.group || "").split("/").slice(1).map((x) => displayName(x.trim())).filter(Boolean));
  } else if (d.tira && !c) migas.push(nombreTira(d.tira));
  if (c) migas.push(stripClient(displayName(c.name), displayName(d.cliente)));
  const path = c ? "" : (t as { path?: string }).path || "";
  if (path) migas.push(path);
  el.append(h("span.est-migas", { title: path || migas.join(" › ") }, ...migas.flatMap((x, i) => (i ? [h("i", null, "›"), h("span", null, x)] : [h("span", null, x)]))));
  for (const it of t.status()) {
    const cls = `sb${it.strong ? ".strong" : ""}${it.badge ? ".badge" : ""}`;
    el.append(it.onClick ? h(`button.${cls}`, { title: it.tip, onclick: it.onClick }, it.text) : h(`span.${cls}`, { title: it.tip }, it.text));
  }
  if (c?.production) el.append(h("span.sb.produccion", { title: "Se pide confirmación antes de las órdenes peligrosas" }, "Producción"));
  if (c) {
    const hop = hopConn(c);
    const por = ACCESO[(c.protocol || "ssh") as Acceso]?.corto;
    el.append(h("span.sb.direccion", { title: hop ? `Pasando por ${displayName(hop.name)}` : undefined }, `${por ? por + " · " : ""}${c.user ? c.user + "@" : ""}${direccion(c)}${hop ? ` · por ${displayName(hop.name)}` : ""}`));
  }
  const e = estado(t);
  if (e) el.append(h(`span.sb.conexion.${e[1]}`, null, h("i.punto"), e[0]));
}
