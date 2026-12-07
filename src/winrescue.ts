// 1.6.2: la ventana nunca se queda «atrapada» en pantalla completa por culpa de una web.
//
// Causa del fallo con Windows 365: cuando una página pide pantalla completa
// (Fullscreen API), Tauri pone en pantalla completa la VENTANA de Drakode entera
// aunque la página vaya en una pestaña. La ventana ocupaba todo el monitor y no
// se podía reducir. Ahora la página llena solo su pestaña y la ventana vuelve
// al modo que tenía Drakode. Además hay una salida de emergencia.
import { currentMonitor, getCurrentWindow, LogicalSize } from "@tauri-apps/api/window";

/** ¿Quiere Drakode la ventana en pantalla completa? (F11 de terminal o escritorio remoto en un monitor). */
async function wantedFullscreen() {
  const body = document.body.classList;
  if (!body.contains("term-full")) return false;
  if (body.contains("rdp-full")) return !(await import("./rdp")).isRdpSpanning();
  return true;
}

/** Deshace lo que una web haya cambiado en la ventana. Se repite un poco después por si llega tarde. */
export function keepWindowMode() {
  const fix = async () => {
    const w = getCurrentWindow();
    const want = await wantedFullscreen();
    if ((await w.isFullscreen()) !== want) await w.setFullscreen(want);
  };
  for (const ms of [0, 150, 600]) setTimeout(() => fix().catch(() => {}), ms);
}

/**
 * Salida de emergencia (Ctrl+Mayús+F11, menú ⋯ o el botón de maximizar cuando
 * la ventana está en pantalla completa sin querer): quita pantalla completa y
 * maximizado y deja la ventana a un tamaño normal, centrada en su monitor.
 */
export async function restoreWindow() {
  const w = getCurrentWindow();
  try {
    if (document.body.classList.contains("rdp-full")) await (await import("./rdp")).exitFull();
    if (document.body.classList.contains("term-full")) (await import("./terminal")).setFull(false);
    if (await w.isFullscreen()) await w.setFullscreen(false);
    if (await w.isMaximized()) await w.unmaximize();
    const m = await currentMonitor();
    const scale = m?.scaleFactor || 1;
    const mw = m ? m.size.width / scale : 1600;
    const mh = m ? m.size.height / scale : 1000;
    await w.setSize(new LogicalSize(Math.round(Math.min(1400, mw * 0.8)), Math.round(Math.min(900, mh * 0.8))));
    await w.center();
    (await import("./ui")).toast("Ventana restaurada a su tamaño normal");
  } catch (e) {
    (await import("./ui")).toast(String(e), "error");
  }
}

/** Maximizar/restaurar de la barra de título: si una web la dejó en pantalla completa, la saca. */
export async function toggleMaximizeSafe() {
  const w = getCurrentWindow();
  if ((await w.isFullscreen()) && !(await wantedFullscreen())) return restoreWindow();
  await w.toggleMaximize();
}
