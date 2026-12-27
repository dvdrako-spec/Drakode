// 2.0: cierre por inactividad (Ajustes › Conexiones). Si no se toca Drakode en
// el tiempo elegido: se bloquea Bitwarden y se cierran las sesiones SSH y de
// escritorio remoto. Las pestañas se quedan para reconectar con un clic.
import { api } from "./api";
import { app } from "./app";
import { settings } from "./settings";
import { allTasks } from "./tasks";
import { toast } from "./ui";

let last = Date.now();
let timer = 0;
let installed = false;

const touch = () => (last = Date.now());

export function startIdle() {
  if (!installed) {
    installed = true;
    for (const ev of ["mousemove", "mousedown", "keydown", "wheel"]) window.addEventListener(ev, touch, { capture: true, passive: true });
  }
  clearInterval(timer);
  touch();
  const min = settings.idleMinutes || 0;
  if (!min) return;
  timer = window.setInterval(() => {
    // Una copia en marcha cuenta como actividad: cerrar la sesión la cortaría.
    if (allTasks().some((t) => t.id === "transfers" || t.id.startsWith("pcregen-"))) touch();
    if (Date.now() - last >= min * 60_000) {
      touch();
      closeForIdle(min);
    }
  }, 30_000);
}

async function closeForIdle(min: number) {
  let n = 0;
  for (const t of app.ws.allTabs()) {
    const rdp = t as unknown as { type?: string; idleClose?: () => void; phase?: string };
    if (rdp.type === "rdp" && rdp.phase === "open") {
      rdp.idleClose?.();
      n++;
    }
  }
  const { inUse } = await import("./tunnelspanel");
  const { hopOf } = await import("./route");
  // 2.4: si un programa está usando un túnel, su equipo (y aquellos por los que pasa) siguen abiertos.
  const keep = new Set<string>();
  for (const id of app.remote.connected) {
    if (!(await inUse(id))) continue;
    for (let x: string = id; x && !keep.has(x);) {
      keep.add(x);
      const c = app.remote.conns.find((y) => y.id === x);
      x = c ? hopOf(c) : "";
    }
  }
  for (const id of [...app.remote.connected]) {
    if (keep.has(id)) continue;
    await app.remote.disconnect(id).catch(() => {});
    n++;
  }
  await api.bwLock().catch(() => {});
  import("./bwkey").then((m) => m.refresh()).catch(() => {});
  if (n) toast(`Sin actividad ${min} min: se han cerrado ${n} sesiones y se ha bloqueado Bitwarden.`, "info", 60_000);
}
