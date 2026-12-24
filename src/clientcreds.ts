// 2.3: usuarios y contraseñas de un cliente que no son una conexión: la VPN y
// lo que se usa dentro de sus servidores (programas, SQL, webs internas).
// Aquí solo hay nombres; la contraseña y la nota se piden a Bitwarden con un clic.
import { api, BwEntryRef } from "./api";
import { bwState, copyItem, ofTeam, openEntry, unlock } from "./bwkey";
import { writeClip } from "./clip";
import { I } from "./icons";
import { settings } from "./settings";
import { modal, toast } from "./ui";
import { errCode, errMsg, h, svg } from "./util";

const LABEL: Record<string, string> = { ".EXE": "Programa", EXE: "Programa", SQL: "SQL", WEB: "Web", HTTP: "Web", HTTPS: "Web", VPN: "VPN" };

/** «EQUIPO - USUARIO» sin el cliente ni el protocolo. */
export function shortName(e: BwEntryRef): string {
  const right = e.name.slice(e.name.indexOf(">") + 1).trim() || e.name;
  if (!e.kind) return right;
  const cut = right.toUpperCase().lastIndexOf(e.kind.toUpperCase());
  return cut > 0 && cut + e.kind.length === right.length ? right.slice(0, cut).replace(/[\s\-–—>]+$/, "") : right;
}

/** Una credencial con sus botones: usuario, contraseña y, si la tiene, la nota. */
export function credRow(e: BwEntryRef): HTMLElement {
  const short = shortName(e);
  const label = LABEL[(e.kind || "").toUpperCase()] || e.kind || "";
  return h("div.cp-entry", { title: e.name },
    h("span.grow", null, short, label ? h("span.cp-kind", null, label) : null),
    h("button.cp-mini", { onclick: () => copyItem(e.id, "username", short, e.vault) }, "Usuario"),
    h("button.cp-mini", { onclick: () => copyItem(e.id, "password", short, e.vault), title: "Se borra del portapapeles a los 30 s" }, "Contraseña"),
    e.note ? h("button.cp-mini", { onclick: () => showNote(e), title: "Leer la nota de Bitwarden" }, "Nota") : null);
}

/** Caja «Dentro de los servidores» de la página del cliente. */
export function credsBox(list: BwEntryRef[] | undefined): HTMLElement | null {
  if (!list?.length) return null;
  const rows = [...list].sort((a, b) => shortName(a).localeCompare(shortName(b), "es", { numeric: true }));
  return h("section.cp-box", null,
    h("div.cp-box-head", null, svg(I.key), h("b", null, "Otros usuarios y contraseñas"), h("span.muted", null, String(rows.length))),
    h("div.side-note", { style: { padding: "0", margin: "0" } }, "Programas, SQL y webs de dentro de los servidores, y entradas sin IP."),
    h("div.cp-creds", null, ...rows.map(credRow)));
}

/** Enseña la nota de una entrada. No se guarda. */
export async function showNote(e: BwEntryRef): Promise<void> {
  if (settings.demoMode) return toast("En el modo demo no se enseñan las notas");
  if (!e.id) return toast(`No encuentro la entrada «${shortName(e)}» en la bóveda`, "error");
  const team = ofTeam(e);
  if (!bwState(team).unlocked && !(await unlock(team))) return;
  let text = "";
  try {
    text = await api.bwNote(e.id, e.vault);
  } catch (x) {
    if (errCode(x) === "locked" && (await unlock(team))) return showNote(e);
    return toast(errMsg(x), "error");
  }
  let close = () => {};
  const d = h("div.dialog", null,
    h("h2", null, shortName(e)),
    h("p.muted", null, "Nota de Bitwarden. No se guarda en Drakode."),
    h("pre.cp-acc.cp-note", null, text || "(vacía)"),
    h("div.buttons", null,
      h("button.btn", { onclick: () => openEntry(e.id, e.vault) }, "Abrir en Bitwarden"), h("span.grow"),
      h("button.btn", { onclick: async () => toast((await writeClip(text)) ? "Nota copiada" : "No se pudo copiar") }, "Copiar"),
      h("button.btn.primary", { onclick: () => close() }, "Cerrar")));
  close = modal(d, () => {});
}
