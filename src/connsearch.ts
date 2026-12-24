// 2.3: buscar conexiones como se dicen: «mxone de cliente ejemplo», «micollab hospital».
// Cada palabra puede ser del equipo o del cliente; valen los nombres a medias,
// sin guiones ni tildes y con alguna errata. Si el cliente existe pero no tiene
// ese equipo, se devuelve lo que sí tiene. Sin dependencias (tests/unit).
import type { Conn } from "./bindings/Conn";

const STOP = new Set(["de", "del", "la", "las", "el", "los", "y", "e", "en", "a", "al", "para", "por", "con", "conexion", "conexiones"]);
const KIND: Record<string, string[]> = { mxone: ["mxone", "centralita"], micollab: ["micollab"], micc: ["micc"], generic: [] };
const PROTO: Record<string, string[]> = { ssh: ["ssh", "terminal"], rdp: ["rdp", "escritorio"], sql: ["sql", "base"], web: ["web", "portal"], cred: ["credencial", "vpn"] };

/** Minúsculas, sin tildes, y «MX-ONE», «mx one» y «MXONE» iguales. */
export function norm(s: string): string {
  return (s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/\bmx[\s_-]?one\b/g, "mxone").replace(/\bmi[\s_-](collab|cc|cam|voice)\b/g, "mi$1").replace(/\bin[\s_-]attend\b/g, "inattend");
}
export function words(s: string): string[] {
  return norm(s).split(/[^a-z0-9.]+/).filter((w) => w && w !== "." && !STOP.has(w));
}

/** Distancia de edición (dos letras cambiadas de sitio cuentan como una errata). */
function dist(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

function one(q: string, w: string): number {
  if (q === w) return 1;
  if (w.startsWith(q)) return 0.9;
  if (q.length >= 3 && w.includes(q)) return 0.6;
  // Las direcciones IP no admiten erratas: sería otro equipo.
  if (/^[\d.]+$/.test(q)) return 0;
  const max = q.length >= 7 ? 2 : q.length >= 4 ? 1 : 0;
  if (max && Math.abs(q.length - w.length) <= max && dist(q, w) <= max) return 0.55;
  if (q.length >= 5 && w.length > q.length && dist(q, w.slice(0, q.length)) <= 1) return 0.45;
  return 0;
}
const best = (q: string, ws: string[]) => ws.reduce((m, w) => Math.max(m, one(q, w)), 0);

/** Cliente de una conexión: la primera carpeta del árbol. */
export const clientOf = (c: Conn) => (c.group || "").split("/")[0].trim();

interface Doc { c: Conn; client: string; cli: string[]; cliN: number; own: string[]; dev: string[] }

/** «MX-ONE - DFB» en la carpeta de la Diputación: «DFB» es otro nombre del cliente. */
function index(conns: Conn[]): Doc[] {
  const tail = (c: Conn) => /^(.*\S)\s+[-–—·]\s+([^-–—·]+)$/.exec(c.name || "");
  const uses = new Map<string, number>();
  const key = (c: Conn, t: string) => `${norm(clientOf(c))}|${norm(t)}`;
  for (const c of conns) {
    const t = tail(c);
    if (t) uses.set(key(c, t[2]), (uses.get(key(c, t[2])) || 0) + 1);
  }
  return conns.map((c) => {
    const client = clientOf(c);
    const cw = words(client);
    const short = cw.map((w) => w[0]).join("");
    const t = tail(c);
    const tw = t ? words(t[2]) : [];
    const alias = !!t && !!client && (tw.some((w) => cw.includes(w) || w === short || cw.some((x) => w.length >= 4 && x.startsWith(w))) || (uses.get(key(c, t[2])) || 0) > 1);
    return {
      c, client, cliN: cw.length,
      cli: [...cw, ...(short.length > 1 ? [short] : []), ...(alias ? tw : [])],
      own: words(alias ? t![1] : c.name),
      dev: [...words((c.group || "").split("/").slice(1).join(" ")), ...(KIND[c.kind] || []), ...(PROTO[c.protocol || "ssh"] || []), norm(c.host), norm(c.user)].filter(Boolean),
    };
  });
}

export interface ConnSearch {
  /** Lo que coincide con todo lo escrito, lo mejor primero. */
  hits: Conn[];
  /** Cliente que se ha reconocido en lo escrito («» si ninguno). */
  client: string;
  /** Las demás conexiones de ese cliente. */
  rest: Conn[];
  /** El cliente existe pero no tiene lo que se busca: palabras que no casan. */
  missing: string[];
}

export function searchConns(conns: Conn[], query: string): ConnSearch {
  const none: ConnSearch = { hits: [], client: "", rest: [], missing: [] };
  const qs = words(query);
  if (!qs.length) return none;
  const docs = index(conns.filter((c) => !c.temporary && !c.elevated));
  const hits: { d: Doc; score: number; byClient: boolean }[] = [];
  for (const d of docs) {
    let score = 0;
    let cliHits = 0;
    const ok = qs.every((q) => {
      const cli = best(q, d.cli);
      const own = best(q, d.own);
      const s = Math.max(cli, own, best(q, d.dev) * 0.8);
      if (s && cli === s && cli > own) cliHits++;
      score += s;
      return s > 0;
    });
    if (!ok) continue;
    // A igualdad, el nombre de cliente más completo («Ejemplo» antes que «Demo Ejemplo»)
    // y el equipo de nombre más corto («MX-ONE» antes que «MX-ONE PRE»).
    const cover = cliHits ? Math.min(1, cliHits / Math.max(1, d.cliN)) * 0.05 : 0;
    hits.push({ d, byClient: cliHits > 0, score: score / qs.length + cover - d.own.length * 0.01 });
  }
  hits.sort((a, b) => b.score - a.score || a.d.c.name.localeCompare(b.d.c.name, "es", { numeric: true }));
  if (hits.length) {
    const client = hits[0].byClient ? hits[0].d.client : "";
    const got = new Set(hits.map((x) => x.d.c));
    return { hits: hits.map((x) => x.d.c), client, missing: [], rest: client ? docs.filter((d) => d.client === client && !got.has(d.c)).map((d) => d.c) : [] };
  }
  // Nada con todo: ¿se reconoce al menos el cliente?
  let top: { d: Doc; score: number; missing: string[] } | null = null;
  for (const d of docs) {
    if (!d.client) continue;
    const s = qs.map((q) => best(q, d.cli));
    const n = s.filter((x) => x > 0.5).length;
    const score = s.reduce((a, b) => a + b, 0) + Math.min(1, n / Math.max(1, d.cliN)) * 0.05;
    if (n && (!top || score > top.score)) top = { d, score, missing: qs.filter((_, i) => s[i] <= 0.5) };
  }
  if (!top) return none;
  return { hits: [], client: top.d.client, missing: top.missing, rest: docs.filter((d) => d.client === top!.d.client).map((d) => d.c) };
}
