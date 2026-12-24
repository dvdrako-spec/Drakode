// 2.5: el pase de acceso de un cliente: los datos de su VPN en una tarjeta, con
// un botón de copiar en cada uno. Drakode no abre el programa de la VPN.
import type { BwAccess } from "./api";
import { bridges, clientHop, vpnOf } from "./route";
import { copyItem } from "./bwkey";
import { credRow, shortName, showNote } from "./clientcreds";
import { writeClip } from "./clip";
import { I } from "./icons";
import { displayName } from "./names";
import { app } from "./app";
import { toast } from "./ui";
import { h, svg } from "./util";
import { parseVpn, userOf } from "./vpnparse";

const copy = (text: string, what: string) => writeClip(text).then((ok) => toast(ok ? `${what} en el portapapeles` : "No se pudo copiar", ok ? "info" : "error")).catch(() => {});

/** `cover`: cambia lo que se enseña en el modo demo. */
export function vpnPass(client: string, acc: BwAccess | null, cover: (s: string) => string): HTMLElement | null {
  if (!acc || !(acc.text || acc.entries.length)) return null;
  const v = parseVpn(acc.text);
  const e = acc.entries[0];
  const user = e ? userOf(shortName(e)) : "";
  const field = (label: string, shown: string, onCopy: () => void) => h("div", null, h("dt", null, label),
    h("dd", null, h("span", null, shown), h("button", { type: "button", "aria-label": `Copiar ${label.toLowerCase()}`, "data-tip": `Copiar ${label.toLowerCase()}`, onclick: onCopy }, svg(I.copy))));
  const steps = v.steps.length ? v.steps : ["Conecta la VPN con estos datos."];
  const how = vpnOf(client);
  const mv = displayName(bridges()[0]?.name || "Mi MV");
  const hop = app.remote.conns.find((c) => c.id === clientHop(client));
  const warn = how === "corta" || how === "mv" ? `Esta VPN corta la red del PC. Ábrela en ${mv}.` : hop ? `Conéctala en ${displayName(hop.name)}: los equipos pasan por ella.` : "";
  return h("section.pass", { "aria-label": `Acceso a ${displayName(client)}` },
    h("div.pass-data", null,
      h("p", null, "Acceso a"), h("h2", null, displayName(client)),
      h("dl", null,
        v.host ? field("Puerta de enlace", cover(v.host), () => copy(v.host, "Puerta de enlace")) : null,
        v.port ? field("Puerto", v.port, () => copy(v.port, "Puerto")) : null,
        e ? field("Usuario", user ? cover(user) : "En Bitwarden", () => copyItem(e.id, "username", shortName(e), e.vault)) : null,
        e ? field("Contraseña", "••••••••••", () => copyItem(e.id, "password", shortName(e), e.vault)) : null),
      acc.entries.length > 1 ? h("div.pass-more", null, ...acc.entries.slice(1).map(credRow)) : null),
    h("div.pass-how", null,
      h("h3", null, "Cómo se entra"),
      h("ol", null, ...steps.map((s) => h("li", null, cover(s)))),
      warn ? h("p.pass-warn", null, warn) : null,
      h("div.pass-btns", null,
        acc.text ? h("button", { type: "button", onclick: () => copy(acc.text, "Datos de la VPN") }, "Copiar todo") : null,
        e?.note ? h("button", { type: "button", onclick: () => showNote(e) }, "Leer la nota") : null)));
}
