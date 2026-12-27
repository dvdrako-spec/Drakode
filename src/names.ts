// 1.9: nombres en formato título («AGUINAGA MERCEDES» → «Aguinaga Mercedes»),
// respetando siglas y marcas (MX-ONE, MiCC, GL.iNet…). Solo se cambia cómo se
// ven: el nombre guardado (y el de Bitwarden) sigue igual.
import { settings } from "./settings";

/** Palabras que se escriben siempre así (clave en mayúsculas). */
const FIXED: Record<string, string> = {
  "MX-ONE": "MX-ONE", MXONE: "MX-ONE", MICC: "MiCC", MICAM: "MiCAM", MICOLLAB: "MiCollab", MIVOICE: "MiVoice", MIVB: "MiVB",
  INATTEND: "InAttend", "GL.INET": "GL.iNet", GLINET: "GL.iNet", AASTRA: "Aastra", MITEL: "Mitel", INNOVAPHONE: "Innovaphone",
  IPBX: "IPBX", PBX: "PBX", SBC: "SBC", SIP: "SIP", MGU: "MGU", LIM: "LIM", OAS: "OAS", CMG: "CMG", DECT: "DECT", IVR: "IVR", ACD: "ACD",
  SSH: "SSH", MV: "MV", VM: "VM", RDP: "RDP", HTTP: "HTTP", HTTPS: "HTTPS", URL: "URL", VPN: "VPN", SQL: "SQL", FTP: "FTP", SFTP: "SFTP", DNS: "DNS", DHCP: "DHCP",
  NTP: "NTP", LDAP: "LDAP", AD: "AD", DC: "DC", NAS: "NAS", SAN: "SAN", UPS: "UPS", SAI: "SAI", CPD: "CPD", CCTV: "CCTV", IP: "IP", PC: "PC",
  TI: "TI", IT: "IT", API: "API", ESXI: "ESXi", VMWARE: "VMware", IDRAC: "iDRAC", ILO: "iLO", FORTIGATE: "FortiGate", FORTICLIENT: "FortiClient",
  BCN: "BCN", EKT: "EKT", DFB: "DFB", DFG: "DFG", HSJDD: "HSJDD", WAN: "WAN", LAN: "LAN", WIFI: "WiFi", "WI-FI": "Wi-Fi", PDF: "PDF",
  "W365": "W365", EXE: "EXE",
};

/** Palabras cortas que van en minúscula (salvo al principio). */
const SMALL = new Set(["de", "del", "la", "las", "el", "los", "y", "e", "o", "u", "a", "al", "en", "por", "con", "para", "i", "d'", "l'", "da", "do", "dos", "das"]);

let keepCache = "";
let keepSet = new Map<string, string>();

function userKeep(): Map<string, string> {
  const raw = settings.titleCaseKeep || "";
  if (raw !== keepCache) {
    keepCache = raw;
    keepSet = new Map(raw.split(/[,;\n]/).map((x) => x.trim()).filter(Boolean).map((x) => [x.toUpperCase(), x]));
  }
  return keepSet;
}

function word(w: string, first: boolean, last = false): string {
  if (!w) return w;
  const up = w.toUpperCase();
  const keep = userKeep().get(up) || FIXED[up];
  if (keep) return keep;
  // Solo se tocan las palabras escritas todo en mayúsculas.
  if (w !== up || !/[A-ZÁÉÍÓÚÑÇÜ]/.test(w)) return w;
  // Con números, puntos o guiones bajos (OAS1, H12O, CPD_EKT, 10.1.2.3): tal cual.
  if (/[0-9_.@:\\/]/.test(w)) return w;
  // Con guion: cada parte por separado (VITORIA-GASTEIZ → Vitoria-Gasteiz).
  if (w.includes("-")) return w.split("-").map((p, i) => word(p, first && i === 0)).join("-");
  const low = w.toLocaleLowerCase("es");
  // Una letra suelta al final es un nombre: «SEDE A» es «Sede A».
  if (!first && SMALL.has(low) && !(last && w.length === 1)) return low;
  // L'HOSPITALET → L'Hospitalet
  const ap = /^([a-zà-ÿ]')(.+)$/i.exec(low);
  if (ap) return ap[1].toLocaleUpperCase("es") + ap[2].charAt(0).toLocaleUpperCase("es") + ap[2].slice(1);
  return low.charAt(0).toLocaleUpperCase("es") + low.slice(1);
}

/** El nombre tal y como se enseña (formato título si está activado en Ajustes). */
export function displayName(name: string): string {
  if (!settings.titleCase || !name) return name;
  let first = true;
  return name.replace(/[^\s()[\]«»"\\>›]+/g, (w, at: number) => {
    const r = word(w, first, /^\s*([)>›\]]|$)/.test(name.slice(at + w.length)));
    first = /[-–>]$/.test(w) || w === "-" || w === ">" || w === "›";
    return r;
  });
}
