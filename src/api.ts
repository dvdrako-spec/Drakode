// Llamadas al backend en Rust.
import { invoke as rawInvoke } from "@tauri-apps/api/core";

/** Llamadas que tardan más de esto se anotan en el registro de diagnóstico. */
const SLOW_MS = 1500;
const SLOW_SKIP = new Set(["log_open_local", "log_open_remote", "log_filter", "log_find_faults", "log_refresh", "log_timeline", "log_only_new",
  "log_open_merged", "log_search", "sftp_connect", "sftp_test", "folder_search", "folder_replace", "walk_files", "term_open", "transfer_enqueue", "diag_log"]);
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

export type Encoding = "utf-8" | "utf-8-bom" | "utf-16le" | "utf-16be" | "windows-1252";
export type Eol = "LF" | "CRLF";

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

export interface Entry {
  name: string;
  path: string;
  dir: boolean;
  size: number;
  modified: number;
  hidden: boolean;
}

export interface Tunnel {
  kind: "local" | "remote" | "socks";
  bindPort: number;
  host: string;
  port: number;
  label: string;
}
export interface TunnelState { label: string; ok: boolean; error: string; port: number }

export type Protocol = "ssh" | "rdp" | "web" | "cred";

export interface Conn {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  auth: "password" | "key";
  keyPath: string;
  remoteDir: string;
  kind: "generic" | "mxone" | "micollab" | "micc";
  /** Carpeta en el árbol: «CLIENTE/MX-ONE» */
  group: string;
  secretSource?: string;
  secretRef?: string;
  commands: string[];
  protocol: Protocol;
  tunnels: Tunnel[];
  /** id de la conexión SSH que hace de bastión */
  jump: string;
  /** RDP: id de la conexión SSH por la que se pasa */
  via: string;
  url: string;
  notes: string;
  /** «Servidor antiguo»: permite SHA1 y CBC. Sin valor = solo las MX-ONE (conexiones de la 1.2). */
  legacyAlgorithms?: boolean;
}

/** Si la conexión acepta algoritmos SSH antiguos (igual que Conn::legacy en Rust). */
export function connLegacy(c: Conn): boolean {
  return c.legacyAlgorithms ?? c.kind === "mxone";
}

export function emptyConn(): Conn {
  return { id: "", name: "", host: "", port: 22, user: "", auth: "password", keyPath: "", remoteDir: "", kind: "generic", group: "", commands: [], protocol: "ssh", tunnels: [], jump: "", via: "", url: "", notes: "" };
}

/** Rellena los campos nuevos de conexiones antiguas o importadas. */
export function normConn(c: Partial<Conn>): Conn {
  return { ...emptyConn(), ...c, commands: c.commands || [], tunnels: c.tunnels || [], protocol: (c.protocol || "ssh") as Protocol };
}

/** Resultado de ssh_exec. timedOut: no terminó en 30 s y se cortó (la salida puede estar incompleta). */
export interface ExecOut {
  code: number | null;
  output: string;
  timedOut: boolean;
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

export interface TransferReq { connId: string; direction: "up" | "down"; local: string; remote: string }
export interface Progress {
  id: number; name: string; direction: "up" | "down"; dest: string;
  state: "queued" | "running" | "done" | "error" | "cancelled";
  done: number; total: number; message: string;
}

export const api = {
  readText: (path: string) => invoke<TextDoc>("read_text_file", { path }),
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
  termOpenLocal: (cols: number, rows: number, cwd?: string | null, log?: LogSpec | null) =>
    invoke<{ id: number; log: string }>("term_open_local", { cols, rows, cwd: cwd || null, log: log || null }),
  appPaths: () => invoke<{ data: string; cache: string; backups: string; portable: boolean; migrated: boolean }>("app_paths"),
  portableCreate: (dir: string, copyData: boolean) => invoke<string>("portable_create", { dir, copyData }),
  tunnelLocal: (connId: string, host: string, port: number) => invoke<number>("tunnel_local", { connId, host, port }),
  tunnelStates: (connId: string) => invoke<TunnelState[]>("tunnel_states", { connId }),
  sshKeygen: (path: string, passphrase: string, comment: string) =>
    invoke<{ privatePath: string; publicPath: string; public: string }>("ssh_keygen", { path, passphrase, comment }),
  sshPubkey: (path: string) => invoke<string>("ssh_pubkey", { path }),
  sshExec: (id: string, command: string) => invoke<ExecOut>("ssh_exec", { id, command }),
  rdpOpen: (host: string, port: number, user: string, name: string) => invoke<void>("rdp_open", { host, port, user, name }),
  termWrite: (id: number, data: string) => invoke<void>("term_write", { id, data }),
  termResize: (id: number, cols: number, rows: number) => invoke<void>("term_resize", { id, cols, rows }),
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
  appDataDir: () => invoke<string>("app_data_dir"),
  setMica: (enabled: boolean, dark: boolean) => invoke<boolean>("set_mica", { enabled, dark }),
  startupPaths: () => invoke<string[]>("startup_paths"),
  version: () => invoke<string>("app_version"),

  importSshConfig: () => invoke<SshHost[]>("import_ssh_config"),
  connList: () => invoke<Conn[]>("conn_list").then((l) => l.map(normConn)),
  connSave: (conn: Conn) => invoke<Conn>("conn_save", { conn }),
  connDelete: (id: string) => invoke<void>("conn_delete", { id }),
  sftpTest: (conn: Conn, secret?: string, accept?: string) => invoke<string>("sftp_test", { conn, secret, accept }),
  sftpConnect: (id: string, secret?: string, accept?: string, keepalive?: number) =>
    invoke<{ id: string; home: string; tunnels: TunnelState[] }>("sftp_connect", { id, secret, accept, keepalive }),
  sftpDisconnect: (id: string) => invoke<void>("sftp_disconnect", { id }),
  sftpConnected: () => invoke<string[]>("sftp_connected"),
  sftpList: (id: string, path: string) => invoke<Entry[]>("sftp_list", { id, path }),
  sftpReadText: (id: string, path: string) => invoke<TextDoc>("sftp_read_text", { id, path }),
  sftpWriteText: (id: string, path: string, text: string, encoding: Encoding, eol: Eol) =>
    invoke<number>("sftp_write_text", { id, path, text, encoding, eol }),
  sftpMkdir: (id: string, path: string) => invoke<void>("sftp_mkdir", { id, path }),
  sftpCreateFile: (id: string, path: string) => invoke<void>("sftp_create_file", { id, path }),
  sftpRename: (id: string, from: string, to: string) => invoke<void>("sftp_rename", { id, from, to }),
  sftpRemove: (id: string, path: string, dir: boolean) => invoke<void>("sftp_remove", { id, path, dir }),
  sftpStat: (id: string, path: string) =>
    invoke<{ exists: boolean; dir: boolean; size: number; modified: number }>("sftp_stat", { id, path }),
  transferEnqueue: (items: TransferReq[]) => invoke<number[]>("transfer_enqueue", { items }),
  transferCancel: (id: number) => invoke<void>("transfer_cancel", { id }),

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
