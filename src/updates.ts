// Actualización automática (1.4): al arrancar se mira si hay una versión
// nueva en GitHub Releases (latest.json, firmado). Si la hay, se pregunta;
// al aceptar se descarga, se comprueba la firma y se instala (el instalador
// cierra y vuelve a abrir Drakode). En modo portable no se instala nada: se
// avisa y se abre la página de descargas.
import { check, Update } from "@tauri-apps/plugin-updater";
import { api } from "./api";
import { app } from "./app";
import { flushSettings, settings, update } from "./settings";
import { ask, toast } from "./ui";
import { errMsg, fmtSize } from "./util";

const RELEASES = "https://github.com/dvdrako-spec/Drakode/releases/latest";
let busy = false;

async function openReleases() {
  const { openUrl } = await import("@tauri-apps/plugin-opener");
  await openUrl(RELEASES).catch(() => toast(RELEASES));
}

/** `manual`: lo pidió el usuario (dice también cuando no hay nada nuevo). */
export async function checkForUpdates(manual = false) {
  if (busy) return;
  busy = true;
  try {
    let u: Update | null;
    try {
      u = await check({ timeout: 20000 });
    } catch (e) {
      if (manual) toast(`No se pudo comprobar si hay versión nueva: ${errMsg(e)}`, "error", 7000);
      else api.diagLog(`actualizaciones: ${errMsg(e)}`).catch(() => {});
      return;
    }
    if (!u) {
      if (manual) toast(`Tienes la última versión (${await api.version().catch(() => "?")}).`);
      return;
    }
    if (!manual && settings.skipVersion === u.version) return;
    const portable = await api.appPaths().then((p) => p.portable).catch(() => false);
    const notes = (u.body || "").trim().split("\n").slice(0, 14).join("\n");
    if (portable) {
      const r = await ask(`Drakode ${u.version} disponible`, `${notes ? notes + "\n\n" : ""}Estás usando la versión portable: descarga la nueva (Drakode_${u.version}_x64_portable.exe) y cámbiala por esta.`,
        [{ label: "Saltar esta versión", value: "skip" }, { label: "Más tarde", value: "later" }, { label: "Abrir descargas", value: "open", primary: true }], "later");
      if (r === "skip") update({ skipVersion: u.version });
      if (r === "open") await openReleases();
      return;
    }
    const r = await ask(`Drakode ${u.version} disponible`, `${notes ? notes + "\n\n" : ""}Se descarga, se comprueba la firma y se instala. Drakode se cierra y se vuelve a abrir solo.`,
      [{ label: "Saltar esta versión", value: "skip" }, { label: "Más tarde", value: "later" }, { label: "Instalar ahora", value: "install", primary: true }], "later");
    if (r === "skip") update({ skipVersion: u.version });
    if (r !== "install") return;
    // Lo mismo que al cerrar: cambios sin guardar y transferencias en curso.
    if (!(await app.remote.confirmQuit()) || !(await app.ws.confirmQuit())) return;
    app.ws.saveSession();
    // Al instalar, Drakode se cierra: los últimos cambios de Ajustes, antes.
    if (!(await flushSettings())) return;
    let total = 0;
    let got = 0;
    let shown = 0;
    toast(`Descargando Drakode ${u.version}…`, "info", 4000);
    await u.downloadAndInstall((ev) => {
      if (ev.event === "Started") total = ev.data.contentLength || 0;
      else if (ev.event === "Progress") {
        got += ev.data.chunkLength;
        const pct = total ? Math.floor((got / total) * 100) : 0;
        if (pct >= shown + 25) {
          shown = pct;
          toast(`Descargando Drakode ${u!.version}: ${pct} % de ${fmtSize(total)}`, "info", 2500);
        }
      } else if (ev.event === "Finished") toast("Instalando…", "info", 5000);
    });
  } catch (e) {
    toast(`No se pudo actualizar: ${errMsg(e)}`, "error", 8000);
  } finally {
    busy = false;
  }
}

/** 2.5: vuelve a la versión que había antes de actualizar, con la misma comprobación de firma. */
export async function goBackVersion() {
  if (busy) return;
  const p = await api.previousVersion().catch(() => ({ version: "", copy: "" }));
  if (!p.version) return toast("No hay una versión anterior a la que volver.");
  const now = await api.version().catch(() => "");
  const portable = await api.appPaths().then((x) => x.portable).catch(() => false);
  const r = await ask(`¿Volver a Drakode ${p.version}?`, portable
    ? `Estás usando la versión portable: descarga Drakode_${p.version}_x64_portable.exe y cámbiala por esta.`
    : `Se descarga de GitHub, se comprueba su firma y se instala. Drakode se cierra y se vuelve a abrir. Tus conexiones y ajustes se quedan, y no se te volverá a ofrecer la ${now}.${p.copy ? `\n\nHay una copia de cómo estaban antes de actualizar en:\n${p.copy}` : ""}`,
    [{ label: "Cancelar", value: "no" }, { label: portable ? "Abrir descargas" : `Volver a la ${p.version}`, value: "go", primary: true }], "no");
  if (r !== "go") return;
  if (portable) {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    return void openUrl(`https://github.com/dvdrako-spec/Drakode/releases/tag/v${p.version}`).catch(() => toast(RELEASES));
  }
  if (!(await app.remote.confirmQuit()) || !(await app.ws.confirmQuit())) return;
  busy = true;
  const id = "previous";
  const { listen } = await import("@tauri-apps/api/event");
  const { setTask, endTask } = await import("./tasks");
  const off = await listen<number>("previous-progress", (e) => setTask({ id, label: `Descargando Drakode ${p.version}`, detail: `${e.payload} %`, progress: e.payload / 100 }));
  try {
    app.ws.saveSession();
    const before = settings.skipVersion;
    update({ skipVersion: now });
    if (!(await flushSettings())) return;
    setTask({ id, label: `Descargando Drakode ${p.version}`, detail: "", progress: null });
    await api.installPrevious().catch((e) => {
      update({ skipVersion: before });
      throw e;
    });
  } catch (e) {
    toast(`No se pudo volver a la ${p.version}: ${errMsg(e)}`, "error", 9000);
  } finally {
    off();
    endTask(id);
    busy = false;
  }
}

/** Al arrancar, si está activado, se mira sin molestar (unos segundos después). */
export function scheduleUpdateCheck() {
  if (!settings.autoUpdate) return;
  setTimeout(() => checkForUpdates(false), 8000);
}

export { openReleases };
