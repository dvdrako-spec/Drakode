// De quién es una pestaña. Sin interfaz, para probarlo en tests/unit; quien
// quiera saber lo que se ve usa delante.ts.
import type { Conn } from "./bindings/Conn";

/** Tiras que no son de un cliente. Con un carácter que ningún nombre puede tener. */
export const ESTE_PC = "\u0001pc";
export const SIN_CLIENTE = "\u0001sin";

export interface Delante {
  /** El cliente, como sale en el árbol; vacío si lo que se ve no es de ninguno. */
  cliente: string;
  conn: Conn | null;
  titulo: string;
  /** La tira de la cabecera: el cliente, «Este PC», «Sin cliente» o vacío (Inicio, Ajustes…). */
  tira: string;
}

/** Lo que hace falta mirar de una pestaña. */
export interface Mirada {
  kind?: string;
  type?: string;
  title(): string;
  tabConn(): Conn | null;
  conn?: unknown;
  client?: unknown;
  source?: { kind: string; connId?: string };
  /** Un panel que es de este PC (una grabación) y no de Drakode entero. */
  local?: boolean;
}

export const clienteDe = (c: Pick<Conn, "group"> | null | undefined) => (c?.group || "").split("/")[0].trim();
const DE_DRAKODE = new Set(["settings", "panel", "trace"]);

export function deQuien(t: Mirada | null | undefined, busca: (id: string) => Conn | null): Delante {
  if (!t) return { cliente: "", conn: null, titulo: "", tira: "" };
  const titulo = t.title();
  // Terminal, escritorio, web, SQL y los archivos en dos paneles; si no, el servidor del que viene el archivo.
  let conn = t.tabConn();
  if (!conn && t.conn && typeof t.conn === "object" && "group" in t.conn && t.type !== "terminal") conn = t.conn as Conn;
  const id = conn ? "" : t.source?.kind === "remote" ? t.source.connId || "" : t.type === "hex" && typeof t.conn === "string" ? t.conn : "";
  if (id) conn = busca(id);
  if (conn) {
    const cliente = clienteDe(conn);
    return { cliente, conn, titulo, tira: cliente || SIN_CLIENTE };
  }
  // La página del cliente y su material.
  if (typeof t.client === "string" && t.client) return { cliente: t.client, conn: null, titulo, tira: t.client };
  // De un servidor que ya no está en el árbol: no se sabe de quién es.
  if (id) return { cliente: "", conn: null, titulo, tira: SIN_CLIENTE };
  return { cliente: "", conn: null, titulo, tira: DE_DRAKODE.has(t.type || "") && !t.local ? "" : ESTE_PC };
}
