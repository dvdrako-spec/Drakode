// La ficha de un cliente: sus siglas en un cuadro con su color.
import { autoColor } from "./group";
import { clientTone } from "./clientcolor";
import { displayName } from "./names";
import { settings } from "./settings";
import { h } from "./util";
import { siglas } from "./siglas";

export const tonoCliente = (client: string) => clientTone(settings.clientColors?.[client] || autoColor(client));

export const fichaCliente = (client: string): HTMLElement =>
  h("span.ficha", { "aria-hidden": "true", style: { "--tinta": tonoCliente(client) } }, siglas(displayName(client)));
