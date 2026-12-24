// 2.2: progreso de las transferencias SFTP en la pestaña (Archivos y la terminal
// del mismo servidor): una línea fina abajo, sin repintar las pestañas en cada paso.
import { transferDone } from "./effects";

export let transferFrac: number | null = null;

/** `ok`: ha terminado todo bien (2.3.1: la línea acaba en un ✓). */
export function setTransferFrac(f: number | null, ok = false) {
  const changed = (transferFrac === null) !== (f === null);
  transferFrac = f;
  if (changed) {
    import("./app").then(({ app }) => {
      app.ws?.groups.forEach((g) => g.renderTabs());
      if (f === null && ok) new Set([...document.querySelectorAll<HTMLElement>("[data-tab] .tprog")].map((el) => Number(el.closest<HTMLElement>("[data-tab]")!.dataset.tab))).forEach((id) => transferDone(id));
    }).catch(() => {});
    return;
  }
  document.querySelectorAll<HTMLElement>("[data-tab] .tprog").forEach((el) => el.style.setProperty("--prog", String(f ?? 0)));
}
