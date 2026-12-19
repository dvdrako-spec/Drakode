// 2.2: progreso de las transferencias SFTP en la pestaña (Archivos y la terminal
// del mismo servidor): una línea fina abajo, sin repintar las pestañas en cada paso.
export let transferFrac: number | null = null;

export function setTransferFrac(f: number | null) {
  const changed = (transferFrac === null) !== (f === null);
  transferFrac = f;
  if (changed) {
    import("./app").then(({ app }) => app.ws?.groups.forEach((g) => g.renderTabs())).catch(() => {});
    return;
  }
  document.querySelectorAll<HTMLElement>(".tab .tprog").forEach((el) => el.style.setProperty("--prog", String(f ?? 0)));
}
