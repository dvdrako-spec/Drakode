// 2.2: un icono por tipo de conexión (no por modelo de equipo): SSH·Linux,
// RDP·Windows, Web, SFTP, Túnel y VPN. Trazo fino en gris (2.4),
// igual en el árbol, las pestañas, Ctrl K, la ficha y la página del cliente.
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
  ssh: `<path d="M4 8V6.5A1.5 1.5 0 0 1 5.5 5h13A1.5 1.5 0 0 1 20 6.5v11a1.5 1.5 0 0 1-1.5 1.5H8M7.5 10l2.5 2.5L7.5 15M12.5 15.5H16"/>`,
  rdp: `<path d="M4 9V6.5A1.5 1.5 0 0 1 5.5 5h13A1.5 1.5 0 0 1 20 6.5v8a1.5 1.5 0 0 1-1.5 1.5H8M9 19.5h6M12 8v5M8.5 10.5h7"/>`,
  web: `<path d="M5.6 17A8 8 0 1 1 9 19.4M4.2 12h15.6M12 4c3 3.4 3 12.6 0 16M12 4c-2 2.3-2.7 7-2 11"/>`,
  sftp: `<path d="M3.5 13V6.5A1.5 1.5 0 0 1 5 5h4l2 2h8a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 19 19H8M10 15.5v-5M8 12.5l2-2 2 2M15 10.5v5M13 13.5l2 2 2-2"/>`,
  tunnel: `<path d="M3.5 17v-4a5 5 0 0 1 5-5h7a5 5 0 0 1 5 5v4M8 17v-3.5A1.5 1.5 0 0 1 9.500 12h5a1.500 1.500 0 0 1 1.500 1.500V17"/>`,
  sql: `<path d="M4.500 11V6.500C4.500 5.100 7.900 4 12 4s7.500 1.100 7.500 2.500v11c0 1.400-3.400 2.500-7.500 2.500-1.500 0-3-.200-4-.500M4.500 6.500C4.500 7.900 7.900 9 12 9s7.500-1.100 7.500-2.500M19.500 12c0 1.400-3.400 2.500-7.500 2.500-1 0-2-.100-2.900-.200"/>`,
  vpn: `<path d="M8 17.700A9 9 0 0 1 5.500 11.500V7L12 4.500 18.500 7v4.500c0 3.800-2.600 6.700-6.500 8M9.300 12l2 2 3.500-3.800"/>`,
};

export function kindSvg(k: ConnKind): string {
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
