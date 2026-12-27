// 1.6: exportar e importar TODA la configuración en un solo archivo .json:
// ajustes, conexiones personales, comandos guardados, perfiles de logs,
// filtros y fragmentos. Nunca lleva contraseñas: se quitan las claves que
// puedan tenerlas antes de escribir (ver `sanitize`).
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api, Conn, normConn, Profile } from "./api";
import { app } from "./app";
import { refreshChrome } from "./chrome";
import { addConns, replaceConns } from "./connstore";
import { defaults, flushSettings, realSettings, settings, settingsError, update } from "./settings";
import type { Settings } from "./settings";
import { ask, toast } from "./ui";
import { basename, errMsg, joinLocal } from "./util";

interface Snippet { group: string; name: string; text: string }
export interface ConfigFile {
  app: "Drakode";
  tipo: "configuracion";
  version: 1;
  exportado: string;
  drakode: string;
  ajustes: Partial<Settings>;
  conexiones: Conn[];
  perfiles: Profile[] | null;
  filtros: unknown;
  fragmentos: Snippet[];
}

/** Claves que nunca salen de este PC (contraseñas, sesiones, tokens). */
const SECRET_KEY = /pass(word)?|contrase|secret(?!Source|Ref)|token|session|apikey|api_key|otp|clave/i;
/** Se parecen por el nombre, pero no llevan secretos. */
const NOT_SECRET = new Set<string>(["sessionLog"]);
/** Ajustes que son de este PC y no se llevan a otro. */
const LOCAL_ONLY: (keyof Settings)[] = ["skipVersion", "snippetsDir", "sessionLogDir", "backupDir", "webDownloads"];

/** Quita, en cualquier nivel, las claves que podrían llevar secretos. */
export function sanitize<T>(v: T): T {
  if (Array.isArray(v)) return v.map((x) => sanitize(x)) as unknown as T;
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (SECRET_KEY.test(k) && !NOT_SECRET.has(k)) continue;
      out[k] = sanitize(x);
    }
    return out as T;
  }
  return v;
}

function today() {
  const d = new Date();
  const p = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

async function snippetsDir() {
  return (await import("./snippets")).snippetsDir();
}

async function readSnippets(): Promise<Snippet[]> {
  const out: Snippet[] = [];
  let total = 0;
  try {
    const dir = await snippetsDir();
    const read = async (path: string, group: string) => {
      for (const e of await api.listDir(path)) {
        if (e.dir) {
          if (!group) await read(e.path, e.name);
          continue;
        }
        if (e.size > 256 * 1024 || total > 4 * 1024 * 1024) continue;
        const doc = await api.readText(e.path).catch(() => null);
        if (!doc || doc.binary) continue;
        total += doc.text.length;
        out.push({ group, name: e.name, text: doc.text });
      }
    };
    await read(dir, "");
  } catch {}
  return out;
}

/** Lo que se exportaría ahora mismo. */
export async function collectConfig(): Promise<ConfigFile> {
  const ajustes: Partial<Settings> = realSettings();
  for (const k of LOCAL_ONLY) delete ajustes[k];
  // La ruta de la CLI de Bitwarden es de este PC (y un programa que se ejecuta): no viaja.
  if (ajustes.bitwarden) ajustes.bitwarden = { ...ajustes.bitwarden, cli: "" };
  // Las guardadas de verdad, no las que se ven: en modo demo son ficticias.
  const conexiones = (await api.connList()).filter((c) => !c.temporary && !c.shared);
  return sanitize({
    app: "Drakode",
    tipo: "configuracion",
    version: 1,
    exportado: new Date().toISOString(),
    drakode: await api.version().catch(() => ""),
    ajustes,
    conexiones,
    perfiles: await api.profilesLoad().catch(() => null),
    filtros: await api.loadStore("filters").catch(() => null),
    fragmentos: await readSnippets(),
  } as ConfigFile);
}

async function writeConfig(path: string, cfg: ConfigFile) {
  await api.writeText(path, JSON.stringify(cfg, null, 2) + "\n", "utf-8", "LF");
}

export async function exportConfig() {
  const dir = joinLocal(await api.documentsDir(), "Drakode");
  await api.createDir(dir).catch(() => {});
  const path = await saveDialog({ title: "Exportar toda la configuración", defaultPath: joinLocal(dir, `drakode-configuracion-${today()}.json`), filters: [{ name: "Configuración de Drakode", extensions: ["json"] }] });
  if (!path) return;
  try {
    const cfg = await collectConfig();
    await writeConfig(path, cfg);
    toast(`Configuración guardada en ${basename(path)}: ${cfg.conexiones.length} conexiones, ${cfg.fragmentos.length} fragmentos, sin contraseñas`, "info", 6000);
  } catch (e) {
    toast(errMsg(e), "error");
  }
}

/** Comprueba que el archivo es una configuración de Drakode. */
export function parseConfig(text: string): ConfigFile {
  const j = JSON.parse(text.replace(/^﻿/, ""));
  if (!j || j.app !== "Drakode" || j.tipo !== "configuracion") throw new Error("No es un archivo de configuración de Drakode (Exportar toda la configuración)");
  return {
    ...j,
    ajustes: j.ajustes && typeof j.ajustes === "object" ? j.ajustes : {},
    conexiones: Array.isArray(j.conexiones) ? j.conexiones : [],
    fragmentos: Array.isArray(j.fragmentos) ? j.fragmentos : [],
    perfiles: Array.isArray(j.perfiles) ? j.perfiles : null,
  };
}

export async function importConfig() {
  const path = await openDialog({ title: "Importar configuración", filters: [{ name: "Configuración de Drakode", extensions: ["json"] }] });
  if (typeof path !== "string") return;
  let cfg: ConfigFile;
  try {
    cfg = parseConfig((await api.readText(path)).text);
  } catch (e) {
    toast(errMsg(e), "error", 7000);
    return;
  }
  const mode = await ask("Importar configuración",
    `${basename(path)} (Drakode ${cfg.drakode || "?"}, ${cfg.exportado?.slice(0, 10) || ""})\n\n` +
    `· Ajustes\n· ${cfg.conexiones.length} conexiones\n· ${cfg.perfiles?.length ?? 0} perfiles de logs\n· ${cfg.fragmentos.length} fragmentos\n\n` +
    "Antes se guarda una copia de tu configuración actual en Documentos\\Drakode\\copias-config. Las contraseñas no viajan: se piden al conectar o las da Bitwarden.",
    [{ label: "Cancelar", value: "" }, { label: "Añadir a lo mío", value: "add" }, { label: "Sustituir lo mío", value: "replace", primary: true }], "");
  if (!mode) return;
  try {
    const r = await applyConfig(cfg, mode as "add" | "replace");
    if (r.failed) toast(`${r.failed} conexiones no se han podido guardar${mode === "replace" ? "; las tuyas no se han borrado" : ""}.`, "error", 9000);
    toast(`Configuración importada: ${r.added} conexiones. Copia de la anterior en ${basename(r.backup)}`, "info", 7000);
  } catch (e) {
    toast(errMsg(e), "error", 7000);
  }
}

/** Ajustes que no se llevan de un equipo a otro al sincronizar con la carpeta (1.7). */
export const SYNC_LOCAL: (keyof Settings)[] = [...LOCAL_ONLY, "syncDir", "lastVersion", "welcomeDone", "teamFile", "sideView", "sidebar", "connFolded", "connLastUsed", "testEnv", "demoMode", "mica", "termGpu", "effects", "mdSplit", "mdView"];

/**
 * Aplica una configuración: guarda antes una copia de la actual y luego añade
 * o sustituye. `keepLocal`: ajustes de este equipo que no se tocan.
 */
export async function applyConfig(cfg: ConfigFile, mode: "add" | "replace", keepLocal: (keyof Settings)[] = LOCAL_ONLY): Promise<{ added: number; failed: number; backup: string }> {
  if (settings.demoMode) throw new Error("En modo demo no se cambia la configuración. Quítalo en Ajustes › General.");
  // Copia de seguridad de lo actual.
  const dir = joinLocal(joinLocal(await api.documentsDir(), "Drakode"), "copias-config");
  await api.createDir(dir).catch(() => {});
  const backup = joinLocal(dir, `antes-de-importar-${today()}.json`);
  await writeConfig(backup, await collectConfig());

  // Ajustes: los de este PC se quedan.
  const keep: Partial<Settings> = {};
  for (const k of keepLocal) (keep as any)[k] = settings[k];
  const known = Object.keys(defaults);
  const patch: Partial<Settings> = {};
  for (const [k, v] of Object.entries(sanitize(cfg.ajustes))) if (known.includes(k)) (patch as any)[k] = v;
  // Seguridad: nunca se toma de un archivo qué programa ejecutar para Bitwarden.
  if (patch.bitwarden) patch.bitwarden = { ...settings.bitwarden, ...patch.bitwarden, cli: settings.bitwarden.cli };
  update({ ...patch, ...keep });
  if (!(await flushSettings(true))) throw new Error(`No se ha importado nada: los ajustes no se han podido guardar (${settingsError()}).`);

  // Conexiones personales.
  const mine = (await api.connList()).filter((c) => !c.temporary && !c.shared);
  const sig = (c: Conn) => `${c.protocol}|${c.host}|${c.port}|${c.user}|${c.name}`.toLowerCase();
  const have = new Set(mode === "replace" ? [] : mine.map(sig));
  const incoming = cfg.conexiones.map((raw) => normConn(sanitize(raw)))
    .filter((c) => !c.shared && !c.temporary && (c.host || c.url) && !have.has(sig(c)));
  const saved = mode === "replace" ? await replaceConns(mine, incoming) : await addConns(incoming, new Set(mine.map((c) => c.id)));
  if (cfg.perfiles && cfg.perfiles.length) await api.profilesSave(cfg.perfiles).catch(() => {});
  if (cfg.filtros) await api.saveStore("filters", cfg.filtros).catch(() => {});
  if (cfg.fragmentos.length) {
    const sd = await snippetsDir();
    for (const f of cfg.fragmentos) {
      // Solo nombres simples: nada de rutas que salgan de la carpeta.
      const safe = (x: string) => (x || "").replace(/[\\/:*?"<>|]/g, "_").replace(/^\.+/, "").slice(0, 120);
      if (!safe(f.name)) continue;
      const d = f.group ? joinLocal(sd, safe(f.group)) : sd;
      await api.createDir(d).catch(() => {});
      await api.writeText(joinLocal(d, safe(f.name)), f.text, "utf-8", "LF").catch(() => {});
    }
  }
  await app.remote.loadTeam();
  app.sidebar.connsChanged();
  refreshChrome();
  return { added: saved.ids.size, failed: saved.failed.length, backup };
}

