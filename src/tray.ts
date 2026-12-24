// 2.1: icono en la bandeja de Windows. Le manda las 10 conexiones más recientes
// y el estado de Bitwarden; recibe lo que se pulsa en su menú.
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { api } from "./api";
import { app } from "./app";
import { initNotify } from "./notify";
import { settings } from "./settings";
import { errMsg } from "./util";
import { lastUsed, onConnState } from "./connstate";

/** Trae Drakode desde cualquier programa y abre el buscador. */
export const DEFAULT_KEY = "Ctrl+Alt+K";
export const setGlobalKey = (k: string) => api.globalKeySet(k);

let timer = 0;

async function push() {
  const bw = await import("./bwkey");
  const recent = app.remote.conns
    .filter((c) => !c.temporary && lastUsed(c.id))
    .sort((a, b) => lastUsed(b.id) - lastUsed(a.id))
    .slice(0, 10)
    .map((c) => [c.id, c.group ? `${c.name}  ·  ${c.group.split("/")[0]}` : c.name] as [string, string]);
  await invoke("tray_set", { recent, bwLocked: !bw.bwState().unlocked && !bw.bwState(true).unlocked }).catch(() => {});
}

function schedule() {
  clearTimeout(timer);
  timer = window.setTimeout(push, 800);
}

export function initTray() {
  initNotify();
  setGlobalKey(settings.globalKey ?? DEFAULT_KEY).catch((e) => api.diagLog(`atajo global: ${errMsg(e)}`));
  listen<string>("tray", async (e) => {
    const id = e.payload;
    if (id.startsWith("open:")) {
      const c = app.remote.conns.find((x) => x.id === id.slice(5));
      if (c) (await import("./connections")).openConn(c);
    } else if (id === "palette") (await import("./palette")).openPalette();
    else if (id === "bw-unlock") (await import("./bwkey")).unlockUsual();
    else if (id === "bw-lock") (await import("./bwkey")).lockNow();
    schedule();
  }).catch(() => {});
  onConnState(schedule);
  import("./bwkey").then((m) => m.onBwChange(schedule)).catch(() => {});
  schedule();
}

/** Llamar cuando cambie la lista de conexiones. */
export const trayConnsChanged = schedule;
