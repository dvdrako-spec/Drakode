// Pestañas: la de texto y la base de las especiales (registros, terminal…).
import { EditorState, Text } from "@codemirror/state";
import { Encoding, Eol } from "./api";
import { byId, Lang } from "./languages";
import type { Group } from "./group";
import type { MenuItem } from "./ui";
import { baseId, basename, isWin } from "./util";

export type Source =
  | { kind: "local"; path: string }
  | { kind: "remote"; connId: string; connName: string; path: string }
  | { kind: "untitled"; n: number; /** Nombre propio (la salida de una terminal). */ name?: string };

/** 1.6: botón flotante discreto abajo a la derecha de la sesión. */
export interface QuickAction {
  icon: string;
  label: string;
  key?: string;
  pressed?: boolean;
  run: (btn: HTMLElement) => void;
}

export interface StatusItem {
  text: string;
  tip?: string;
  strong?: boolean;
  badge?: boolean;
  onClick?: (e: MouseEvent) => void;
}

let nextId = 1;

export const TAB_COLORS: [string, string][] = [
  ["", "Sin color"], ["#d93025", "Rojo"], ["#e8710a", "Naranja"], ["#1e8e3e", "Verde"], ["#0a5fcc", "Azul"], ["#8e44ad", "Morado"],
];

/** Lo necesario para volver a abrir una pestaña (sesión y «cerrados recientemente»). */
export interface TabRef {
  kind: "local" | "remote" | "log-local" | "log-remote";
  path: string;
  connId?: string;
  connName?: string;
  title: string;
  color?: string;
  at?: number;
}

/** 1.7: lo necesario para volver a abrir una sesión al reabrir Drakode o en otra ventana. */
export interface SessionRef {
  type: "term" | "pwsh" | "rdp" | "web" | "files";
  connId?: string;
  url?: string;
  via?: string;
  title: string;
  color?: string;
}

export abstract class Tab {
  id = nextId++;
  group: Group | null = null;
  pinned = false;
  tagColor = "";
  /** Cuándo se vio por última vez (un contador): a cuál se vuelve al pulsar su cliente. */
  used = 0;
  /** 2.1: algo nuevo (o un error) en una pestaña que no se está viendo. */
  activity: "" | "new" | "error" = "";
  /** Para guardar la sesión y reabrir; null si no se puede reabrir. */
  ref(): TabRef | null {
    return null;
  }
  abstract kind: "text" | "custom";
  abstract title(): string;
  subtitle(): string {
    return "";
  }
  color(): string {
    return "#9a9aa0";
  }
  /** Marca pequeña junto al título (p. ej. «REC» si la terminal se graba). */
  badge(): { text: string; tip: string } | null {
    return null;
  }
  isDirty(): boolean {
    return false;
  }
  status(): StatusItem[] {
    return [];
  }
  /** 1.6: icono de la pestaña (SVG); vacío = punto de color del tipo de archivo. */
  icon(): string {
    return "";
  }
  /** 2.2: tipo de conexión de la pestaña (baldosa de color); null = icono normal. */
  connKindOf(): import("./conntype").ConnKind | null {
    return null;
  }
  /** 2.2: miniatura al pasar el ratón por la pestaña cuando está de fondo; null = sin miniatura. */
  preview(): HTMLElement | null {
    return null;
  }
  /** 2.2: la pestaña enseña el progreso de las transferencias SFTP (línea fina abajo). */
  showsTransfers(): boolean {
    return false;
  }
  /** 1.6: punto verde si la sesión está abierta, gris si no; null = sin punto. */
  live(): boolean | null {
    return null;
  }
  /** 2.1: conectándose (el punto late). */
  connecting(): boolean {
    return false;
  }
  /** 2.3.1: se ha cortado y aún no ha vuelto (el marco y el icono pierden el color). */
  isCut(): boolean {
    return false;
  }
  /** 2.5: cuándo se cortó (0 si no lo está). */
  downAt(): number {
    return 0;
  }
  /** 2.1: marca actividad si la pestaña no se está viendo; repinta solo al cambiar. */
  noteActivity(error: boolean) {
    if (this.group?.active === this) return;
    const next = error || this.activity === "error" ? "error" : "new";
    if (next === this.activity) return;
    this.activity = next;
    this.group?.renderTabs();
  }
  /** 1.7: sesión que se puede volver a abrir (terminal, escritorio, web…). */
  sessionRef(): SessionRef | null {
    return null;
  }
  /** 1.7: conexión de la pestaña (para el color del cliente y reconectar). */
  tabConn(): import("./api").Conn | null {
    return null;
  }
  /** 1.7: indicador de túnel en la pestaña (null = no va por túnel). */
  tunnelInfo(): { ok: boolean; tip: string } | null {
    return null;
  }
  /** 1.7: reconectar si está caída (Reconectar todas las de un cliente). */
  reconnect(): void {}
  /** «usuario@ip:puerto», para el texto de la pestaña (vacío = nada). */
  where(): string {
    return "";
  }
  /** Botones propios en la tira de la sesión (comandos, buscar, Ctrl+Alt+Supr…). */
  quick(): QuickAction[] {
    return [];
  }
  /** 1.6: lo propio de la pestaña al principio del menú ⋯. */
  sessionMenu(): MenuItem[] {
    return [];
  }
  /** Clave para no abrir dos veces lo mismo. */
  key(): string {
    return `tab:${this.id}`;
  }
}

/** Markdown: solo el texto, los dos o solo la vista previa. */
export type MdMode = "editor" | "split" | "preview";

export class TextTab extends Tab {
  kind = "text" as const;
  state!: EditorState;
  saved!: Text;
  encoding: Encoding = "utf-8";
  eol: Eol = isWin ? "CRLF" : "LF";
  preview() {
    const doc = this.state.doc;
    const lines: string[] = [];
    for (let n = 1; n <= Math.min(doc.lines, 14); n++) lines.push(doc.line(n).text.slice(0, 90));
    return lines.join("").trim() ? previewText(lines.join("\n")) : null;
  }
  lang: Lang = byId("text");
  mdMode: MdMode = "editor";
  /** Línea de arriba en la vista previa sola. */
  mdLine = 0;
  readonly = false;
  mtime = 0;
  /** 2.3.1: archivo del servidor en el que ya se ha elegido escribir encima (no admite reemplazo seguro). */
  overwriteOk = "";
  /** 2.3.1: guardado sin confirmar: lo que se envió, para comprobar si llegó. */
  unconfirmed: { path: string; text: string; encoding: Encoding; eol: Eol } | null = null;
  externalChange = false;
  /** 1.5.3: el archivo local ya no existe en el disco (se borró o se movió fuera). */
  deletedOutside = false;
  /** 1.5.3: codificación y final de línea con los que se guardó por última vez
   *  (solo se rellenan cuando el usuario los cambia; al guardar se vacían). */
  origEncoding: Encoding | null = null;
  origEol: Eol | null = null;
  historyOpen = false;
  structureOpen = false;
  /** La misma pestaña abierta en el otro lado de la pantalla dividida. */
  twin: TextTab | null = null;
  isTwin = false;
  /** Borrador recuperado tras un cierre inesperado: de dónde venía. */
  recoveredFrom = "";
  constructor(public source: Source) {
    super();
  }
  title() {
    if (this.source.kind === "untitled") return this.source.name || `Sin título ${this.source.n}`;
    return basename(this.source.path);
  }
  subtitle() {
    if (this.recoveredFrom) return `recuperado · ${basename(this.recoveredFrom)}`;
    return this.source.kind === "remote" ? this.source.connName : "";
  }
  color() {
    return this.lang.color;
  }
  isDirty() {
    if (this.origEncoding !== null && this.origEncoding !== this.encoding) return true;
    if (this.origEol !== null && this.origEol !== this.eol) return true;
    return !this.state.doc.eq(this.saved);
  }
  /** Lo guardado ya coincide con codificación y final de línea actuales. */
  markFormatSaved() {
    this.origEncoding = null;
    this.origEol = null;
  }
  key() {
    const s = this.source;
    const twin = this.isTwin ? "#2" : "";
    if (s.kind === "local") return `local:${isWin ? s.path.toLowerCase() : s.path}${twin}`;
    if (s.kind === "remote") return `remote:${s.connId}:${s.path}${twin}`;
    return `untitled:${s.n}${twin}`;
  }
  /** Clave del historial local. */
  historyKey(): string {
    const s = this.source;
    if (s.kind === "remote") return `${baseId(s.connId)}:${s.path}`;
    if (s.kind === "local") return `local:${isWin ? s.path.toLowerCase() : s.path}`;
    return "";
  }
  displayPath(): string {
    const s = this.source;
    if (s.kind === "remote") return `${s.connName}:${s.path}`;
    if (s.kind === "local") return s.path;
    return this.title();
  }
  ref(): TabRef | null {
    const s = this.source;
    if (this.isTwin) return null;
    if (s.kind === "local") return { kind: "local", path: s.path, title: this.title() };
    if (s.kind === "remote") return { kind: "remote", path: s.path, connId: baseId(s.connId), connName: s.connName, title: this.title() };
    return null;
  }
}

/** Pestañas especiales: registros, comparar, ajustes. */
export abstract class CustomTab extends Tab {
  kind = "custom" as const;
  abstract el: HTMLElement;
  abstract type: "log" | "compare" | "settings" | "terminal" | "files" | "follow" | "hex" | "dircompare" | "rdp" | "web" | "sql" | "panel" | "pdf" | "trace";
  onShow() {}
  onHide() {}
  /** Devuelve false para cancelar el cierre. */
  async beforeClose(): Promise<boolean> {
    return true;
  }
  dispose() {}
}

/** 2.2: texto en monoespaciada para la miniatura de una pestaña. */
export function previewText(text: string): HTMLElement {
  const pre = document.createElement("pre");
  pre.className = "tpeek-text";
  pre.textContent = text;
  return pre;
}
