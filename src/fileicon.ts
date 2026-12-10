// 1.9: iconos de archivo y carpeta al estilo JetBrains (WebStorm): una hoja con
// una insignia de color según el tipo, y una carpeta de verdad (no una casilla).
// También el icono del tipo de equipo de una conexión (centralita, Linux…).
import type { Conn } from "./api";
import { h } from "./util";

type Kind = [label: string, color: string];

const KINDS: Record<string, Kind> = {
  js: ["JS", "#e8c15d"], mjs: ["JS", "#e8c15d"], cjs: ["JS", "#e8c15d"], jsx: ["JSX", "#e8c15d"],
  ts: ["TS", "#4d9ef0"], tsx: ["TSX", "#4d9ef0"],
  html: ["<>", "#e8875b"], htm: ["<>", "#e8875b"], xml: ["<>", "#e8875b"], xsd: ["<>", "#e8875b"], svg: ["<>", "#d97ad6"],
  css: ["#", "#6c9ef8"], scss: ["#", "#d97ad6"], less: ["#", "#6c9ef8"],
  json: ["{}", "#c39af0"], jsonc: ["{}", "#c39af0"], webmanifest: ["{}", "#c39af0"], yaml: ["Y", "#e07070"], yml: ["Y", "#e07070"], toml: ["T", "#a8a8a8"],
  md: ["M↓", "#5fb8d6"], markdown: ["M↓", "#5fb8d6"],
  py: ["PY", "#4d9ef0"], rs: ["RS", "#e8875b"], go: ["GO", "#5fc2d6"], java: ["J", "#e8875b"], php: ["PHP", "#9d8cf0"], rb: ["RB", "#e07070"], c: ["C", "#6c9ef8"], h: ["H", "#a8a8a8"], cpp: ["C+", "#6c9ef8"], cs: ["C#", "#9d8cf0"],
  sh: ["$", "#6aab73"], bash: ["$", "#6aab73"], zsh: ["$", "#6aab73"], ps1: ["PS", "#4d9ef0"], psm1: ["PS", "#4d9ef0"], bat: ["⚙", "#a8a8a8"], cmd: ["⚙", "#a8a8a8"],
  sql: ["SQL", "#e8c15d"], csv: ["▦", "#6aab73"], tsv: ["▦", "#6aab73"], xlsx: ["▦", "#3fa35c"], xls: ["▦", "#3fa35c"], ods: ["▦", "#3fa35c"],
  doc: ["W", "#4d7ff0"], docx: ["W", "#4d7ff0"], odt: ["W", "#4d7ff0"], ppt: ["P", "#e8875b"], pptx: ["P", "#e8875b"], pdf: ["PDF", "#e05a5a"],
  log: ["≡", "#8c9099"], txt: ["≡", "#8c9099"], out: ["≡", "#8c9099"], trc: ["≡", "#8c9099"], cap: ["≡", "#8c9099"],
  conf: ["⚙", "#8c9099"], cfg: ["⚙", "#8c9099"], ini: ["⚙", "#8c9099"], env: ["⚙", "#8c9099"], properties: ["⚙", "#8c9099"], gitignore: ["⊘", "#8c9099"],
  zip: ["ZIP", "#c8a064"], gz: ["GZ", "#c8a064"], tgz: ["GZ", "#c8a064"], tar: ["TAR", "#c8a064"], "7z": ["7Z", "#c8a064"], rar: ["RAR", "#c8a064"], bz2: ["BZ", "#c8a064"], xz: ["XZ", "#c8a064"],
  png: ["▲", "#c39af0"], jpg: ["▲", "#c39af0"], jpeg: ["▲", "#c39af0"], gif: ["▲", "#c39af0"], bmp: ["▲", "#c39af0"], webp: ["▲", "#c39af0"], ico: ["▲", "#c39af0"],
  exe: ["EXE", "#a8a8a8"], msi: ["MSI", "#a8a8a8"], dll: ["DLL", "#a8a8a8"], jar: ["JAR", "#e8875b"],
  pcap: ["PCP", "#5fc2d6"], pcapng: ["PCP", "#5fc2d6"], key: ["🔑", "#e8c15d"], pem: ["🔑", "#e8c15d"], crt: ["🔑", "#e8c15d"], cer: ["🔑", "#e8c15d"], ppk: ["🔑", "#e8c15d"],
  rdp: ["RDP", "#4d9ef0"], gs: ["GS", "#6aab73"], vue: ["V", "#6aab73"],
};

function extOf(name: string): string {
  const base = name.split(/[\\/]/).pop() || name;
  if (/^\.[^.]+$/.test(base)) return base.slice(1).toLowerCase();
  const m = /\.([^.]+)$/.exec(base);
  return m ? m[1].toLowerCase() : "";
}

/** Insignia y color del tipo de un archivo (por la extensión). */
export function fileKind(name: string): Kind {
  return KINDS[extOf(name)] || ["", "#8c9099"];
}


/** Icono de 16 px de un archivo: hoja con insignia de color. */
export function fileIcon(name: string): HTMLElement {
  const [label, color] = fileKind(name);
  const el = h("span.ficon", { "aria-hidden": "true" });
  el.innerHTML = `<svg viewBox="0 0 16 16" width="16" height="16"><path d="M3.5 1.5h6.2l2.8 2.8v10.2h-9z" fill="none" stroke="currentColor" stroke-width="1" stroke-linejoin="round"/><path d="M9.5 1.5v3h3" fill="none" stroke="currentColor" stroke-width="1"/>${label ? "" : `<path d="M5.5 8h5M5.5 10h5M5.5 12h3.5" stroke="currentColor" stroke-width="1"/>`}</svg>`;
  if (label) {
    const b = document.createElement("b");
    b.textContent = label;
    b.style.background = color;
    if (label.length >= 3) b.classList.add("wide");
    el.appendChild(b);
  }
  return el;
}

/** Icono de carpeta (abierta o cerrada). */
export function folderIcon(open = false): HTMLElement {
  const el = h(`span.foicon${open ? ".open" : ""}`, { "aria-hidden": "true" });
  el.innerHTML = open
    ? `<svg viewBox="0 0 16 16" width="16" height="16"><path d="M1.5 4a1 1 0 0 1 1-1h3.4l1.4 1.5h5.7a1 1 0 0 1 1 1V6H4.3a1 1 0 0 0-.95.7L1.5 12.5z"/><path d="M3.4 6.5h11.1l-1.9 6H1.6z"/></svg>`
    : `<svg viewBox="0 0 16 16" width="16" height="16"><path d="M1.5 4a1 1 0 0 1 1-1h3.4l1.4 1.5h6.2a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z"/></svg>`;
  return el;
}

/** Svg suelto (para las pestañas, que pintan un svg con su color). */
export function fileIconSvg(name: string): string {
  return fileIcon(name).outerHTML;
}

// ---------- tipo de equipo ----------

export type DeviceType = "pbx" | "mitel" | "linux" | "windows" | "network" | "web" | "";

const RULES: [DeviceType, RegExp][] = [
  ["pbx", /\b(mx-?one|mxone|centralita|pbx|ipbx|aastra|innovaphone|mivoice|mivb|mgu|lim\d*|sbc|ascotel|alcatel|oxe|asterisk|3cx|avaya|cucm)\b/i],
  ["mitel", /\b(micc|micollab|micam|inattend|mitel|oas\d*|mivcc|cmg|dect|ivr)\b/i],
  ["network", /\b(router|gl\.?inet|glinet|fortigate|forti|firewall|fw|switch|sw\d*|mikrotik|cisco|ubiquiti|unifi|meraki|pfsense|opnsense|sonicwall|vpn|ap\d*|wifi|aruba|hp\s?procurve)\b/i],
  ["linux", /\b(linux|ubuntu|debian|centos|rhel|red ?hat|suse|sles|rocky|alma|raspberry|raspi|pi|proxmox|esxi|vmware|nas|synology|qnap|grafana|zabbix|elastic|docker)\b/i],
  ["windows", /\b(windows|win\d*|w365|windows ?365|server ?20\d\d|srv|ad|dc\d*|sql|iis|exchange|escritorio)\b/i],
];

/** Qué tipo de equipo parece una conexión (por su nombre, notas y tipo). */
export function deviceType(c: Conn): DeviceType {
  if (c.kind === "mxone") return "pbx";
  if (c.kind === "micollab" || c.kind === "micc") return "mitel";
  const text = `${c.name} ${c.notes || ""}`;
  for (const [t, re] of RULES) if (re.test(text)) return t;
  const p = c.protocol || "ssh";
  if (p === "rdp") return "windows";
  if (p === "web") return "web";
  return "";
}

const DEV_SVG: Record<Exclude<DeviceType, "">, string> = {
  // centralita: teléfono
  pbx: `<path d="M5 4h3l1.5 4-2 1.3a10 10 0 0 0 4.2 4.2l1.3-2 4 1.5v3a2 2 0 0 1-2 2A15 15 0 0 1 3 6a2 2 0 0 1 2-2z"/>`,
  // aplicaciones Mitel: auriculares
  mitel: `<path d="M4 14v-2a8 8 0 0 1 16 0v2"/><rect x="3" y="14" width="4" height="6" rx="1.5"/><rect x="17" y="14" width="4" height="6" rx="1.5"/><path d="M20 20a4 4 0 0 1-4 2h-2"/>`,
  // Linux: pingüino simplificado (servidor con terminal)
  linux: `<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="m7 9 3 3-3 3M12.5 15h4.5"/>`,
  // Windows: ventana con 4 cuadros
  windows: `<path d="M3 5.5 10.5 4.5v7H3zM12 4.3 21 3v8.5h-9zM3 13h7.5v7L3 19zM12 13h9v8l-9-1.3z"/>`,
  // red: router con antenas
  network: `<rect x="3" y="12" width="18" height="7" rx="2"/><path d="M7 15.5h.01M10.5 15.5h.01M8 12 6 6M16 12l2-6"/>`,
  web: `<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>`,
};

/** Svg del tipo de equipo (vacío si no se sabe). */
export function deviceSvg(t: DeviceType): string {
  if (!t) return "";
  return `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${DEV_SVG[t]}</svg>`;
}

export const DEVICE_LABEL: Record<DeviceType, string> = {
  pbx: "Centralita", mitel: "Aplicación Mitel", linux: "Linux / servidor", windows: "Windows", network: "Red (router, firewall…)", web: "Web", "": "",
};

