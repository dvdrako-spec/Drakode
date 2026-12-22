// 2.3: entender lo que se pega al añadir una conexión: IP, usuario@ip, una
// orden ssh o mstsc, una dirección web o unas líneas sueltas («IP: … Usuario: …»).
// El nombre de una entrada de Bitwarden («CLIENTE\SEDE > …») lo lee bwparse.rs.
export interface Parsed {
  protocol?: "ssh" | "rdp" | "web";
  host?: string;
  port?: number;
  user?: string;
  url?: string;
}

const IP = /\b(?:\d{1,3}\.){3}\d{1,3}\b/;
const WEB_PORTS = new Set([80, 443, 8080, 8443, 4443, 9443]);

export function isBwName(text: string): boolean {
  return /^[^>\n]*\S\s*>\s*\S/.test(text.trim()) && !/^https?:/i.test(text.trim());
}

function validHost(h: string): boolean {
  if (/^[\d.]+$/.test(h)) return /^(\d{1,3}\.){3}\d{1,3}$/.test(h) && h.split(".").every((n) => Number(n) < 256);
  return /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/i.test(h);
}
function port(p: string | undefined): number | undefined {
  const n = Number(p);
  return n > 0 && n < 65536 ? n : undefined;
}
function byPort(p: number | undefined): Parsed["protocol"] {
  return p === 3389 ? "rdp" : p && WEB_PORTS.has(p) ? "web" : p === 22 ? "ssh" : undefined;
}
function webUrl(host: string, p: number): string {
  return `${p === 80 || p === 8080 ? "http" : "https"}://${host}${p === 80 || p === 443 ? "" : ":" + p}`;
}

export function parsePasted(text: string): Parsed | null {
  const t = text.trim();
  if (!t) return null;
  const web = /\bhttps?:\/\/[^\s<>"']+/i.exec(t);
  if (web && !/\s/.test(t)) {
    try {
      const u = new URL(web[0]);
      // «https://usuario:clave@equipo»: el usuario sirve; la contraseña se descarta.
      const user = u.username ? decodeURIComponent(u.username) : undefined;
      const clean = user || u.password ? web[0].replace(/\/\/[^/@]*@/, "//") : web[0];
      return { protocol: "web", url: clean, ...(user ? { user } : {}), host: u.hostname, port: port(u.port) || (u.protocol === "http:" ? 80 : 443) };
    } catch {
      return null;
    }
  }
  const mst = /\bmstsc\b.*?\/v:([^\s:]+)(?::(\d+))?/i.exec(t);
  if (mst && validHost(mst[1])) return { protocol: "rdp", host: mst[1], port: port(mst[2]) || 3389 };
  const cmd = /^ssh\s+(.+)$/i.exec(t);
  if (cmd) {
    const args = cmd[1].split(/\s+/);
    const out: Parsed = { protocol: "ssh", port: 22 };
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (/^-p\d+$/.test(a)) out.port = port(a.slice(2)) || 22;
      else if (a === "-p") out.port = port(args[++i]) || 22;
      else if (a === "-l") out.user = args[++i];
      else if (/^-[bcDEeFIiJLmOoQRSWw]$/.test(a)) i++;
      else if (!a.startsWith("-") && !out.host) {
        const at = a.lastIndexOf("@");
        if (at > 0) out.user = a.slice(0, at);
        out.host = a.slice(at + 1);
      }
    }
    return out.host && validHost(out.host) ? out : null;
  }
  const one = /^(?:(ssh|sftp|rdp):\/\/)?(?:([^\s@]+)@)?([^\s@:/]+)(?::(\d{1,5}))?\/?$/i.exec(t);
  if (one && validHost(one[3]) && (one[1] || one[2] || one[4] || one[3].includes("."))) {
    const p = port(one[4]);
    const scheme = (one[1] || "").toLowerCase();
    const protocol = scheme === "rdp" ? "rdp" : scheme ? "ssh" : byPort(p);
    const out: Parsed = { protocol, host: one[3], port: p, user: one[2] };
    if (protocol === "web") out.url = webUrl(one[3], p!);
    return out;
  }
  // Líneas sueltas: la primera dirección y lo que siga a «Usuario:». Nunca la contraseña.
  const ip = IP.exec(t);
  if (!ip && !web) return null;
  const user = /\b(?:usuario|user|login)\s*[:=]\s*(\S+)/i.exec(t)?.[1];
  if (web) return { ...parsePasted(web[0].replace(/[),.;]+$/, "")), ...(user ? { user } : {}) };
  if (!validHost(ip![0])) return null;
  const p = port(/^:(\d{1,5})\b/.exec(t.slice(ip!.index + ip![0].length))?.[1]) || port(/\b(?:puerto|port)\s*[:=]?\s*(\d{1,5})/i.exec(t)?.[1]);
  const protocol = /\brdp\b|escritorio remoto/i.test(t) ? "rdp" : /\bssh\b/i.test(t) ? "ssh" : byPort(p);
  return { protocol, host: ip![0], port: p, user, ...(protocol === "web" && p ? { url: webUrl(ip![0], p) } : {}) };
}

/** «10.1.1.1:2222» → equipo y puerto (para corregir la IP en la ficha). */
export function hostPort(text: string): { host: string; port?: number } | null {
  const m = /^([^\s:/@]+)(?::(\d{1,5}))?$/.exec(text.trim());
  return m && validHost(m[1]) && (!m[2] || port(m[2])) ? { host: m[1], port: port(m[2]) } : null;
}
