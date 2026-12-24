// 2.5: lo que hace falta para la VPN de un cliente, sacado del texto de
// 【ACCESO】 (que cada uno escribe a su manera): puerta de enlace, puerto y pasos.

export interface VpnInfo { host: string; port: string; steps: string[] }

const HOST = /(?:^|[\s:(<=/])((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}|\d{1,3}(?:\.\d{1,3}){3})(?::(\d{2,5}))?(?![\w@.-]*@)/i;
const NOT_HOST = /\.(exe|msi|pdf|txt|docx?|xlsx?|zip|png|jpe?g|conf|ovpn)$/i;

export function parseVpn(text: string): VpnInfo {
  const lines = text.split(/\r?\n/).map((l) => l.trim().replace(/^[-•*·]\s*/, "").replace(/^\d+[.)]\s+/, "")).filter((l) => l && !/^[-─━=_\s]+$/.test(l));
  const found = lines.map((l, i) => {
    const m = HOST.exec(l);
    return m && !NOT_HOST.test(m[1]) ? { i, host: m[1], port: m[2] || "", vpn: /vpn|puerta|gateway|enlace|forti|ssl|remot/i.test(`${lines[i - 1] || ""} ${l}`) } : null;
  }).filter((x) => !!x);
  const gate = found.find((f) => f.vpn) || found[0];
  let port = gate?.port || "";
  const used = new Set<number>();
  if (gate) {
    // La línea que solo dice la dirección ya sale arriba; las que cuentan algo más se quedan.
    const rest = lines[gate.i].replace(/https?:\/\//i, "").replace(gate.host, "").replace(`:${gate.port}`, "").replace(/puerta de enlace|servidor|gateway|direcci[oó]n|remoto|host|vpn|ip|url/gi, "").replace(/[^\p{L}\p{N}]/gu, "");
    if (!rest) used.add(gate.i);
  }
  lines.forEach((l, i) => {
    const m = /^puerto\D{0,4}(\d{2,5})$/i.exec(l);
    if (!m) return;
    if (gate && !port) port = m[1];
    if (port === m[1]) used.add(i);
  });
  return { host: gate?.host || "", port, steps: lines.filter((_, i) => !used.has(i)) };
}

/** «FORTICLIENT - ANA» → «ANA»: el usuario va al final del nombre de la entrada. */
export const userOf = (short: string) => {
  const p = short.split(/\s+[-–—]\s+/);
  return p.length > 1 ? p[p.length - 1].trim() : "";
};
