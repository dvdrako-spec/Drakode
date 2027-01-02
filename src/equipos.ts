// Un equipo y sus accesos, a partir de las conexiones sueltas. No guarda nada:
// se calcula al pintar. Sin interfaz, para probarlo en tests/unit.
import type { Conn } from "./bindings/Conn";

export type Acceso = "ssh" | "rdp" | "web" | "sql";
export const ACCESOS: Acceso[] = ["sql", "ssh", "rdp", "web"];

export interface Equipo {
  /** Solo para pintar: no se guarda en ningún sitio. */
  clave: string;
  nombre: string;
  cliente: string;
  sede: string;
  /** Del árbol común de la empresa: solo lectura. */
  comun: boolean;
  /** Puede haber dos del mismo tipo: el mismo SSH con dos usuarios. */
  accesos: Partial<Record<Acceso, Conn[]>>;
  conns: Conn[];
  produccion: boolean;
  /** Hay otro con su mismo nombre en la carpeta: la fila enseña siempre IP y puerto. */
  repetido: boolean;
}

const pliega = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();

/** El nombre sin lo que Drakode o la bóveda le añaden para distinguir accesos. */
export function nombreBase(c: Pick<Conn, "name" | "user" | "protocol">): string {
  const n = c.name.trim();
  // bwparse.rs: «MX-ONE · admin SSH» cuando el equipo tiene varias entradas.
  const cola = ` · ${c.user} ${c.protocol.toUpperCase()}`;
  if (n.endsWith(cola) && n.length > cola.length) return n.slice(0, -cola.length).trim();
  // A mano: «MX-ONE - SSH», «MX-ONE (web)». Solo si coincide con su protocolo.
  const m = /^(.+?)\s*(?:[-–·]\s*|\()(ssh|rdp|web|sql)\)?$/i.exec(n);
  return m && m[2].toLowerCase() === c.protocol ? m[1].trim() : n;
}

const PUERTO: Record<Acceso, number> = { ssh: 22, rdp: 3389, web: 443, sql: 1433 };

/** Adónde va de verdad. Las mismas cuentas que `destOf` de route.ts. */
export function destino(c: Pick<Conn, "protocol" | "url" | "host" | "port">): { host: string; puerto: number } {
  if (c.protocol === "web") {
    try {
      const u = new URL(/^[a-z]+:\/\//i.test(c.url) ? c.url : `https://${c.url || c.host}`);
      return { host: u.hostname.replace(/^\[|\]$/g, "").toLowerCase(), puerto: Number(u.port) || (u.protocol === "http:" ? 80 : 443) };
    } catch { /* dirección a medias: vale el host */ }
  }
  return { host: (c.host || "").trim().toLowerCase(), puerto: c.port || PUERTO[c.protocol as Acceso] };
}

/**
 * El salto puesto a mano. El aprendido (`route`) no cuenta: cambia solo, y los
 * equipos se juntarían o separarían sin que nadie tocara nada.
 */
const salto = (c: Conn) => (c.protocol === "ssh" ? c.jump : c.via) || "";

/** Parte las conexiones del mismo nombre en equipos de verdad. Ante la duda, separa. */
function separa(l: Conn[]): Conn[][] {
  const por = (k: (c: Conn) => string, de: Conn[]) => {
    const m = new Map<string, Conn[]>();
    for (const c of de) m.set(k(c), [...(m.get(k(c)) ?? []), c]);
    return [...m.values()];
  };
  const ids = new Set(l.map((c) => c.id));
  // Sin dirección no se sabe qué equipo es: va sola.
  return por((c) => destino(c).host || `?${c.id}`, l).flatMap((g) => {
    const sitio = (c: Conn) => `${c.protocol}|${destino(c).puerto}|${salto(c)}`;
    const sitios = new Set(g.map(sitio));
    const tipos = new Set(g.map((c) => c.protocol));
    // Pasar por el SSH del propio equipo es lo normal en una web. Dos saltos
    // ajenos distintos pueden ser dos redes con la misma IP privada.
    const ajenos = new Set(g.map(salto).filter((s) => s && !ids.has(s)));
    return sitios.size > tipos.size || ajenos.size > 1 ? por(sitio, g) : [g];
  });
}

/** `limpia` quita el cliente del nombre (stripClient de group.ts). */
export function equipos(conns: Conn[], limpia: (nombre: string, cliente: string) => string = (n) => n): Equipo[] {
  const cubos = new Map<string, { nombre: string; conns: Conn[] }>();
  for (const c of conns) {
    // Las «cred» son del cliente; las rápidas y las de administrador no van en el árbol.
    if (c.temporary || c.elevated || !(ACCESOS as string[]).includes(c.protocol)) continue;
    const ruta = (c.group || "").split("/").map((x) => x.trim()).filter(Boolean);
    const nombre = limpia(nombreBase(c), ruta[0] || "");
    const clave = [c.shared ? "comun" : "propio", ruta.map(pliega).join("/"), pliega(nombre)].join("|");
    const cubo = cubos.get(clave) ?? { nombre, conns: [] };
    cubo.conns.push(c);
    cubos.set(clave, cubo);
  }
  const salida: Equipo[] = [];
  for (const [clave, cubo] of cubos) {
    const partes = separa(cubo.conns);
    for (const l of partes) {
      const [cliente = "", ...sede] = (l[0].group || "").split("/").map((x) => x.trim()).filter(Boolean);
      const accesos: Equipo["accesos"] = {};
      for (const c of l) (accesos[c.protocol as Acceso] ??= []).push(c);
      salida.push({
        clave: partes.length > 1 ? `${clave}|${l[0].id}` : clave, nombre: cubo.nombre, cliente, sede: sede.join("/"), comun: !!l[0].shared,
        accesos, conns: l, produccion: l.some((c) => c.production), repetido: partes.length > 1,
      });
    }
  }
  return salida;
}
