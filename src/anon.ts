// 2.1: datos ficticios coherentes para el botón «Preguntar a la IA» (texto
// anonimizado) y el modo demo (vídeo o presentación sin datos reales).
// Siempre el mismo cambio para el mismo dato mientras Drakode está abierto.
import type { Conn } from "./api";

const FAKE_CLIENTS = ["Cliente Ejemplo", "Hospital Norte", "Ayuntamiento Sur", "Logística Centro", "Universidad Este", "Clínica Oeste", "Puerto Ejemplo", "Banco Demo", "Aseguradora Demo", "Fábrica Demo"];

const ipMap = new Map<string, string>();
const wordMap = new Map<string, string>();
let ipN = 0;
let clientN = 0;
let userN = 0;
let hostN = 0;

const IP_RE = /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/g;
const EMAIL_RE = /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/gi;

export function fakeIp(ip: string): string {
  if (/^(127\.|0\.0\.0\.0|255\.)/.test(ip)) return ip;
  let f = ipMap.get(ip);
  if (!f) {
    ipN++;
    f = `10.0.${Math.floor(ipN / 250)}.${(ipN % 250) + 1}`;
    ipMap.set(ip, f);
  }
  return f;
}

export function fakeClient(name: string): string {
  const k = `c:${name.trim().toLowerCase()}`;
  let f = wordMap.get(k);
  if (!f) {
    f = FAKE_CLIENTS[clientN % FAKE_CLIENTS.length] + (clientN >= FAKE_CLIENTS.length ? ` ${Math.floor(clientN / FAKE_CLIENTS.length) + 1}` : "");
    clientN++;
    wordMap.set(k, f);
  }
  return f;
}

export function fakeUser(u: string): string {
  if (!u || /^(root|admin|administrator|administrador)$/i.test(u)) return u;
  const k = `u:${u.toLowerCase()}`;
  let f = wordMap.get(k);
  if (!f) { f = `usuario${++userN}`; wordMap.set(k, f); }
  return f;
}

export function fakeHost(host: string): string {
  if (!host) return host;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return fakeIp(host);
  const k = `h:${host.toLowerCase()}`;
  let f = wordMap.get(k);
  if (!f) { f = `equipo${++hostN}.ejemplo.local`; wordMap.set(k, f); }
  return f;
}

/** Nombre de cliente de una conexión (primer nivel de la carpeta). */
const clientOf = (c: Conn) => (c.group || "").split("/")[0].trim();

/** Prepara los cambios con las conexiones conocidas (nombres de cliente, equipos, usuarios). */
function learn(conns: Conn[]) {
  for (const c of conns) {
    const cl = clientOf(c);
    if (cl) fakeClient(cl);
    if (c.host) fakeHost(c.host.split(":")[0]);
    if (c.user) fakeUser(c.user);
  }
}

let cache: { key: string; re: RegExp | null; map: Map<string, string> } = { key: "", re: null, map: new Map() };

/** Cambia por datos ficticios lo que se reconoce de un texto (IP, correos, clientes, equipos, usuarios). */
export function anonymize(text: string, conns: Conn[] = []): string {
  learn(conns);
  const key = `${wordMap.size}|${conns.length}`;
  if (cache.key !== key) {
    const map = new Map<string, string>();
    for (const [k, v] of wordMap) if (k.length - 2 >= 3) map.set(k.slice(2), v);
    for (const c of conns) {
      const cl = clientOf(c);
      if (cl && c.name && c.name.toLowerCase().includes(cl.toLowerCase())) map.set(c.name.toLowerCase(), c.name.replace(new RegExp(escapeRe(cl), "ig"), fakeClient(cl)));
    }
    // Primero los textos largos (así «Hospital Norte Torre» gana a «Hospital Norte»).
    const keys = [...map.keys()].sort((a, b) => b.length - a.length).map(escapeRe);
    cache = { key, map, re: keys.length ? new RegExp(`(?<![\\w])(${keys.join("|")})(?![\\w])`, "gi") : null };
  }
  let out = cache.re ? text.replace(cache.re, (m) => cache.map.get(m.toLowerCase()) ?? m) : text;
  out = out.replace(EMAIL_RE, (m) => (m.includes("ejemplo") ? m : "persona@ejemplo.com"));
  out = out.replace(IP_RE, (m) => fakeIp(m));
  return out;
}

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ---------- modo demo ----------

const real = new WeakMap<Conn, Conn>();

/** Copia de la conexión con datos ficticios (para enseñar); `realConn` devuelve la de verdad. */
export function demoConn(c: Conn): Conn {
  const cl = clientOf(c);
  const fc = cl ? fakeClient(cl) : "";
  const swap = (s: string) => (cl && s ? s.replace(new RegExp(escapeRe(cl), "ig"), fc) : s);
  const d: Conn = {
    ...c,
    name: anonymize(swap(c.name)),
    group: swap(c.group || ""),
    host: c.host ? fakeHost(c.host.split(":")[0]) + (c.host.includes(":") ? ":" + c.host.split(":")[1] : "") : c.host,
    user: fakeUser(c.user),
    notes: c.notes ? anonymize(swap(c.notes)) : c.notes,
    url: c.url ? c.url.replace(/\/\/([^/:]+)/, (_m, h: string) => `//${fakeHost(h)}`) : c.url,
  };
  real.set(d, c);
  return d;
}

export function demoConnsAll(list: Conn[]): Conn[] {
  // Primero se aprenden todos (así un mismo cliente sale igual en todas).
  for (const c of list) {
    const cl = clientOf(c);
    if (cl) fakeClient(cl);
  }
  return list.map(demoConn);
}

export function realConn(c: Conn): Conn {
  return real.get(c) || c;
}

/** Texto que llega del servidor en modo demo: IP y nombres conocidos cambiados. */
export function demoText(text: string): string {
  if (!wordMap.size && !ipMap.size) return text.replace(IP_RE, (m) => fakeIp(m));
  return anonymize(text);
}
