// Leer la terminal para ayudar: preguntas de sí o no, errores con un siguiente
// paso claro y qué comandos merece la pena recordar. Sin interfaz ni red, para
// poder probarlo solo (tests/unit/ayuda.test.mjs).

/** Lo que contesta cada botón y cómo se enseña. */
export interface YesNo { yes: string; no: string }

const ASK_RE = /[[(]\s*(y|yes|s|si|sí)\s*\/\s*(n|no)\s*[\])]\s*[?:]?\s*$/i;

/**
 * La línea del cursor acaba en una pregunta de sí o no, como `[y/N]`. Con más de
 * dos respuestas («yes/no/[fingerprint]») no vale: esa hay que mirarla.
 */
export function yesNo(line: string): YesNo | null {
  const m = ASK_RE.exec(line.slice(-400));
  if (!m || !line.slice(0, line.length - m[0].length).trim()) return null;
  return { yes: m[1], no: m[2] };
}

export type KnownError = { kind: "disk" } | { kind: "sudo"; command: string };

/** Leer un archivo que habla de errores no es tener ese error. */
const READERS = /^(sudo\s+)?(cat|zcat|tail|head|less|more|grep|egrep|zgrep|awk|sed|journalctl|dmesg|vi|vim|nano|man|echo|history)\b/;
/** Con `sudo` delante no harían lo que parece: son de la propia shell o van partidos. */
const NO_SUDO = /^(sudo|su|cd|source|\.|export|alias|unset|ssh|scp|sftp|rsync|exit)\b|[|><;&`]|\$\(/;

/** El error conocido que ha dejado un comando, si hay algo claro que hacer. */
export function knownError(command: string, output: string[], user = ""): KnownError | null {
  const cmd = command.trim();
  if (!cmd || READERS.test(cmd)) return null;
  const last = output.slice(-40);
  if (last.some((l) => /^[\w./-]+: .*(no space left on device|no queda espacio en el dispositivo)\s*$/i.test(l))) return { kind: "disk" };
  if (user === "root" || NO_SUDO.test(cmd)) return null;
  const denied = last.some((l) => /^[\w./-]+: .*(permission denied|permiso denegado|operation not permitted|operaci[oó]n no permitida)\s*$/i.test(l) && !/publickey|try again/i.test(l));
  return denied ? { kind: "sudo", command: `sudo ${cmd}` } : null;
}

/** Nombre corto del comando: «sudo tar czf x» es «tar». */
export function commandName(command: string): string {
  const w = command.trim().split(/\s+/);
  while (w.length > 1 && (/^(sudo|nohup|time|nice|env)$/.test(w[0]) || /^\w+=/.test(w[0]))) w.shift();
  return (w[0] || "").split("/").pop()!.slice(0, 40);
}

const TRIVIAL = /^(cd\b.*|(ls|ll|la|pwd|clear|exit|logout|who|w|id|date|history|top|htop|su|bash)( -\w+)?|sudo (su|-i|-s|bash)( -)?)$/;

/** Los últimos comandos que ayudan a retomar el trabajo, el más nuevo primero. */
export function worthRecalling(cmds: string[], risky: (c: string) => unknown, max = 3): string[] {
  const out: string[] = [];
  for (const raw of cmds) {
    if (out.length === max) break;
    const c = raw.replace(/[\s;]+$/, "");
    if (c && !TRIVIAL.test(c) && !risky(c) && !out.includes(c)) out.push(c);
  }
  return out;
}

/** `cd` a una carpeta con comillas solo si hacen falta («~/» no puede ir entre ellas). */
export function cdTo(dir: string): string {
  const q = (x: string) => (/^[\w./@+:-]*$/.test(x) ? x : `'${x.replace(/'/g, "'\\''")}'`);
  return `cd ${dir.startsWith("~/") ? `~/${q(dir.slice(2))}` : q(dir)}`;
}

/** Servicios caídos, según `systemctl --failed --plain --no-legend`. */
export function failedUnits(out: string): string[] {
  return out.split("\n").map((l) => /^\W*([\w@.:\\-]+\.(?:service|mount|socket|timer))\s+\S+\s+failed\b/.exec(l.trim())?.[1] || "").filter(Boolean).slice(0, 3);
}

/** «${1:hueco}» → «hueco»: en la terminal no se puede saltar de uno a otro.
 *  Solo se quitan las barras de las llaves: `C:\Temp` se queda como está. */
export const plainHoles = (text: string) => text.replace(/\$\{\d+:?((?:[^{}\\]|\\.|\{\{[^}]*\}\})*)\}/g, (_m, x: string) => x.replace(/\\([{}])/g, "$1"));
