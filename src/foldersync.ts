// 1.7: «Sincronizar con carpeta» entre el PC y la máquina virtual.
// Los dos Drakode apuntan a la misma carpeta compartida (Ajustes › General).
// - Al cambiar algo aquí (ajustes, conexiones, perfiles, fragmentos), se
//   guarda la configuración en la carpeta (sin contraseñas, como «Exportar»).
// - Al arrancar y al volver a la ventana, si en la carpeta hay una más nueva
//   del otro equipo, se carga.
// - Si cambiaron los dos desde la última vez, se avisa en vez de pisar nada.
import { api } from "./api";
import { app } from "./app";
import type { ConfigFile } from "./configio";
import { onSettingsChange, settings } from "./settings";
import { ask, toast } from "./ui";
import { debounce, errMsg, joinLocal } from "./util";

const FILE = "drakode-sincronizar.json";

interface SyncFile extends ConfigFile {
  origen: string;
  equipo: string;
  huella: string;
}

interface State {
  device: string;
  /** Huella de la configuración la última vez que se sincronizó (escrita o cargada). */
  hash: string;
  /** Marca «exportado» del archivo de la carpeta que ya conocemos. */
  seen: string;
}

let state: State = { device: "", hash: "", seen: "" };
let busy = false;
/** Cargando lo de la carpeta: esos cambios no son del usuario. */
let loading = false;
/** Hubo cambios mientras se comprobaba: mirar otra vez al acabar. */
let again = false;
let started = false;
let lastError = "";

function path(): string {
  return joinLocal(settings.syncDir.trim(), FILE);
}

/** Huella corta de la configuración (sin la fecha ni lo que es de cada equipo). */
function hashOf(cfg: ConfigFile): string {
  const text = JSON.stringify({ a: Object.entries(cfg.ajustes).sort(([a], [b]) => (a < b ? -1 : 1)), c: [...cfg.conexiones].sort((a, b) => (a.id < b.id ? -1 : 1)), p: cfg.perfiles, f: cfg.filtros, s: cfg.fragmentos });
  let h1 = 0x811c9dc5;
  let h2 = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = (h2 * 31 + c) | 0;
  }
  return `${(h1 >>> 0).toString(16)}${(h2 >>> 0).toString(16)}:${text.length}`;
}

async function current(): Promise<ConfigFile> {
  const io = await import("./configio");
  const cfg = await io.collectConfig();
  for (const k of io.SYNC_LOCAL) delete (cfg.ajustes as Record<string, unknown>)[k];
  return cfg;
}

async function saveState() {
  await api.saveStore("sincronizar", state).catch(() => {});
}

async function readFolder(): Promise<SyncFile | null> {
  const st = await api.stat(path()).catch(() => null);
  if (!st?.exists) return null;
  const doc = await api.readText(path());
  const io = await import("./configio");
  const cfg = io.parseConfig(doc.text) as SyncFile;
  return cfg;
}

async function writeFolder(cfg: ConfigFile, hash: string) {
  const out: SyncFile = { ...cfg, origen: state.device, equipo: await machineName(), huella: hash };
  await api.writeText(path(), JSON.stringify(out, null, 2) + "\n", "utf-8", "LF");
  state.hash = hash;
  state.seen = out.exportado;
  await saveState();
}

async function machineName(): Promise<string> {
  return api.machineName().catch(() => "otro equipo");
}

/** Mira la carpeta: carga lo nuevo del otro equipo o sube lo nuestro. */
export async function check(reason: "start" | "focus" | "change" | "manual" = "manual") {
  // En modo demo los datos que se ven son ficticios: no se sincroniza nada.
  if (!settings.syncDir.trim() || settings.demoMode) return;
  if (busy) {
    if (reason === "change") again = true;
    return;
  }
  busy = true;
  try {
    const mine = await current();
    const myHash = hashOf(mine);
    const theirs = await readFolder().catch((e) => {
      throw new Error(`No se puede leer la carpeta compartida: ${errMsg(e)}`);
    });
    const localChanged = myHash !== state.hash;
    const folderNew = !!theirs && theirs.exportado !== state.seen && theirs.origen !== state.device && theirs.huella !== myHash;
    if (!theirs) {
      await writeFolder(mine, myHash);
    } else if (folderNew && !localChanged) {
      await load(theirs);
    } else if (folderNew && localChanged) {
      const r = await ask("La configuración cambió en los dos equipos",
        `En la carpeta compartida hay cambios de otro equipo (${theirs.equipo || "el otro Drakode"}, ${theirs.exportado.slice(0, 16).replace("T", " ")}) y aquí también has cambiado cosas desde la última vez.\n\nNo se pisa nada sin preguntar. ¿Qué hago?`, [
        { label: "Decidir luego", value: "" },
        { label: "Usar la de la carpeta", value: "theirs" },
        { label: "Mantener la mía y subirla", value: "mine", primary: true },
      ], "");
      if (r === "theirs") await load(theirs);
      else if (r === "mine") await writeFolder(mine, myHash);
    } else if (localChanged) {
      await writeFolder(mine, myHash);
    } else if (theirs.exportado !== state.seen) {
      state.seen = theirs.exportado;
      await saveState();
    }
    lastError = "";
    if (reason === "manual") toast("Configuración sincronizada con la carpeta compartida");
  } catch (e) {
    const m = errMsg(e);
    // Un error repetido (carpeta desconectada) no se enseña cada vez.
    if (m !== lastError || reason === "manual") toast(m, "error");
    lastError = m;
  } finally {
    busy = false;
    if (again) {
      again = false;
      onChange();
    }
  }
}

async function load(theirs: SyncFile) {
  const io = await import("./configio");
  loading = true;
  try {
    const r = await io.applyConfig(theirs, "replace", io.SYNC_LOCAL);
    if (r.failed) toast(`${r.failed} conexiones de la carpeta compartida no se han podido guardar; las tuyas no se han borrado.`, "error", 9000);
  } finally {
    loading = false;
  }
  // Lo que queda aquí tras cargar es la nueva referencia.
  state.hash = hashOf(await current());
  state.seen = theirs.exportado;
  await saveState();
  toast(`Configuración actualizada desde la carpeta compartida (${theirs.equipo || "otro equipo"}). Copia de la anterior en Documentos\\Drakode\\copias-config.`, "info", 7000);
}

const onChange = debounce(() => check("change"), 4000);

/** Al arrancar Drakode (ventana principal). */
export async function startFolderSync() {
  const s = await api.loadStore<State>("sincronizar").catch(() => null);
  if (s && typeof s === "object") state = { ...state, ...s };
  if (!state.device) {
    state.device = crypto.randomUUID();
    await saveState();
  }
  if (started) return;
  started = true;
  onSettingsChange(() => {
    if (!loading && settings.syncDir.trim()) onChange();
  });
  const prev = app.remote.onConnChange;
  app.remote.onConnChange = () => {
    prev();
    if (!loading && settings.syncDir.trim()) onChange();
  };
  window.addEventListener("focus", () => check("focus"));
  if (settings.syncDir.trim()) await check("start");
}
