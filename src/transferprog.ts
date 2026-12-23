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
      if (f === null && ok) document.querySelectorAll<HTMLElement>(".tab .tprog").forEach((el) => transferDone(Number(el.closest<HTMLElement>(".tab")!.dataset.tab)));
    }).catch(() => {});
    return;
  }
  document.querySelectorAll<HTMLElement>(".tab .tprog").forEach((el) => el.style.setProperty("--prog", String(f ?? 0)));
}
