import { api } from "./api";
import { toast } from "./ui";
import { errMsg } from "./util";

/** 2.5: con el sudo de Windows 11 «en línea», PowerShell como administrador va en una pestaña. */
let sudoInline = false;
export const adminInTab = () => sudoInline;
export const checkSudo = () => api.sudoInline().then((v) => (sudoInline = !!v)).catch(() => false);
export const adminLabel = () => `PowerShell como administrador${sudoInline ? "" : " (ventana aparte)"}`;

/** PowerShell como administrador: en una pestaña si Windows lo permite; si no, en una ventana aparte. Windows pide confirmación. */
export async function powershellAdmin(dir: string) {
  if (await checkSudo()) return void (await import("./terminal")).openLocalTerminal(dir, true);
  api.powershellAdmin(dir).catch((e) => {
    if (!String(errMsg(e)).startsWith("Cancelado")) toast(errMsg(e), "error");
  });
}
