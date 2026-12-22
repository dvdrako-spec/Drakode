// Ajustes del usuario y archivos/carpetas recientes.
import { api } from "./api";
import { debounce } from "./util";
import { P } from "./presentstate";

export interface Settings {
  theme: "light" | "dark" | "system";
  mica: boolean;
  fontSize: number;
  /** 2.3: letra de la terminal en px (Ctrl + / Ctrl − dentro de ella). */
  termFontSize: number;
  /** 2.3: líneas entre comandos y clic en un comando para destacarlo. */
  termBlocks: boolean;
  /** 2.3: qué hace el modo Presentar (F9). */
  present: PresentCfg;
  /** 2.3: letra del editor ya subida al tamaño nuevo (una sola vez). */
  bigFont: boolean;
  wrap: boolean;
  /** 2.3: Markdown, parte del ancho para el código (el resto, la vista previa). */
  mdSplit: number;
  tabSize: number;
  insertSpaces: boolean;
  sidebar: boolean;
  showHidden: boolean;
  logFollowSeconds: number;
  defaultEol: "auto" | "CRLF" | "LF";
  /** Carpeta portátil de fragmentos; vacío = Documentos\drakode-fragmentos */
  snippetsDir: string;
  /** Nombre para {{nombre}} en las plantillas; vacío = usuario de Windows */
  userName: string;
  /** Keepalive SSH en segundos */
  keepAlive: number;
  /** Registro automático de las sesiones de terminal */
  sessionLog: boolean;
  /** Carpeta de los registros; vacío = Documentos\Drakode\registros */
  sessionLogDir: string;
  /** Terminal: seleccionar copia y clic derecho pega (como PuTTY) */
  puttyMouse: boolean;
  /** Preguntar antes de pegar varias líneas en la terminal */
  confirmPaste: boolean;
  /** Usuario por defecto según el tipo de equipo */
  userByKind: Record<string, string>;
  /** Carpetas plegadas del árbol de conexiones */
  connFolded: string[];
  /** Sincronizar carpetas: patrones que se dejan fuera (separados por comas) */
  syncExclude: string;
  /** Equipos en producción: comandos que piden confirmación (expresiones regulares, una por línea) */
  dangerousCommands: string;
  /** Copia de configuración: carpeta base (vacío = Documentos\Drakode\copias) */
  backupDir: string;
  /** Copia de configuración por tipo de equipo: rutas y comandos */
  backupByKind: Record<string, { paths: string[]; commands: string[] }>;
  /** Buscar versiones nuevas al arrancar */
  autoUpdate: boolean;
  /** Versión nueva que se decidió saltar */
  skipVersion: string;
  /** Webs abiertas por el túnel de cada conexión (id → dirección) */
  webVia: Record<string, string>;
  /** Webs: en una pestaña de Drakode o en el navegador de Windows. */
  webMode: "tab" | "browser";
  /** Carpeta base de descargas y capturas web (vacía: Descargas\\Drakode). Dentro, una por cliente. */
  webDownloads: string;
  /** 1.5: resaltado de la salida del terminal (títulos, IPs, errores…). */
  termHighlight: boolean;
  /** 1.5.3: mostrar espacios y tabulaciones en el editor. */
  showWhitespace: boolean;
  /** 2.1: ver el fin de línea (CR LF / LF) al final de cada línea. */
  showEol?: boolean;
  /** 1.5: pasar solo las páginas «--More--». */
  autoMore: "mxone" | "all" | "off";
  /** 1.5: formatear JSON/YAML/XML/scripts al guardar. */
  formatOnSave: boolean;
  /** 1.5: revisar scripts de shell con ShellCheck. */
  shellcheck: boolean;
  /** 1.5: servidores de lenguaje (errores en vivo y autocompletado). */
  lsp: boolean;
  /** 1.5: reconectar sola la terminal si se corta. */
  autoReconnect: boolean;
  /** Escritorio remoto: en una pestaña de Drakode o con mstsc. */
  rdpMode: "tab" | "mstsc";
  /** mstsc (1.8): a pantalla completa o maximizado, en el monitor de Drakode. */
  rdpExternal?: "full" | "max";
  /** Ctrl+Tab solo entre pestañas del mismo cliente (1.8). */
  tabCycleClient?: boolean;
  /** Si falla el escritorio remoto integrado, abrir mstsc solo (1.8). */
  rdpFallback?: boolean;
  /** 2.0: escritorio remoto con poco ancho de banda (sin fondo, temas ni animaciones). */
  rdpLowBandwidth?: boolean;
  /** 2.0: minutos sin tocar Drakode tras los que se bloquea Bitwarden y se cierran las sesiones (0 = nunca). */
  idleMinutes?: number;
  /** 2.1: modo demo: clientes, IP, equipos y usuarios ficticios (para vídeos). */
  demoMode?: boolean;
  /** 2.0: terminal acelerado por la tarjeta gráfica: «auto» (si la hay), siempre o nunca. */
  termGpu?: "auto" | "on" | "off";
  /** Escritorio remoto a la resolución real de la pantalla (HiDPI). */
  rdpHiDpi: boolean;
  /** 1.5.2: equipos de la prueba de conexión (IP, puerto y usuario; nunca la contraseña). */
  testEnv: TestEnv;
  /** 1.5.4: Bitwarden (preparación): servidor y ruta de la CLI `bw` (vacía = buscarla). */
  bitwarden: { server: string; cli: string; email?: string };
  /** 1.6: funciones avanzadas escondidas por defecto (Ajustes › Avanzado). */
  extras: Record<ExtraKey, boolean>;
  /** 1.6: último panel lateral (conexiones, archivos…); se recuerda al reiniciar. */
  sideView: "files" | "search" | "snippets" | "conns";
  /** 1.6: archivo del árbol común del equipo (solo lectura); vacío = sin árbol común. */
  teamFile: string;
  /** 1.6: comandos guardados propios para equipos del árbol común (id → comandos). */
  sharedCmds: Record<string, string[]>;
  /** 1.6: «Abrir varias»: lo que se marcó la última vez en cada carpeta (ruta → ids). */
  openSets: Record<string, string[]>;
  /** 1.7: sincronizar Bitwarden cada 10 min mientras esté desbloqueado (si no, solo a mano). */
  bwAutoSync: boolean;
  /** 1.7: colores por cliente (primera carpeta del árbol → color) para la raya de las pestañas. */
  clientColors: Record<string, string>;
  /** 1.7: al abrir Drakode, volver a abrir las sesiones de la última vez: preguntar, siempre o nunca. */
  restoreTabs: "ask" | "always" | "never";
  /** 2.3: página del cliente en tarjetas o en lista (para revisar y corregir). */
  clientView: "cards" | "list";
  /** 1.7: carpeta compartida entre el PC y la máquina virtual para sincronizar la configuración (vacía = no). */
  syncDir: string;
  /** 1.7: última versión que se abrió (para enseñar las novedades tras actualizar). */
  lastVersion: string;
  /** 1.7: asistente de primera ejecución ya visto. */
  welcomeDone: boolean;
  /** 1.9: nombres del árbol y las pestañas en formato título («Aguinaga Mercedes»). */
  titleCase: boolean;
  /** 1.9: siglas propias que no se cambian con el formato título (separadas por comas). */
  titleCaseKeep: string;
  /** 1.9: última vez que se abrió cada conexión (id → milisegundos). */
  connLastUsed: Record<string, number>;
  /** 1.9: archivos (SFTP): orden de las columnas, vista previa y seguir a la terminal. */
  sftpSort: { key: "name" | "size" | "modified" | "type"; desc: boolean };
  sftpPreview: boolean;
  /** 2.1: archivos en lista o en cuadrícula con miniaturas. */
  sftpGrid: boolean;
  sftpFollow: boolean;
  /** 1.9: actualizar sola la carpeta del servidor que se ve (segundos; 0 = no). */
  sftpAutoRefresh: number;
}

/** 1.6: funciones que no se ven salvo que se activen en Ajustes. */
export type ExtraKey = "hex" | "f12" | "lsp" | "dirCompare" | "thumbs" | "capture";
export const EXTRAS: [ExtraKey, string, string][] = [
  ["hex", "Visor hexadecimal", "Abrir archivos binarios en vista hexadecimal (menú del explorador)."],
  ["f12", "Herramientas de desarrollador (F12) en las webs", "Botón F12 y tecla F12 en las pestañas web."],
  ["lsp", "Servidores de lenguaje (Rust, Python…)", "Errores en vivo y autocompletado con rust-analyzer, pyright… (consume memoria)."],
  ["dirCompare", "Comparar carpetas", "Comparar dos carpetas (locales o del servidor) desde el menú del explorador."],
  ["thumbs", "Miniaturas de las sesiones de escritorio remoto", "Vista con miniaturas de todos los escritorios remotos abiertos."],
];

/** 1.6: ¿está activada esta función avanzada? */
export function extra(k: ExtraKey): boolean {
  return !!settings.extras?.[k];
}

/** 2.3: modo Presentar. */
export interface PresentCfg {
  /** Clientes, IP y usuarios ficticios. */
  demo: boolean;
  /** Los avisos se guardan y se enseñan al terminar. */
  quiet: boolean;
  hideTree: boolean;
  /** Teclas en pantalla (nunca contraseñas). */
  keys: boolean;
  /** Tema claro para proyector. */
  light: boolean;
  /** Cuánto crece la letra. */
  zoom: number;
  /** Minutos del telón. */
  breakMin: number;
}

export interface TestHost {
  host: string;
  port: number;
  user: string;
}

export interface TestEnv {
  linux: TestHost;
  rdp: TestHost;
  web: TestHost;
}

export const defaults: Settings = {
  // 2.0: por defecto sigue el tema de Windows (en vivo).
  theme: "system",
  mica: true,
  fontSize: 14,
  termFontSize: 15,
  termBlocks: true,
  present: { demo: true, quiet: true, hideTree: true, keys: false, light: false, zoom: 1.45, breakMin: 5 },
  bigFont: false,
  wrap: false,
  mdSplit: 0.5,
  tabSize: 4,
  insertSpaces: true,
  sidebar: true,
  showHidden: false,
  logFollowSeconds: 2,
  defaultEol: "auto",
  snippetsDir: "",
  userName: "",
  keepAlive: 30,
  sessionLog: false,
  sessionLogDir: "",
  puttyMouse: true,
  confirmPaste: true,
  userByKind: {},
  connFolded: [],
  syncExclude: "",
  dangerousCommands: "",
  backupDir: "",
  backupByKind: {},
  autoUpdate: true,
  skipVersion: "",
  webVia: {},
  webMode: "tab",
  webDownloads: "",
  termHighlight: true,
  showWhitespace: false,
  autoMore: "mxone",
  formatOnSave: false,
  shellcheck: true,
  lsp: true,
  autoReconnect: true,
  rdpMode: "tab",
  rdpHiDpi: true,
  testEnv: { linux: { host: "", port: 22, user: "" }, rdp: { host: "", port: 3389, user: "" }, web: { host: "", port: 443, user: "" } },
  bitwarden: { server: "https://vault.bitwarden.com", cli: "" },
  extras: { hex: false, f12: false, lsp: false, dirCompare: false, thumbs: false, capture: false },
  sideView: "conns",
  teamFile: "",
  sharedCmds: {},
  openSets: {},
  bwAutoSync: true,
  clientColors: {},
  restoreTabs: "ask",
  clientView: "cards",
  syncDir: "",
  lastVersion: "",
  welcomeDone: false,
  titleCase: true,
  titleCaseKeep: "",
  connLastUsed: {},
  sftpSort: { key: "name", desc: false },
  sftpPreview: true,
  sftpGrid: false,
  sftpFollow: true,
  sftpAutoRefresh: 10,
};

export interface Recent {
  path: string;
  /** "folder" | "file" | "remote" */
  kind: string;
  connId?: string;
  connName?: string;
  at: number;
}

export const settings: Settings = { ...defaults };
export let recents: Recent[] = [];

const listeners: (() => void)[] = [];
/** Avisa de cada cambio. Devuelve la función para dejar de avisar. */
export function onSettingsChange(fn: () => void): () => void {
  listeners.push(fn);
  return () => {
    const i = listeners.indexOf(fn);
    if (i >= 0) listeners.splice(i, 1);
  };
}
const notify = () => [...listeners].forEach((f) => f());

// Se escribe solo lo que ha cambiado, encima de lo que haya en el disco: con
// una pestaña sacada a otra ventana, cada una pisaba los ajustes de la otra.
let pending: Partial<Settings> = {};
let writing: Promise<void> = Promise.resolve();
let recentsDirty = false;

async function writePending() {
  if (Object.keys(pending).length) {
    const patch = pending;
    pending = {};
    try {
      const disk = await api.loadStore<Partial<Settings>>("settings");
      await api.saveStore("settings", { ...(disk && typeof disk === "object" ? disk : realSettings()), ...patch });
    } catch {
      // No se ha podido escribir: queda para la próxima vez.
      pending = { ...patch, ...pending };
    }
  }
  if (recentsDirty) {
    recentsDirty = false;
    await api.saveStore("recents", recents).catch(() => {});
  }
}

/**
 * 2.3: lo que Presentar cambia mientras dura (tema, datos ficticios) no se
 * guarda: en el disco sigue lo que había, aunque Drakode se cierre a medias.
 */
let kept: Partial<Settings> = {};
export function setTemporary(patch: Partial<Settings>, restore: Partial<Settings>) {
  kept = { ...restore, ...kept };
  apply(patch, false);
}
/** Los ajustes de verdad, sin lo temporal de Presentar (para exportar y sincronizar). */
export const realSettings = (): Settings => ({ ...settings, ...kept });
export function endTemporary() {
  const back = kept;
  kept = {};
  apply(back, false);
}

/** Escribe ya lo que esté pendiente (al salir). */
export function flushSettings(): Promise<void> {
  writing = writing.then(writePending);
  return writing;
}

const persist = debounce(() => flushSettings(), 300);
const persistRecents = () => {
  recentsDirty = true;
  persist();
};

/** Los ajustes que son un objeto se completan con los valores por defecto que falten. */
function withDefaults(s: Partial<Settings>): Partial<Settings> {
  const out = { ...s } as Record<string, unknown>;
  const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  for (const [k, d] of Object.entries(defaults)) {
    if (out[k] === null) delete out[k];
    else if (plain(d) && k in out) out[k] = plain(out[k]) ? { ...d, ...(out[k] as object) } : { ...d };
    else if (Array.isArray(d) && k in out && !Array.isArray(out[k])) out[k] = [...d];
  }
  return out as Partial<Settings>;
}

export async function loadSettings() {
  try {
    const s = await api.loadStore<Partial<Settings>>("settings");
    if (s && typeof s === "object") Object.assign(settings, withDefaults(s));
    // 2.3: letra más legible: quien seguía con la de fábrica (13) pasa a la nueva.
    if (!settings.bigFont) {
      settings.bigFont = pending.bigFont = true;
      if (settings.fontSize === 13) settings.fontSize = pending.fontSize = defaults.fontSize;
      persist();
    }
  } catch {}
  try {
    const r = await api.loadStore<Recent[]>("recents");
    if (Array.isArray(r)) recents = r;
  } catch {}
  document.body.classList.toggle("demo", !!settings.demoMode);
  applyTheme();
}

export function update(patch: Partial<Settings>) {
  // Si se cambia a mano mientras se presenta, eso es lo que se guarda.
  for (const k of Object.keys(patch) as (keyof Settings)[]) delete kept[k];
  apply(patch);
}

/** `save` a false: solo en memoria (lo temporal de Presentar no va al disco). */
function apply(patch: Partial<Settings>, save = true) {
  Object.assign(settings, patch);
  if (save) {
    Object.assign(pending, patch);
    persist();
  }
  if ("theme" in patch || "mica" in patch || "fontSize" in patch) applyTheme();
  notify();
}

const media = window.matchMedia("(prefers-color-scheme: dark)");
media.addEventListener("change", () => {
  if (settings.theme === "system") {
    applyTheme();
    notify();
  }
});

export function isDark() {
  return settings.theme === "dark" || (settings.theme === "system" && media.matches);
}

let micaActive = false;
export async function applyTheme() {
  const root = document.documentElement;
  root.classList.toggle("dark", isDark());
  root.style.setProperty("--editor-size", `${Math.round(settings.fontSize * (P.zoom > 1 ? 1 + (P.zoom - 1) * 0.8 : 1))}px`);
  try {
    micaActive = await api.setMica(settings.mica, isDark());
  } catch {
    micaActive = false;
  }
  root.classList.toggle("mica", micaActive);
}

export function addRecent(r: Omit<Recent, "at">) {
  recents = recents.filter((x) => !(x.path === r.path && x.kind === r.kind && (x.connId || "") === (r.connId || "")));
  recents.unshift({ ...r, at: Date.now() });
  recents = recents.slice(0, 40);
  persistRecents();
}

export function removeRecent(r: Recent) {
  recents = recents.filter((x) => x !== r);
  persistRecents();
}
