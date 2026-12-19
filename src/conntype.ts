// 2.2: un icono por tipo de conexión (no por modelo de equipo): SSH·Linux,
// RDP·Windows, Web, SFTP, Túnel y VPN. Baldosa de color con el símbolo oscuro,
// igual en el árbol, las pestañas, Ctrl K, la ficha y la página del cliente.
import type { Conn } from "./api";
import { h } from "./util";

export type ConnKind = "ssh" | "rdp" | "web" | "sftp" | "tunnel" | "vpn";

export const KIND_LABEL: Record<ConnKind, string> = {
  ssh: "SSH · Linux", rdp: "RDP · Windows", web: "Web", sftp: "SFTP · Archivos", tunnel: "Túnel", vpn: "VPN",
};

const WEB_PORTS = new Set([80, 443, 8080, 8443, 4443, 9443]);

/** Por el protocolo de la conexión (sufijo de Bitwarden); si falta, por el puerto. */
export function connKind(c: Conn): ConnKind {
  const p = (c.protocol || "").toLowerCase();
  if (p === "rdp") return "rdp";
  if (p === "web") return "web";
  if (p === "cred") return "vpn";
  if (p === "ssh") return "ssh";
  const port = Number(c.port) || 0;
  if (port === 3389) return "rdp";
  if (WEB_PORTS.has(port) || /^https?:/i.test(c.url || "")) return "web";
  return "ssh";
}

const SVG: Record<ConnKind, string> = {
  ssh: `<path d="m6 8 4 4-4 4M12.5 16.5H18"/>`,
  rdp: `<path d="M5 5h6.2v6.2H5zM12.8 5H19v6.2h-6.2zM5 12.8h6.2V19H5zM12.8 12.8H19V19h-6.2z" fill="currentColor" stroke="none"/>`,
  web: `<circle cx="12" cy="12" r="7.5"/><path d="M4.5 12h15M12 4.5c2.4 2.2 2.4 12.8 0 15M12 4.5c-2.4 2.2-2.4 12.8 0 15"/>`,
  sftp: `<path d="M8.5 18V6M5.5 9l3-3 3 3M15.5 6v12M12.5 15l3 3 3-3"/>`,
  tunnel: `<path d="M5 12h14M8.5 8.5 5 12l3.5 3.5M15.5 8.5 19 12l-3.5 3.5"/>`,
  vpn: `<path d="M12 4.5 18.5 7v4.6c0 3.9-2.7 6.7-6.5 7.9-3.8-1.2-6.5-4-6.5-7.9V7z"/><path d="m9.3 12 2 2 3.6-3.8"/>`,
};

export function kindSvg(k: ConnKind): string {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${SVG[k]}</svg>`;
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
