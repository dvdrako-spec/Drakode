// 1.7: recordar tamaño, posición y monitor de la ventana principal.
// Si el monitor de la última vez ya no está (portátil sin la pantalla de la
// oficina), se abre centrada como siempre.
import { availableMonitors, currentMonitor, getCurrentWindow, PhysicalPosition, PhysicalSize } from "@tauri-apps/api/window";
import { api } from "./api";
import { debounce } from "./util";

interface Bounds {
  x: number;
  y: number;
  w: number;
  h: number;
  max: boolean;
  monitor?: string;
}

/** Antes de enseñar la ventana: la pone donde estaba. */
export async function restoreBounds() {
  const b = await api.loadStore<Bounds>("ventana").catch(() => null);
  if (!b || !(b.w > 300) || !(b.h > 200)) return;
  const win = getCurrentWindow();
  const mons = await availableMonitors().catch(() => []);
  // Tiene que verse al menos la esquina de arriba (la barra de título) en algún monitor.
  const visible = mons.some((m) => {
    const p = m.position;
    const s = m.size;
    return b.x + 80 >= p.x && b.x + 80 < p.x + s.width && b.y + 10 >= p.y && b.y + 10 < p.y + s.height;
  });
  if (!visible) return;
  await win.setPosition(new PhysicalPosition(b.x, b.y)).catch(() => {});
  // Sin meterse debajo de la barra de tareas (p. ej. guardada con otra resolución).
  const area = mons.find((m) => {
    const p = m.position;
    return b.x + 80 >= p.x && b.x + 80 < p.x + m.size.width && b.y + 10 >= p.y && b.y + 10 < p.y + m.size.height;
  })?.workArea;
  const h = area ? Math.max(200, Math.min(b.h, area.position.y + area.size.height - b.y)) : b.h;
  await win.setSize(new PhysicalSize(b.w, h)).catch(() => {});
  if (b.max) await win.maximize().catch(() => {});
}

/** Apunta los cambios (al mover o cambiar de tamaño). */
export async function trackWindow() {
  const win = getCurrentWindow();
  let last: Bounds | null = await api.loadStore<Bounds>("ventana").catch(() => null);
  const save = debounce(async () => {
    try {
      if (await win.isMinimized()) return;
      if (await win.isFullscreen()) return;
      const max = await win.isMaximized();
      let b: Bounds;
      const m = await currentMonitor().catch(() => null);
      if (max && last && (!m?.name || m.name === last.monitor)) b = { ...last, max: true };
      else if (max && m) {
        // Maximizada en otro monitor (o sin tamaño anterior): al abrir va a ESE
        // monitor y, si se restaura, no ocupa toda la pantalla.
        const w = last?.w ?? Math.round(m.size.width * 0.75);
        const h = last?.h ?? Math.round(m.size.height * 0.75);
        b = { x: m.position.x + 60, y: m.position.y + 60, w, h, max, monitor: m.name || undefined };
      } else {
        const p = await win.outerPosition();
        // El de dentro: es el que pone setSize al volver a abrir. Con el de fuera la
        // ventana crecía un poco en cada arranque.
        const s = await win.innerSize();
        // Windows «aparca» en -32000 las ventanas que se están minimizando.
        if (p.x <= -30000 || p.y <= -30000 || s.width < 300) return;
        b = { x: p.x, y: p.y, w: s.width, h: s.height, max, monitor: m?.name || undefined };
      }
      last = b;
      await api.saveStore("ventana", b);
    } catch {}
  }, 800);
  win.onMoved(() => save()).catch(() => {});
  win.onResized(() => save()).catch(() => {});
}
