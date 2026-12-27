// Una conexión no contesta: ¿es el equipo o es la red? Se prueban los demás
// equipos del cliente (solo si se llega a su puerto, sin contraseñas).
import type { Conn } from "./api";
import { app } from "./app";
import { displayName } from "./names";
import { clientKey, clientName, destOf, hopOf, shortName } from "./route";
import { h } from "./util";
import { answers } from "./waitfor";

interface Row { c: Conn; host: string; ok: boolean }

/** Los del mismo cliente, uno por IP y como mucho siete. */
function neighbours(c: Conn): Conn[] {
  const client = clientKey(clientName(c));
  if (!client) return [];
  const seen = new Set([destOf(c).host]);
  return app.remote.conns.filter((x) => {
    if (x.id === c.id || x.elevated || x.temporary || x.protocol === "cred" || clientKey(clientName(x)) !== client) return false;
    // Los que van por otro equipo cerrado no se pueden probar sin abrirlo.
    if (hopOf(x) && !app.remote.connected.has(hopOf(x))) return false;
    const { host } = destOf(x);
    return !!host && !seen.has(host) && !!seen.add(host);
  }).slice(0, 7);
}

export function verdict(client: string, others: number, up: number): [string, string] {
  if (!up) return [`No contesta ninguno de los ${others + 1} equipos de ${client}.`, "Lo más probable es que sea la VPN o la red, no este equipo."];
  if (up === others) return [others === 1 ? `El otro equipo de ${client} sí contesta.` : `Los otros ${others} equipos de ${client} sí contestan.`, "Lo más probable es que sea este equipo: apagado, reiniciando o con otra IP."];
  return [`${up === 1 ? "Contesta" : "Contestan"} ${up} de los otros ${others} equipos de ${client}.`, "La red llega, al menos a una parte. Puede ser este equipo o su tramo de red."];
}

/** El recuadro con el resultado, o null si no hay con quién comparar. */
export async function compare(c: Conn): Promise<HTMLElement | null> {
  const list = neighbours(c);
  if (!list.length) return null;
  const rows: Row[] = await Promise.all(list.map(async (x) => ({ c: x, host: destOf(x).host, ok: await answers(x).catch(() => false) })));
  const [main, rest] = verdict(displayName(clientName(c)), rows.length, rows.filter((r) => r.ok).length);
  return h("div.cs-near", null, h("p", null, h("b", null, main), ` ${rest}`),
    h("ul", null, ...[{ c, host: destOf(c).host, ok: false }, ...rows].map((r) => h(`li${r.ok ? ".ok" : ""}`, null, h("i"), h("b", null, shortName(r.c)), h("span", null, r.host), h("em", null, r.ok ? "contesta" : "no contesta")))));
}
