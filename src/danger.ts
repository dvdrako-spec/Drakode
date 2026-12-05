// Protección en producción (1.4): en las conexiones marcadas como «en
// producción», la terminal pide confirmación antes de mandar un comando que
// coincida con alguno de estos patrones (reboot, rm, kill…). La lista se
// cambia en Ajustes › Conexiones (una expresión regular por línea).
import { settings } from "./settings";

export const DEFAULT_DANGEROUS = [
  String.raw`\b(reboot|shutdown|halt|poweroff)\b`,
  String.raw`\binit\s+[06]\b`,
  String.raw`\brm\s`,
  String.raw`\b(mkfs(\.\w+)?|fdisk|parted|wipefs)\b`,
  String.raw`\bdd\s.*\bof=`,
  String.raw`\b(kill|pkill|killall)\b`,
  String.raw`\bsystemctl\s+(stop|restart|disable|mask|isolate|reboot|poweroff|halt)\b`,
  String.raw`\bservice\s+\S+\s+(stop|restart)\b`,
  String.raw`\b(truncate|shred)\b`,
  String.raw`>\s*/(etc|boot|opt|usr)/`,
  String.raw`\bchmod\s+-R\b|\bchown\s+-R\b`,
];

function patterns(): RegExp[] {
  const src = settings.dangerousCommands?.trim() ? settings.dangerousCommands.split("\n") : DEFAULT_DANGEROUS;
  const out: RegExp[] = [];
  for (const p of src.map((x) => x.trim()).filter((x) => x && !x.startsWith("#"))) {
    try {
      out.push(new RegExp(p, "i"));
    } catch {
      // Una línea mal escrita no desactiva las demás.
    }
  }
  return out;
}

/** El patrón que hace peligroso el comando, o null si no lo es. */
export function dangerous(command: string): string | null {
  const c = command.trim();
  if (!c) return null;
  for (const re of patterns()) if (re.test(c)) return re.source;
  return null;
}

/** Quita la petición del sistema («usuario@equipo:~$ ») de la línea de la terminal. */
export function stripPrompt(line: string): string {
  const m = /^[^\n]{0,120}?[$#>%]\s(.*)$/.exec(line);
  return (m ? m[1] : line).trim();
}
