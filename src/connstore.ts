// Guardar varias conexiones de golpe (importar, sincronizar, papelera) sin
// perder nada por el camino: primero se guarda lo nuevo y solo después, si no
// ha fallado nada, se quita lo que sobra. Los saltos («jump» y «via») apuntan a
// otra conexión por su id: si el id cambia al entrar, se cambian con él.
import { api, Conn, normConn } from "./api";

export interface SaveResult {
  /** Ids con los que han quedado guardadas. */
  ids: Set<string>;
  /** Las que no se han podido guardar. */
  failed: Conn[];
}

/** Prepara la lista: ids únicos, sin chocar con `taken`, y saltos al id nuevo. */
export function remapIds(list: Conn[], taken: Set<string>): Conn[] {
  const used = new Set(taken);
  const map = new Map<string, string>();
  const out = list.map((raw) => {
    const c = normConn(raw);
    let id = c.id;
    // «equipo-…» son del árbol común (solo lectura): aquí entran como copia propia.
    if (!id || used.has(id) || c.shared || id.startsWith("equipo-")) id = crypto.randomUUID();
    used.add(id);
    if (c.id && !map.has(c.id)) map.set(c.id, id);
    return { ...c, id, shared: false, temporary: false, host: c.host || c.url || c.name };
  });
  return out.map((c) => ({ ...c, jump: map.get(c.jump) ?? c.jump, via: map.get(c.via) ?? c.via }));
}

/** Añade conexiones. `taken`: ids que ya existen y no se pueden pisar. */
export async function addConns(list: Conn[], taken: Set<string>): Promise<SaveResult> {
  const r: SaveResult = { ids: new Set(), failed: [] };
  for (const c of remapIds(list, taken)) {
    try {
      r.ids.add((await api.connSave(c)).id);
    } catch {
      r.failed.push(c);
    }
  }
  return r;
}

/** Sustituye `mine` por `list`. Si algo no se puede guardar, no se borra nada. */
export async function replaceConns(mine: Conn[], list: Conn[]): Promise<SaveResult> {
  const r = await addConns(list, new Set());
  if (r.failed.length) return r;
  for (const c of mine) if (!r.ids.has(c.id)) await api.connDelete(c.id);
  return r;
}
