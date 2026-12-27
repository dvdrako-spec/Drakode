// Filtrar el árbol con palabras sueltas: «mx norte» es el MX-ONE de Hospital
// Norte. En cualquier orden y sin tildes; aquí no se adivinan erratas (eso, Ctrl K).
// Y las cuentas con rutas de carpeta. Sin nada de la interfaz (tests/unit).
import type { Conn } from "./bindings/Conn";

const LINK = new Set(["de", "del", "la", "las", "el", "los", "y", "en"]);
const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
/** Sin guiones ni espacios: «mxone» y «MX-ONE» son lo mismo. */
const tight = (s: string) => s.replace(/[\s_-]+/g, "");

export function treeWords(q: string): string[] {
  const all = fold(q).split(/\s+/).filter(Boolean);
  const own = all.filter((w) => !LINK.has(w));
  return own.length ? own : all;
}

export function matches(c: Pick<Conn, "name" | "host" | "group" | "user" | "url" | "notes">, ws: string[]): boolean {
  const parts = [c.name, c.host, c.group, c.user, c.url, c.notes].map((x) => fold(x || ""));
  const text = parts.join("\n");
  const joined = parts.slice(0, 3).map(tight).join("\n");
  return ws.every((w) => text.includes(w) || (tight(w).length > 2 && joined.includes(tight(w))));
}

/** El texto partido en trozos: los que coinciden con alguna palabra van con `hit`. */
export function pieces(text: string, ws: string[]): { t: string; hit: boolean }[] {
  // Cada letra ya sin tilde, con su sitio en el texto de verdad.
  const chars: [string, number][] = [];
  for (let i = 0; i < text.length; i++) for (const ch of fold(text[i])) chars.push([ch, i]);
  const on = new Array<boolean>(text.length).fill(false);
  const mark = (cs: [string, number][], w: string) => {
    const s = cs.map((x) => x[0]).join("");
    let found = false;
    for (let at = w ? s.indexOf(w) : -1; at >= 0; at = s.indexOf(w, at + w.length)) {
      found = true;
      for (let i = cs[at][1]; i <= cs[at + w.length - 1][1]; i++) on[i] = true;
    }
    return found;
  };
  for (const w of ws) if (!mark(chars, w) && tight(w).length > 2) mark(chars.filter(([ch]) => !/[\s_-]/.test(ch)), tight(w));
  const out: { t: string; hit: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const last = out[out.length - 1];
    if (last && last.hit === on[i]) last.t += text[i];
    else out.push({ t: text[i], hit: on[i] });
  }
  return out;
}

export const cleanPath = (g: string) => (g || "").split("/").map((x) => x.trim()).filter(Boolean).join("/");
export const inside = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

/** Rutas tras mover o renombrar `from` a `to` (vacío: se ha borrado). */
export function remap(paths: string[], from: string, to: string): string[] {
  const out = paths.flatMap((p) => (!inside(p, from) ? [p] : to ? [to + p.slice(from.length)] : []));
  return [...new Set(out)];
}
