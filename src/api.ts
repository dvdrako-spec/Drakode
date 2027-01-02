// Llamadas al backend en Rust.
import { inOrder } from "./enorden";
import { invoke as rawInvoke } from "@tauri-apps/api/core";

/** Llamadas que tardan más de esto se anotan en el registro de diagnóstico. */
const SLOW_MS = 1500;
const SLOW_SKIP = new Set(["log_open_local", "log_open_remote", "log_filter", "log_find_faults", "log_refresh", "log_timeline", "log_only_new",
  "log_open_merged", "log_search", "sftp_connect", "test_probe", "test_web_check", "rdp_check", "test_sha256", "test_write_csv", "test_drop", "sftp_test", "folder_search", "folder_replace", "walk_files", "term_open", "transfer_enqueue", "diag_log", "sync_plan", "sync_apply", "config_backup", "import_rdm", "rdp_connect", "sql_open", "sql_query", "disk_usage", "disk_biggest", "ssh_who", "trace_open", "trace_sound", "trace_sound_save", "trace_probe", "trace_frames", "trace_frames_save"]);
export const slowCalls: string[] = [];

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const t0 = performance.now();
  try {
    return await rawInvoke<T>(cmd, args);
  } finally {
    const ms = Math.round(performance.now() - t0);
    if (ms > SLOW_MS && !SLOW_SKIP.has(cmd)) {
      const line = `lento: ${cmd} ${ms} ms`;
      slowCalls.push(line);
      rawInvoke("diag_log", { text: line }).catch(() => {});
    }
  }
}

// Tipos generados desde Rust con ts-rs (src-tauri: `cargo test` los
// rehace; la CI avisa si no están al día). No se editan a mano.
import type { Conn } from "./bindings/Conn";
import type { Entry } from "./bindings/Entry";
import type { Tunnel } from "./bindings/Tunnel";
import type { TunnelState } from "./bindings/TunnelState";
import type { Material } from "./bindings/Material";
import type { MaterialPeek } from "./bindings/MaterialPeek";
import type { Routes } from "./bindings/Routes";
import type { BwAccount } from "./bindings/BwAccount";
import type { BwSaved } from "./bindings/BwSaved";
import type { ExecOut } from "./bindings/ExecOut";
import type { Progress } from "./bindings/Progress";
import type { TransferReq } from "./bindings/TransferReq";
import type { Connected } from "./bindings/Connected";
import type { SyncPlan } from "./bindings/SyncPlan";
import type { SyncAction } from "./bindings/SyncAction";
import type { SyncProgress } from "./bindings/SyncProgress";
import type { Overwritten } from "./bindings/Overwritten";
import type { RdmImport } from "./bindings/RdmImport";
import type { BackupReq } from "./bindings/BackupReq";
import type { BackupReport } from "./bindings/BackupReport";
import type { RegenLook } from "./bindings/RegenLook";
import type { RegenSet } from "./bindings/RegenSet";
import type { RegenZip } from "./bindings/RegenZip";
import type { ToolStatus } from "./bindings/ToolStatus";
import type { ScDiag } from "./bindings/ScDiag";
import type { Side } from "./bindings/Side";
import type { CmpItem } from "./bindings/CmpItem";
import type { CmpResult } from "./bindings/CmpResult";
import type { HexChunk } from "./bindings/HexChunk";
import type { SqlOpened } from "./bindings/SqlOpened";
import type { SqlRows } from "./bindings/SqlRows";
import type { SqlTable } from "./bindings/SqlTable";
import type { Inside } from "./bindings/Inside";
import type { Volume } from "./bindings/Volume";
import type { DiskUse } from "./bindings/DiskUse";
import type { Heavy } from "./bindings/Heavy";
export type { SqlOpened, SqlRows, SqlTable, Inside, Volume, DiskUse, Heavy };
import type { TraceOpened } from "./bindings/TraceOpened";
import type { FlowPoint } from "./bindings/FlowPoint";
import type { Node as TraceNode } from "./bindings/Node";
import type { TraceFlow } from "./bindings/TraceFlow";
import type { TraceFrame } from "./bindings/TraceFrame";
import type { TraceRow } from "./bindings/TraceRow";
import type { TraceView } from "./bindings/TraceView";
import type { Probe } from "./bindings/Probe";
import type { ProbeResult } from "./bindings/ProbeResult";
import type { SoundInfo } from "./bindings/SoundInfo";
import type { TraceProgress } from "./bindings/TraceProgress";
import type { TraceSummary } from "./bindings/TraceSummary";
import type { CallRow } from "./bindings/CallRow";
import type { CallOutcome } from "./bindings/CallOutcome";
import type { Kind as TraceKind } from "./bindings/Kind";
import type { Cause } from "./bindings/Cause";
import type { Absent } from "./bindings/Absent";
import type { Band } from "./bindings/Band";
import type { BandKind } from "./bindings/BandKind";
import type { Bands } from "./bindings/Bands";
import type { CallDetail } from "./bindings/CallDetail";
import type { FlowMessage } from "./bindings/FlowMessage";
import type { Finding } from "./bindings/Finding";
import type { Verdict } from "./bindings/Verdict";
export type { TraceOpened, TraceProgress, TraceSummary, CallRow, CallOutcome, TraceKind, Cause, Absent, Band, BandKind, Bands, CallDetail, FlowMessage, Finding, Verdict, Probe, ProbeResult, SoundInfo, FlowPoint, TraceNode, TraceFlow, TraceFrame, TraceRow, TraceView };
import type { Perms } from "./bindings/Perms";
import type { KnownHost } from "./bindings/KnownHost";
export type { Perms, KnownHost };
export type { ToolStatus, ScDiag, Side, CmpItem, CmpResult, HexChunk };
export type { Conn, Entry, Tunnel, TunnelState, Material, MaterialPeek, Routes, BwAccount, BwSaved, ExecOut, Progress, TransferReq, Connected, SyncPlan, SyncAction, SyncProgress, RdmImport, BackupReq, BackupReport, RegenLook, RegenSet, RegenZip };
export type Protocol = Conn["protocol"];
/** Evento de ratón/teclado para el escritorio remoto (rdp.rs: InputEv). */
export type RdpInput =
  | { t: "move"; x: number; y: number }
  | { t: "button"; b: number; down: boolean }
  | { t: "wheel"; vertical: boolean; units: number }
  | { t: "key"; code: number; down: boolean }
  | { t: "unicode"; ch: string; down: boolean }
  | { t: "releaseAll" };

export type Encoding = "utf-8" | "utf-8-bom" | "utf-16le" | "utf-16be" | "windows-1252";
export type Eol = "LF" | "CRLF";

export interface BwStatus {
  installed: boolean;
  path: string;
  version: string;
  status: "" | "unauthenticated" | "locked" | "unlocked";
  serverUrl: string;
  userEmail: string;
  serverChanged: boolean;
  warning: string;
  unlocked: boolean;
  minutesLeft: number;
}
export interface BwPlannedConn { itemId: string; itemName: string; name: string; group: string; host: string; port: number; user: string; protocol: "ssh" | "rdp" | "web"; kind: string; url: string; notes: string }
export interface BwEntryRef { name: string; id: string; kind?: string; note?: boolean; vault?: string }
/** Acceso de un cliente. `entries`: VPN y 【ACCESO】. `creds` (2.3): lo que no es una conexión (programas, SQL, webs de dentro). */
export interface BwAccess { client: string; text: string; entries: BwEntryRef[]; creds?: BwEntryRef[] }
export interface BwImportPlan { conns: BwPlannedConn[]; skipped: BwSkipped[]; guides: string[]; access: BwAccess[]; merged: { folder: string; variants: string[] }[]; collection: string; ignored: number }
/** 2.3: entrada que no se carga; `fix`: hay algo que corregir en la bóveda. */
export interface BwSkipped { id: string; name: string; reason: string; fix: boolean }
/** 2.3: entrada de la bóveda para elegirla de una lista (sin contraseña). */
export interface BwEntry { id: string; name: string; user: string; host: string; port: number; url: string }
export interface BwItemName { client: string; site: string; device: string; user: string; protocol: string; kind: "" | "ssh" | "rdp" | "web" }
export interface BwHost { scheme: string; host: string; port: number | null; path: string }
export interface BwNoteDevice { title: string; hosts: BwHost[]; entries: string[]; notes: string[]; vpn: boolean }
export interface BwNoteSection { title: string; devices: BwNoteDevice[] }

export interface TextDoc {
  path: string;
  text: string;
  encoding: Encoding;
  eol: Eol;
  binary: boolean;
  size: number;
  readonly?: boolean;
  modified?: number;
}




/** Si la conexión acepta algoritmos SSH antiguos (igual que Conn::legacy en Rust). */
export function connLegacy(c: Conn): boolean {
  return c.legacyAlgorithms ?? c.kind === "mxone";
}

export function emptyConn(): Conn {
  return { id: "", name: "", host: "", port: 22, user: "", auth: "password", keyPath: "", remoteDir: "", kind: "generic", group: "", commands: [], protocol: "ssh", tunnels: [], jump: "", via: "", url: "", notes: "", production: false };
}

/** Rellena los campos nuevos de conexiones antiguas o importadas. */
export function normConn(c: Partial<Conn>): Conn {
  return { ...emptyConn(), ...c, commands: c.commands || [], tunnels: c.tunnels || [], protocol: (c.protocol || "ssh") as Protocol, production: !!c.production };
}


export interface LogSpec { dir: string; client: string; host: string }

export interface SearchQuery {
  search: string;
  replace?: string | null;
  isRegex: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
  include: string;
}
export interface SearchHit { line: number; col: number; len: number; text: string; after: string | null }
export interface FileHits { gz: boolean; path: string; rel: string; count: number; hits: SearchHit[] }
export interface SearchResult { files: FileHits[]; skipped: [string, number][]; total: number; scanned: number; truncated: boolean; ms: number }
export interface Bucket { label: string; firstLine: number; total: number; errors: number; warnings: number }

export interface SshHost {
  alias: string;
  host: string;
  port: number;
  user: string;
  identity_file: string | null;
}

export interface Version {
  id: string;
  ts: number;
  kind: string;
  label: string;
  linesChanged: number;
  size: number;
}

export interface Group {
  name: string;
  patterns: string[];
  regex: boolean;
  severity: string;
  nextStep: string;
  origin: "Manual" | "Supuesto";
}

export interface Profile {
  id: string;
  name: string;
  description: string;
  rules: { paths: string[]; connKinds: string[] };
  groups: Group[];
}

export interface LogInfo { id: number; lines: number; size: number; display: string; ms: number }
export interface LogLine { n: number; text: string }
export interface FilterInfo { matched: number; total: number; errors: number; warnings: number; ms: number }
export interface RefreshInfo { lines: number; matched: number; size: number; grew: boolean; rotated: boolean }
export interface FaultGroup {
  name: string; severity: string; nextStep: string; origin: string;
  count: number; lastLine: number; lastTime: string; sample: string; lines: number[];
}
export interface FaultReport { groups: FaultGroup[]; linesWithFaults: number; scanned: number; referenceTime: string; ms: number }


export const api = {
  readText: (path: string, encoding: string | null = null) => invoke<TextDoc>("read_text_file", { path, encoding }),
  clearReadonly: (path: string) => invoke<void>("clear_readonly", { path }),
  writeText: (path: string, text: string, encoding: Encoding, eol: Eol) =>
    invoke<number>("write_text_file", { path, text, encoding, eol }),
  listDir: (path: string) => invoke<Entry[]>("list_dir", { path }),
  stat: (path: string) => invoke<{ exists: boolean; dir: boolean; size: number; modified: number }>("stat_path", { path }),
  createFile: (path: string) => invoke<void>("create_file", { path }),
  createDir: (path: string) => invoke<void>("create_dir", { path }),
  rename: (from: string, to: string) => invoke<void>("rename_path", { from, to }),
  remove: (path: string) => invoke<void>("delete_path", { path }),
  homeDir: () => invoke<string>("home_dir"),
  documentsDir: () => invoke<string>("documents_dir"),
  diagLog: (text: string) => invoke<string>("diag_log", { text }),
  diagPath: () => invoke<string>("diag_path"),
  startupMs: () => invoke<number>("startup_ms"),
  contextMenuStatus: () => invoke<boolean>("context_menu_status"),
  contextMenuSet: (enable: boolean) => invoke<void>("context_menu_set", { enable }),
  folderSearch: (root: string, query: SearchQuery) => invoke<SearchResult>("folder_search", { root, query }),
  folderReplace: (root: string, query: SearchQuery, paths: string[]) =>
    invoke<{ changed: [string, number][]; backupDir: string; errors: string[] }>("folder_replace", { root, query, paths }),
  folderReplaceUndo: (backupDir: string) => invoke<{ restored: string[]; errors: string[] }>("folder_replace_undo", { backupDir }),
  runScript: (path: string) => invoke<{ id: number; command: string; interpreter: string }>("run_script", { path }),
  runStop: (id: number) => invoke<void>("run_stop", { id }),
  runInput: (id: number, text: string, close = false) => invoke<void>("run_input", { id, text, close }),
  termOpen: (connId: string, cols: number, rows: number, command?: string, log?: LogSpec | null) =>
    invoke<{ id: number; log: string }>("term_open", { connId, cols, rows, command: command || null, log: log || null }),
  termOpenLocal: (cols: number, rows: number, cwd?: string | null, log?: LogSpec | null, admin = false) =>
    invoke<{ id: number; log: string }>("term_open_local", { cols, rows, cwd: cwd || null, log: log || null, admin }),
  sudoInline: () => invoke<boolean>("sudo_inline"),
  appPaths: () => invoke<{ data: string; cache: string; backups: string; portable: boolean; migrated: boolean }>("app_paths"),
  portableCreate: (dir: string, copyData: boolean) => invoke<string>("portable_create", { dir, copyData }),
  tunnelLocal: (connId: string, host: string, port: number) => invoke<number>("tunnel_local", { connId, host, port }),
  tunnelStates: (connId: string) => invoke<TunnelState[]>("tunnel_states", { connId }),
  tunnelStart: (connId: string, tunnel: Tunnel) => invoke<TunnelState>("tunnel_start", { connId, tunnel }),
  /** 2.4: vuelve a comprobar si el destino contesta. */
  tunnelCheck: (connId: string, key: string) => invoke<TunnelState>("tunnel_check", { connId, key }),
  tunnelFreePort: () => invoke<number>("tunnel_free_port"),
  // Por dónde se llega a cada equipo (2.4).
  routesOld: () => invoke<string[] | null>("routes_old"),
  routesRetire: (ids: string[]) => invoke<void>("routes_retire", { ids }),
  routesGet: () => invoke<Routes>("routes_get"),
  routeClient: (client: string, via: string, conns: string[]) => invoke<void>("route_client", { client, via, conns }),
  /** "" = directo; null = olvidarlo. */
  routeLearn: (id: string, via: string | null) => invoke<void>("route_learn", { id, via }),
  /** 2.5: lo guardado de un cliente, lo más nuevo primero. */
  clientMaterial: (client: string, names: string[], logs: string) => invoke<Material[]>("client_material", { client, names, logs }),
  /** 2.5: lo que se ve de uno en su miniatura. */
  materialPeek: (path: string) => invoke<MaterialPeek>("material_peek", { path }),
  /** 2.5: cómo es la VPN de un cliente: «ok», «corta», «mv» o "" (olvidarlo). */
  /** 2.5: esta vez por otra SSH, sin guardar nada ("" = como siempre). */
  routeCheck: (hop: string, host: string, port: number) => invoke<number>("route_check", { hop, host, port }),
  /** 2.4: entrar ahora con otro usuario o entrada de Bitwarden (null: como está guardada). */
  notify: (title: string, body: string, key: string) => invoke<void>("notify", { title, body, key }),
  globalKeySet: (key: string) => invoke<void>("global_key_set", { key }),
  previousVersion: () => invoke<{ version: string; copy: string }>("previous_version"),
  installPrevious: () => invoke<void>("install_previous"),
  connLogin: (connId: string, user: string | null, item = "", keep = false) => invoke<void>("conn_login", { connId, user, item, keep }),
  tunnelStop: (connId: string, key: string) => invoke<void>("tunnel_stop", { connId, key }),
  sshKeygen: (path: string, passphrase: string, comment: string) =>
    invoke<{ privatePath: string; publicPath: string; public: string }>("ssh_keygen", { path, passphrase, comment }),
  sshPubkey: (path: string) => invoke<string>("ssh_pubkey", { path }),
  sshExec: (id: string, command: string) => invoke<ExecOut>("ssh_exec", { id, command }),
  sessionCapture: (label: string | null, clip: { x: number; y: number; width: number; height: number } | null) => invoke<string>("session_capture", { label, clip }),
  captureSave: (client: string, name: string, png: string) => invoke<string>("capture_save", { client, name, png }),
  startupMarks: () => invoke<string>("startup_marks"),
  rdpOpen: (host: string, port: number, user: string, name: string, monitor: { x: number; y: number; width: number; height: number } | null = null, full = true) =>
    invoke<void>("rdp_open", { host, port, user, name, monitor, full }),
  rdpConnect: (connId: string, password: string | null, accept: string | null, opts: { width: number; height: number; scale: number; lowBandwidth?: boolean; sound?: boolean }, frames: import("@tauri-apps/api/core").Channel<ArrayBuffer>, sound: import("@tauri-apps/api/core").Channel<ArrayBuffer>) =>
    invoke<number>("rdp_connect", { connId, password, accept, opts, frames, sound }),
  rdpInput: inOrder<RdpInput[]>((id, events) => rawInvoke<void>("rdp_input", { id, events }), (a, b) => [...a, ...b]),
  rdpResize: (id: number, width: number, height: number, scale: number) => invoke<void>("rdp_resize", { id, width, height, scale }),
  rdpClipboard: (id: number, force = false) => invoke<void>("rdp_clipboard", { id, force }),
  /** 2.5: traer los archivos copiados en el servidor (o parar). */
  rdpFetch: (id: number, connId: string, downloads: string, stop = false) => invoke<void>("rdp_fetch", { id, connId, downloads, stop }),
  /** 2.5: el texto de una imagen (lo lee Windows en este equipo). */
  ocrRead: (img: ImageData) => rawInvoke<string>("ocr_read", new Uint8Array(img.data.buffer), { headers: { w: String(img.width), h: String(img.height) } }),
  /** 2.5: consultas de solo lectura a SQL Server. */
  sqlOpen: (connId: string, password: string | null) => invoke<SqlOpened>("sql_open", { connId, password }),
  sqlQuery: (id: number, db: string, sql: string) => invoke<SqlRows>("sql_query", { id, db, sql }),
  sqlTables: (id: number, db: string) => invoke<SqlTable[]>("sql_tables", { id, db }),
  sqlClose: (id: number) => invoke<void>("sql_close", { id }),
  /** 2.5: la misma conexión, con sudo (id «admin-…»). */
  connAdmin: (id: string) => invoke<Conn>("conn_admin", { id }).then(normConn),
  sudoSecret: (id: string, secret: string | null) => invoke<void>("sudo_secret", { id, secret }),
  sshReboot: (id: string) => invoke<void>("ssh_reboot", { id }),
  sshDrop: (id: string) => invoke<void>("ssh_drop", { id }),
  sshWho: (id: string) => invoke<Inside[]>("ssh_who", { id }),
  diskVolumes: (id: string) => invoke<Volume[]>("disk_volumes", { id }),
  diskUsage: (id: string, path: string) => invoke<DiskUse>("disk_usage", { id, path }),
  diskBiggest: (id: string, path: string) => invoke<Heavy[]>("disk_biggest", { id, path }),
  clipSeq: () => invoke<number>("clip_seq"),
  rdpRedraw: (id: number) => invoke<void>("rdp_redraw", { id }),
  rdpClose: (id: number, connId: string, forget: boolean) => invoke<void>("rdp_close", { id, connId, forget }),
  rdpCad: (id: number) => invoke<void>("rdp_cad", { id }),
  webOpen: (connId: string, via: string | null, url: string, downloads: string, r: { x: number; y: number; width: number; height: number }, devtools = false) =>
    invoke<{ label: string; url: string; client: string; downloads: string }>("web_open", { connId, via, url, downloads, ...r, devtools }),
  webBounds: (label: string, r: { x: number; y: number; width: number; height: number }) => rawInvoke<void>("web_bounds", { label, ...r }),
  webVisible: (label: string, visible: boolean) => rawInvoke<void>("web_visible", { label, visible }),
  webNav: (label: string, action: "back" | "forward" | "reload" | "go", url?: string) => invoke<void>("web_nav", { label, action, url: url ?? null }),
  webClose: (label: string) => invoke<void>("web_close", { label }),
  webDevtools: (label: string) => invoke<void>("web_devtools", { label }),
  webCertAccept: (label: string, host: string, fingerprint: string, uri: string | null = null, target: string | null = null) => invoke<void>("web_cert_accept", { label, host, fingerprint, uri, target }),
  webCertDays: (url: string) => invoke<number | null>("web_cert_days", { url }),
  webLogin: (label: string, user: string, password: string | null) => invoke<void>("web_login", { label, user, password }),
  webHasLogin: (label: string) => invoke<boolean>("web_has_login", { label }),
  webLoginState: (label: string) => invoke<"form" | "none" | "unknown">("web_login_state", { label }),
  webCapture: (label: string) => invoke<string>("web_capture", { label }),
  webPing: (connId: string, via: string | null, url: string) => rawInvoke<boolean>("web_ping", { connId, via, url }),
  termWrite: inOrder<string>((id, data) => invoke<void>("term_write", { id, data }), (a, b) => a + b),
  termResize: (id: number, cols: number, rows: number) => invoke<void>("term_resize", { id, cols, rows }),
  /** Pausa la salida de la terminal mientras cambia de ventana. */
  termHold: (id: number, on: boolean) => invoke<void>("term_hold", { id, on }),
  termClose: (id: number) => invoke<void>("term_close", { id }),
  logTimeline: (id: number) => invoke<Bucket[]>("log_timeline", { id }),
  logOnlyNew: (id: number, baseId: number) => invoke<FilterInfo>("log_only_new", { id, baseId }),
  logSearch: (id: number, pattern: string, isRegex: boolean, limit: number) =>
    invoke<{ count: number; lines: LogLine[] }>("log_search", { id, pattern, isRegex, limit }),
  logOpenMerged: (ids: number[], labels: string[]) => invoke<LogInfo>("log_open_merged", { ids, labels }),
  walkFiles: (root: string, limit?: number) => invoke<string[]>("walk_files", { root, limit }),
  readForCompare: (path: string) => invoke<string>("read_for_compare", { path }),
  loadStore: <T>(name: string) => invoke<T | null>("load_store", { name }),
  saveStore: (name: string, value: unknown) => invoke<void>("save_store", { name, value }),
  /** Guarda solo lo que cambia (`base`: todos, por si el archivo no existe o está dañado). */
  saveSettings: (patch: object, base: object) => invoke<{ rev: number; value: Record<string, unknown> }>("save_settings", { patch, base }),
  appDataDir: () => invoke<string>("app_data_dir"),
  setMica: (enabled: boolean, dark: boolean) => invoke<boolean>("set_mica", { enabled, dark }),
  startupPaths: () => invoke<string[]>("startup_paths"),
  version: () => invoke<string>("app_version"),
  machineName: () => invoke<string>("machine_name"),

  importSshConfig: () => invoke<SshHost[]>("import_ssh_config"),
  connList: () => invoke<Conn[]>("conn_list").then((l) => l.map(normConn)),
  connSave: (conn: Conn) => {
    // 2.1: en modo demo las conexiones enseñadas son ficticias: no se guardan.
    if (document.body.classList.contains("demo")) return Promise.reject(new Error("En modo demo no se guardan cambios en las conexiones. Quítalo en Ajustes › General."));
    return invoke<Conn>("conn_save", { conn });
  },
  teamLoad: (path: string) => invoke<Conn[]>("team_load", { path }).then((l) => l.map(normConn)),
  connQuick: (spec: string) => invoke<Conn>("conn_quick", { spec }).then(normConn),
  importRdm: (path: string) => invoke<RdmImport>("import_rdm", { path }),
  syncPlan: (connId: string, local: string, remote: string, direction: "up" | "down", deleteExtra: boolean, exclude: string[]) =>
    invoke<SyncPlan>("sync_plan", { connId, local, remote, direction, deleteExtra, exclude }),
  /** `chosen`: posiciones en `actions` del plan. Cómo va llega con el evento «sync». */
  syncApply: (planId: string, chosen: number[]) => invoke<SyncProgress>("sync_apply", { planId, chosen }),
  configBackup: (req: BackupReq) => invoke<BackupReport>("config_backup", { req }),
  // PC-Regen de una MX-ONE (pcregen.rs).
  pcregenSets: () => invoke<RegenSet[]>("pcregen_sets"),
  pcregenAdd: (name: string, folder: string) => invoke<RegenSet>("pcregen_add", { name, folder }),
  pcregenLook: (id: string, version: boolean) => invoke<RegenLook>("pcregen_look", { id, version }),
  pcregenStart: (id: string, set: string) => invoke<void>("pcregen_start", { id, set }),
  pcregenStop: (id: string) => invoke<void>("pcregen_stop", { id }),
  pcregenFetch: (id: string, baseDir: string, client: string, host: string) => invoke<RegenZip>("pcregen_fetch", { id, baseDir, client, host }),
  connDelete: (id: string) => {
    if (document.body.classList.contains("demo")) return Promise.reject(new Error("En modo demo no se borran conexiones. Quítalo en Ajustes › General."));
    return invoke<void>("conn_delete", { id });
  },
  sftpTest: (conn: Conn, secret?: string, accept?: string) => invoke<string>("sftp_test", { conn, secret, accept }),
  sftpConnect: (id: string, secret?: string, accept?: string, keepalive?: number) =>
    invoke<Connected>("sftp_connect", { id, secret, accept, keepalive }),
  sftpDisconnect: (id: string) => invoke<void>("sftp_disconnect", { id }),
  sftpConnected: () => invoke<string[]>("sftp_connected"),
  sftpList: (id: string, path: string) => invoke<Entry[]>("sftp_list", { id, path }),
  sftpReadText: (id: string, path: string, encoding: string | null = null) => invoke<TextDoc>("sftp_read_text", { id, path, encoding }),
  filePeek: (id: string, path: string, max: number) => invoke<string>("file_peek", { id, path, max }),
  sftpWriteText: (id: string, path: string, text: string, encoding: Encoding, eol: Eol) =>
    invoke<number>("sftp_write_text", { id, path, text, encoding, eol }),
  sftpOverwriteText: (id: string, path: string, text: string, encoding: Encoding, eol: Eol) =>
    invoke<Overwritten>("sftp_overwrite_text", { id, path, text, encoding, eol }),
  sftpCheckSaved: (id: string, path: string, text: string, encoding: Encoding, eol: Eol) =>
    invoke<number | null>("sftp_check_saved", { id, path, text, encoding, eol }),
  sftpMkdir: (id: string, path: string) => invoke<void>("sftp_mkdir", { id, path }),
  sftpCreateFile: (id: string, path: string) => invoke<void>("sftp_create_file", { id, path }),
  sftpRename: (id: string, from: string, to: string) => invoke<void>("sftp_rename", { id, from, to }),
  sftpRemove: (id: string, path: string, dir: boolean) => invoke<void>("sftp_remove", { id, path, dir }),
  sftpStat: (id: string, path: string) =>
    invoke<{ exists: boolean; dir: boolean; size: number; modified: number }>("sftp_stat", { id, path }),
  transferEnqueue: (items: TransferReq[]) => invoke<number[]>("transfer_enqueue", { items }),
  transferCancel: (id: number) => invoke<void>("transfer_cancel", { id }),
  transferPause: (id: number) => invoke<void>("transfer_pause", { id }),
  transferResume: (id: number, overwrite = false) => invoke<void>("transfer_resume", { id, overwrite }),

  historyAdd: (key: string, display: string, text: string, kind: string, label?: string) =>
    invoke<Version | null>("history_add", { key, display, text, kind, label }),
  historyList: (key: string) => invoke<Version[]>("history_list", { key }),
  historyRead: (key: string, id: string) => invoke<string>("history_read", { key, id }),

  logOpenLocal: (path: string) => invoke<LogInfo>("log_open_local", { path }),
  logOpenRemote: (id: string, path: string) => invoke<LogInfo>("log_open_remote", { id, path }),
  logClose: (id: number) => invoke<void>("log_close", { id }),
  logLines: (id: number, start: number, count: number, filtered: boolean) =>
    invoke<LogLine[]>("log_lines", { id, start, count, filtered }),
  logContext: (id: number, line: number, before: number, after: number) =>
    invoke<LogLine[]>("log_context", { id, line, before, after }),
  logFilter: (id: number, pattern: string, isRegex: boolean, caseSensitive: boolean, invert: boolean) =>
    invoke<FilterInfo>("log_filter", { id, pattern, isRegex, case: caseSensitive, invert }),
  logRefresh: (id: number) => invoke<RefreshInfo>("log_refresh", { id }),
  logFindFaults: (id: number, groups: Group[], period: string) =>
    invoke<FaultReport>("log_find_faults", { id, groups, period }),

  // SSH (1.5)
  sftpRealpath: (id: string, path: string) => invoke<string>("sftp_realpath", { id, path }),
  sshAgentKeys: () => invoke<string[]>("ssh_agent_keys"),
  sftpPerms: (id: string, path: string) => invoke<Perms>("sftp_perms", { id, path }),
  sftpChmod: (id: string, paths: string[], mode: number, recursive: boolean) => invoke<number>("sftp_chmod", { id, paths, mode, recursive }),
  knownHostsList: () => invoke<KnownHost[]>("known_hosts_list"),
  knownHostsRemove: (host: string, client: string) => invoke<void>("known_hosts_remove", { host, client }),
  // IDE (1.5)
  ideTools: () => invoke<ToolStatus[]>("ide_tools"),
  ideToolInstall: (tool: string) => invoke<string>("ide_tool_install", { tool }),
  shellcheck: (text: string, shell: string) => invoke<ScDiag[]>("shellcheck_run", { text, shell }),
  formatExternal: (lang: string, text: string, indent: number) => invoke<string>("format_external", { lang, text, indent }),
  lspStart: (lang: string, root: string) => invoke<number>("lsp_start", { lang, root }),
  lspSend: (id: number, msg: string) => invoke<void>("lsp_send", { id, msg }),
  lspStop: (id: number) => invoke<void>("lsp_stop", { id }),
  lspShadowDir: () => invoke<string>("lsp_shadow_dir"),
  dirCompare: (left: Side, right: Side, exclude: string[], content: boolean) => invoke<CmpResult>("dir_compare", { left, right, exclude, content }),
  dirCompareRead: (side: Side, rel: string) => invoke<string>("dir_compare_read", { side, rel }),
  hexRead: (conn: string, path: string, offset: number, len: number) => invoke<HexChunk>("hex_read", { conn, path, offset, len }),

  // Prueba de conexión y pruebas automáticas (1.5.2)
  connTemp: (conn: Conn) => invoke<Conn>("conn_temp", { conn }).then(normConn),
  rdpCheck: (connId: string, password: string | null, accept: string | null) => invoke<string>("rdp_check", { connId, password, accept }),
  gpuInfo: () => invoke<{ name: string; basic: boolean }>("gpu_info"),
  connDiagnose: (id: string) => invoke<{ name: string; ok: boolean; skipped: boolean; ms: number; detail: string; hint: string }[]>("conn_diagnose", { id }),
  testProbe: (host: string, port: number) => invoke<{ ok: boolean; ms: number; error: string }>("test_probe", { host, port }),
  testWebCheck: (url: string, user: string, password: string | null, accept: string | null) =>
    invoke<{ status: number; login: "basic_ok" | "form" | "none"; detail: string; url: string }>("test_web_check", { url, user, password, accept }),
  testFilesPrepare: (dir: string) => invoke<{ rel: string; size: number; sha256: string }[]>("test_files_prepare", { dir }),
  testSha256: (paths: string[]) => invoke<string[]>("test_sha256", { paths }),
  testTouch: (path: string) => invoke<string>("test_touch", { path }),
  testDrop: (connId: string) => invoke<void>("test_drop", { connId }),
  testReportDir: () => invoke<string>("test_report_dir"),
  testSavePng: (path: string, data: string) => invoke<string>("test_save_png", { path, data }),
  testCopy: (from: string, to: string) => invoke<void>("test_copy", { from, to }),
  testWriteCsv: (path: string, rows: string[][], hide: string[]) => invoke<string>("test_write_csv", { path, rows, hide }),

  // Archivos de este equipo (1.5.4)
  openWithSystem: (path: string) => invoke<void>("open_with_system", { path }),
  readBinary: (path: string) => invoke<ArrayBuffer>("read_binary_file", { path }),
  powershellAdmin: (cwd: string) => invoke<void>("powershell_admin", { cwd }),
  fileAssocStatus: () => invoke<boolean>("file_assoc_status"),
  fileAssocSet: (enable: boolean) => invoke<void>("file_assoc_set", { enable }),
  openDevSettings: () => invoke<void>("open_dev_settings"),
  openDefaultApps: () => invoke<void>("open_default_apps"),

  // Bitwarden (1.5.4, preparación: solo estado y lectura de nombres/notas)
  bwStatus: (server: string, cli: string, team = false) => invoke<BwStatus>("bw_status", { server, cli, team }),
  bwParseNote: (text: string) => invoke<BwNoteSection[]>("bw_parse_note", { text }),
  bwParseName: (name: string) => invoke<{ item: BwItemName | null; connections: string | null }>("bw_parse_name", { name }),
  bwUnlock: (server: string, cli: string, email: string, password: string, team = false) => invoke<BwStatus>("bw_unlock", { server, cli, email, password, team }),
  bwLoginCode: (code: string, team = false) => invoke<BwStatus>("bw_login_code", { code, team }),
  bwLoginCancel: (team = false) => invoke<void>("bw_login_cancel", { team }),
  /** 2.4: qué cuenta está abierta y si Drakode puede guardar en ella. */
  bwAccount: (cli: string) => invoke<BwAccount>("bw_account", { cli }),
  bwLogout: (cli: string, team = false) => invoke<void>("bw_logout", { cli, team }),
  /** Sin `password`: la que ha funcionado al conectar (está en memoria, no pasa por aquí). */
  bwSave: (connId: string, withPassword: boolean, password?: string) => invoke<BwSaved>("bw_save", { connId, withPassword, password: password || null }),
  /** Sin decir cuál, bloquea las dos bóvedas. */
  bwLock: (team?: boolean) => invoke<void>("bw_lock", { team: team ?? null }),
  /** 2.5: carga la bóveda de la empresa en el árbol «Equipo» (solo lectura), o la quita. */
  bwTeamLoad: () => invoke<BwImportPlan>("bw_team_load"),
  bwTeamClear: () => invoke<void>("bw_team_clear"),
  connDeleteMany: (ids: string[]) => invoke<number>("conn_delete_many", { ids }),
  bwImportPlan: () => invoke<BwImportPlan>("bw_import_plan"),
  bwImportApply: (conns: BwPlannedConn[], replace: boolean) => invoke<number>("bw_import_apply", { conns, replace }),
  /** 1.7: por qué no se pudo dar la contraseña de esta conexión la última vez. */
  bwWhy: (connId: string) => invoke<BwMiss | null>("bw_why", { connId }),
  bwSync: (team = false) => invoke<BwSync>("bw_sync", { team }),
  bwState: (team = false) => invoke<BwSync>("bw_state", { team }),
  /** Copia usuario o contraseña al portapapeles (la contraseña se borra a los 30 s). */
  bwCopy: (connId: string, field: "username" | "password", reveal = false) => invoke<string>("bw_copy", { connId, field, reveal }),
  bwNote: (itemId: string, vault = "") => invoke<string>("bw_note", { itemId, vault }),
  bwCopyItem: (itemId: string, field: "username" | "password", vault = "") => invoke<string>("bw_copy_item", { itemId, field, vault }),
  /** 1.7: abre otra ventana de Drakode que abrirá `handoff`. */
  windowDetach: (handoff: string, title: string, atCursor = false) => invoke<string>("window_detach", { handoff, title, atCursor }),
  /** Pasa una pestaña a otra ventana de Drakode ya abierta (la recoge con `windowHandoff`). */
  windowSend: (to: string, handoff: string) => invoke<void>("window_send", { to, handoff }),
  /** La ventana de Drakode que hay bajo el ratón; null si es otra cosa. */
  windowAtCursor: () => invoke<string | null>("window_at_cursor"),
  windowToCursor: () => invoke<void>("window_to_cursor"),
  windowHandoff: () => invoke<string | null>("window_handoff"),
  bwEntries: (team = false) => invoke<BwEntry[]>("bw_entries", { team }),
  /** 2.3.1: permiso para leer la bóveda entera si no hay colección CLIENTES (hasta cerrar Drakode). */
  bwAllowWholeVault: () => invoke<void>("bw_allow_whole_vault"),
  bwCheck: (ids: string[]) => invoke<BwCheck[]>("bw_check", { ids }),
  /** Escribe la contraseña de la conexión en la terminal (no pasa por aquí). */
  termTypeSecret: (id: number, connId: string, enter: boolean) => invoke<void>("term_type_secret", { id, connId, enter }),

  // Trazas: `job` lo elige quien llama, para seguir el progreso y cancelar.
  traceOpen: (path: string, job: number) => invoke<TraceOpened>("trace_open", { path, job }),
  traceCancel: (job: number) => invoke<void>("trace_cancel", { job }),
  traceCall: (id: number, index: number) => invoke<CallDetail>("trace_call", { id, index }),
  traceMessage: (id: number, index: number, n: number) => invoke<string>("trace_message", { id, index, n }),
  /** Largo del JSON (4 bytes), el JSON (SoundInfo) y un WAV de dos canales. */
  traceSound: (id: number, index: number, job: number) => invoke<ArrayBuffer>("trace_sound", { id, index, job }),
  traceSoundSave: (id: number, index: number, path: string) => invoke<void>("trace_sound_save", { id, index, path }),
  traceProbe: (id: string, { ip, port, bytes, split }: Probe) => invoke<ProbeResult>("trace_probe", { id, ip, port, bytes, split }),
  traceProbeScript: ({ ip, port, bytes, split }: Probe) => invoke<string>("trace_probe_script", { ip, port, bytes, split }),
  // Trama a trama: se elige qué se ve (`view`) y se piden las filas por trozos.
  traceFrames: (id: number, job: number, q: { call: number | null; sip: boolean; rtp: boolean; other: boolean; filter: string }) => invoke<TraceView>("trace_frames", { id, job, ...q }),
  traceRows: (id: number, view: number, from: number, count: number) => invoke<TraceRow[]>("trace_rows", { id, view, from, count }),
  /** Posición de una trama, y si está de verdad o es la siguiente. */
  traceFind: (id: number, n: number) => invoke<[number, boolean] | null>("trace_find", { id, n }),
  traceFrame: (id: number, n: number) => invoke<TraceFrame>("trace_frame", { id, n }),
  traceFlow: (id: number, n: number) => invoke<TraceFlow | null>("trace_flow", { id, n }),
  traceFramesSave: (id: number, path: string) => invoke<number>("trace_frames_save", { id, path }),
  traceClose: (id: number) => invoke<void>("trace_close", { id }),

  profilesLoad: () => invoke<Profile[]>("profiles_load"),
  profilesSave: (profiles: Profile[]) => invoke<void>("profiles_save", { profiles }),
  profilesDefaults: () => invoke<Profile[]>("profiles_defaults"),
};

export const ENCODING_LABEL: Record<Encoding, string> = {
  "utf-8": "UTF-8",
  "utf-8-bom": "UTF-8 con BOM",
  "utf-16le": "UTF-16 LE",
  "utf-16be": "UTF-16 BE",
  "windows-1252": "Windows-1252",
};

/** 1.7: motivo por el que Bitwarden no dio la contraseña. */
export interface BwMiss {
  code: "not_linked" | "locked" | "not_found" | "mismatch" | "bw_error" | "timeout" | "no_cli" | string;
  message: string;
}

export interface BwSync {
  unlocked: boolean;
  minutesLeft: number;
  /** «hh:mm» de la última sincronización buena; vacío si aún no hubo. */
  lastOk: string;
  /** La última sincronización falló: se usa la copia local. */
  offline: boolean;
  error: string;
  /** 2.4: cambios que esperan a tener red para guardarse. */
  pending: number;
}

export interface BwCheck {
  id: string;
  name: string;
  ok: boolean;
  code: string;
  message: string;
}
