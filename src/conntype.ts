// 2.2: un icono por tipo de conexión (no por modelo de equipo): SSH·Linux,
// RDP·Windows, Web, SFTP, Túnel y VPN. Los cuatro accesos son siluetas con su
// color, iguales en el árbol, las pestañas, Ctrl K, la ficha y la página del cliente.
import type { Conn } from "./api";
import { h } from "./util";

export type ConnKind = "ssh" | "rdp" | "web" | "sftp" | "tunnel" | "vpn" | "sql";

export const KIND_LABEL: Record<ConnKind, string> = {
  ssh: "SSH · Linux", rdp: "RDP · Windows", web: "Web", sftp: "SFTP · Archivos", tunnel: "Túnel", vpn: "VPN", sql: "SQL Server",
};

const WEB_PORTS = new Set([80, 443, 8080, 8443, 4443, 9443]);

/** Por el protocolo de la conexión (sufijo de Bitwarden); si falta, por el puerto. */
export function connKind(c: Conn): ConnKind {
  const p = (c.protocol || "").toLowerCase();
  if (p === "rdp") return "rdp";
  if (p === "web") return "web";
  if (p === "cred") return "vpn";
  if (p === "sql") return "sql";
  if (p === "ssh") return "ssh";
  const port = Number(c.port) || 0;
  if (port === 3389) return "rdp";
  if (WEB_PORTS.has(port) || /^https?:/i.test(c.url || "")) return "web";
  return "ssh";
}

const SVG: Record<ConnKind, string> = {
  ssh: `<rect fill="currentColor" stroke="none" x="1" y="2.2" width="14" height="11.6" rx="2"/><path stroke="var(--calado)" stroke-width="1.7" d="m4 5.6 2.5 2.4L4 10.400M8.300 10.600h3.600"/>`,
  rdp: `<path fill="currentColor" stroke="none" d="M1.500 1.500h6v6h-6zM8.500 1.500h6v6h-6zM1.500 8.500h6v6h-6zM8.500 8.500h6v6h-6z"/>`,
  web: `<circle fill="currentColor" stroke="none" cx="8" cy="8" r="7"/><path stroke="var(--calado)" stroke-width="1.2" d="M1.200 8h13.600M8 1.200c-4 3.800-4 9.800 0 13.600M8 1.200c4 3.800 4 9.800 0 13.600"/>`,
  sftp: `<path d="M3.5 13V6.5A1.5 1.5 0 0 1 5 5h4l2 2h8a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 19 19H8M10 15.5v-5M8 12.5l2-2 2 2M15 10.5v5M13 13.5l2 2 2-2"/>`,
  tunnel: `<path d="M3.5 17v-4a5 5 0 0 1 5-5h7a5 5 0 0 1 5 5v4M8 17v-3.5A1.5 1.5 0 0 1 9.500 12h5a1.500 1.500 0 0 1 1.500 1.500V17"/>`,
  sql: `<path fill="currentColor" stroke="none" d="M2.500 3.600C2.500 2.100 5 1 8 1s5.500 1.100 5.500 2.600v8.800C13.500 13.900 11 15 8 15s-5.500-1.100-5.500-2.600z"/><path stroke="var(--calado)" stroke-width="1.2" d="M2.500 4.600C3.300 5.700 5.500 6.400 8 6.400s4.700-.7 5.500-1.800M2.500 8.800c.8 1.100 3 1.800 5.500 1.800s4.700-.7 5.500-1.800"/>`,
  vpn: `<path d="M8 17.700A9 9 0 0 1 5.500 11.500V7L12 4.500 18.500 7v4.500c0 3.800-2.600 6.700-6.500 8M9.300 12l2 2 3.500-3.800"/>`,
};

/** Cómo se entra: cuatro siluetas macizas que no se parecen, para no depender del color. */
const SOLID = new Set<ConnKind>(["ssh", "rdp", "web", "sql"]);

export function kindSvg(k: ConnKind): string {
  if (SOLID.has(k)) return `<svg viewBox="0 0 16 16" fill="none" stroke="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${SVG[k]}</svg>`;
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${SVG[k]}</svg>`;
}

/** Baldosa del tipo (tamaño por CSS: .ktile, .ktile.lg, .ktile.xl). */
export function kindTile(k: ConnKind, size: "" | "lg" | "xl" = ""): HTMLElement {
  const el = h(`span.ktile.k-${k}${size ? "." + size : ""}`, { "aria-label": KIND_LABEL[k], role: "img" });
  el.innerHTML = kindSvg(k);
  return el;
}

export function connTile(c: Conn, size: "" | "lg" | "xl" = ""): HTMLElement {
  return kindTile(connKind(c), size);
}
