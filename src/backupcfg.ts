// Copia de configuración por equipo (1.4): qué se baja de cada tipo de
// equipo, y la acción de un clic que lo guarda con fecha por cliente.
import { api, BackupReport, Conn } from "./api";
import { app } from "./app";
import { settings } from "./settings";
import { ask, toast } from "./ui";
import { errMsg, fmtSize } from "./util";

export interface BackupCfg { paths: string[]; commands: string[] }

/** Listas de partida. Se cambian en Ajustes › Conexiones; las rutas que no existen solo se apuntan. */
export const DEFAULT_BACKUP: Record<Conn["kind"], BackupCfg> = {
  generic: {
    paths: ["/etc/hosts", "/etc/resolv.conf", "/etc/fstab", "/etc/ssh/sshd_config", "/etc/crontab"],
    commands: ["uname -a", "ip addr", "ip route", "df -h"],
  },
  mxone: {
    paths: ["/etc/hosts", "/etc/resolv.conf", "/etc/ntp.conf", "/etc/sysconfig/network", "/etc/opt/eri_sn"],
    commands: ["uname -a", "ip addr", "ip route", "df -h"],
  },
  micollab: {
    paths: ["/etc/hosts", "/etc/resolv.conf", "/etc/sysconfig/network"],
    commands: ["uname -a", "ip addr", "df -h"],
  },
  micc: { paths: [], commands: [] },
};

export function backupCfg(kind: Conn["kind"]): BackupCfg {
  return settings.backupByKind?.[kind] || DEFAULT_BACKUP[kind] || DEFAULT_BACKUP.generic;
}

async function runOne(c: Conn): Promise<BackupReport | null> {
  if (!(await app.remote.ensureConnected(c.id))) return null;
  const cfg = backupCfg(c.kind);
  return api.configBackup({ connId: c.id, baseDir: settings.backupDir || "", client: c.group || "", host: c.name, paths: cfg.paths, commands: cfg.commands });
}

function describe(r: BackupReport): string {
  const parts = [`${r.files} ${r.files === 1 ? "archivo" : "archivos"} (${fmtSize(r.bytes)})`];
  if (r.commands) parts.push(`${r.commands} ${r.commands === 1 ? "comando" : "comandos"}`);
  let t = parts.join(" y ");
  if (r.missing.length) t += `\nNo existen: ${r.missing.join(", ")}`;
  if (r.errors.length) t += `\nFaltan cosas por copiar: ${r.errors.slice(0, 4).join(" · ")}${r.errors.length > 4 ? ` · y ${r.errors.length - 4} más (ver resumen.txt)` : ""}`;
  return t;
}

async function offerOpen(title: string, text: string, dir: string) {
  const open = await ask(title, text, [{ label: "Cerrar", value: false }, { label: "Abrir la carpeta", value: true, primary: true }], false);
  if (open) api.openWithSystem(dir).catch(() => toast(dir));
}

/** Un clic: baja los archivos clave del equipo a <copias>\<cliente>\<equipo>\<fecha>. */
export async function configBackup(c: Conn) {
  toast(`Copiando la configuración de ${c.name}…`);
  try {
    const r = await runOne(c);
    if (!r) return;
    await offerOpen(r.complete ? `Copia de ${c.name} hecha` : `Copia de ${c.name} INCOMPLETA`, `${describe(r)}\n\nEn ${r.dir}`, r.dir);
  } catch (e) {
    toast(errMsg(e), "error", 8000);
  }
}

/** Copia de todos los equipos SSH de una carpeta del árbol, uno tras otro. */
export async function configBackupAll(conns: Conn[]) {
  const ssh = conns.filter((c) => (c.protocol || "ssh") === "ssh");
  if (!ssh.length) return toast("No hay conexiones SSH en esta carpeta");
  const lines: string[] = [];
  let last = "";
  for (const c of ssh) {
    toast(`Copiando ${c.name} (${lines.length + 1} de ${ssh.length})…`);
    try {
      const r = await runOne(c);
      if (!r) {
        lines.push(`✗ ${c.name}: no se conectó`);
        continue;
      }
      last = r.dir;
      lines.push(`${r.complete ? "✓" : "⚠"} ${c.name}: ${r.complete ? "" : "INCOMPLETA, "}${describe(r).split("\n")[0]}${r.missing.length || r.errors.length ? " (con avisos, ver resumen.txt)" : ""}`);
    } catch (e) {
      lines.push(`✗ ${c.name}: ${errMsg(e)}`);
    }
  }
  // La carpeta del cliente (dos niveles por encima de la copia: cliente\equipo\fecha).
  const clientDir = last ? last.replace(/[\\/][^\\/]+[\\/][^\\/]+$/, "") : "";
  if (clientDir) await offerOpen("Copias terminadas", lines.join("\n"), clientDir);
  else toast(lines.join("\n"), "error", 9000);
}
