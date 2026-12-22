// Resaltado automático de la salida del terminal (1.5), al estilo MobaXterm
// (maqueta aprobada: drakode-terminal-oscuro.png):
//   títulos azul · etiquetas gris · puntos atenuados · IPs verde ·
//   errores y «desconectado» rojo · el comando escrito, amarillo.
// Solo toca texto sin colores propios: si el programa ya manda códigos ANSI
// (ls --color, vim, top…) o la terminal está en pantalla alternativa, se
// deja tal cual.

export interface Palette {
  prompt: string; title: string; label: string; dots: string; ip: string; error: string; command: string; value: string;
  // 2.1: partes del comando escrito (como fish / zsh-syntax-highlighting).
  cmd: string; sudo: string; opt: string; str: string; path: string; vars: string; op: string; num: string;
}

// 1.9: los mismos papeles con los colores de WebStorm (oscuro).
const DARK: Palette = {
  prompt: "67;69;74", title: "86;168;245", label: "122;126;133", dots: "67;69;74", ip: "106;171;115", error: "240;82;79", command: "229;192;123", value: "188;190;196",
  cmd: "95;184;101", sudo: "240;82;79", opt: "86;168;245", str: "229;160;90", path: "199;125;187", vars: "255;121;198", op: "229;192;123", num: "42;172;184",
};
const LIGHT: Palette = {
  prompt: "176;176;182", title: "10;95;204", label: "90;90;96", dots: "176;176;182", ip: "26;127;75", error: "196;48;43", command: "148;98;0", value: "29;29;31",
  cmd: "26;127;75", sudo: "196;43;28", opt: "10;95;204", str: "176;84;0", path: "138;63;168", vars: "190;24;93", op: "148;98;0", num: "11;114;133",
};

export function palette(dark: boolean, presenting = false): Palette {
  // Al presentar, el prompt se lee mejor de lejos.
  if (presenting) return dark ? { ...DARK, prompt: "150;155;164" } : { ...LIGHT, prompt: "104;108;116" };
  return dark ? DARK : LIGHT;
}

const fg = (rgb: string, bold = false) => `\x1b[${bold ? "1;" : ""}38;2;${rgb}m`;
const RESET = "\x1b[0m";

const ERROR_RE = /\b(error(es|s)?|fail(ed|ure)?|fallo|fall[óo]|denied|denegad[oa]s?|refused|rechazad[oa]s?|timed? ?out|tiempo de espera agotado|unreachable|inalcanzable|desconectad[oa]s?|disconnected|not found|no se encuentra|no encontrad[oa]|fatal|cr[íi]tic[oa]|critical|abort(ed)?|no route to host|permission denied)\b/i;
const IPV4_RE = /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}(?:\/\d{1,2}|:\d{1,5})?\b/g;
const IPV6_RE = /(?<![\w:])(?:[0-9a-f]{1,4}:){1,7}(?::?[0-9a-f]{1,4}){1,7}(?:%\w+)?(?![\w:])|(?<![\w:])::(?:[0-9a-f]{1,4}:?){1,7}(?![\w:])/gi;
// «   Dirección IPv4. . . . . . . . . : 192.168.1.15»
const LABEL_RE = /^(\s+)(\S.*?)((?:\s?\.){2,}\s*)(:)(\s*)(.*)$/;
// Título: línea sin sangría que termina en «:» (Adaptador de LAN…:).
const TITLE_RE = /^\S[^\x1b]{1,100}:\s*$/;
// Prompt habitual: PowerShell, usuario@equipo, MX-ONE…
const PROMPT_RE = /^(PS [^>\n]{1,200}> |\[[^\]\n]{1,100}\][$#] |\S{1,160}?[$#>%] )(\S.*)$/;

/** Colorea las IPs y palabras de error dentro de un trozo de línea. */
export function inline(text: string, p: Palette): string {
  if (!text || text.includes("\x1b")) return text;
  let out = text.replace(IPV4_RE, (m) => `${fg(p.ip, true)}${m}${RESET}`);
  out = out.replace(IPV6_RE, (m) => (/[a-f]/i.test(m) || m.includes("::") ? `${fg(p.ip, true)}${m}${RESET}` : m));
  return out;
}

/** Línea completa (desde el principio). */
export function colorLine(line: string, p: Palette): string {
  if (!line.trim() || line.includes("\x1b") || line.includes("\r")) return line;
  if (PROMPT_RE.test(line) && /^(PS |[\w.-]+@)/.test(line)) {
    // Prompt con comando ya escrito (p. ej. al pegar varias líneas).
    const m = line.match(PROMPT_RE)!;
    return `${fg(p.prompt)}${m[1]}${RESET}${colorCommand(m[2], p)}`;
  }
  const lm = line.match(LABEL_RE);
  if (lm) {
    const [, ind, label, dots, colon, sp, value] = lm;
    let v = value;
    if (value.trim()) {
      if (ERROR_RE.test(value)) v = `${fg(p.error, true)}${value}${RESET}`;
      else if (inline(value, p) !== value) v = inline(value, p);
      else v = `${fg(p.value, true)}${value}${RESET}`;
    }
    return `${ind}${fg(p.label)}${label}${RESET}${fg(p.dots)}${dots}${colon}${RESET}${sp}${v}`;
  }
  if (ERROR_RE.test(line)) return `${fg(p.error, true)}${line}${RESET}`;
  if (TITLE_RE.test(line)) return `${fg(p.title, true)}${line}${RESET}`;
  return inline(line, p);
}

/** Línea suelta entre dos en blanco (p. ej. «Configuración IP de Windows»). */
const LONE_TITLE_RE = /^[A-ZÁÉÍÓÚÑ][^=|<>{}\[\]]{2,70}[^.;,\s]$/;

/**
 * Procesa la salida por trozos. Si un trozo con varias líneas acaba a mitad
 * de una, ese final se guarda (`pending`) para colorearlo entero con el
 * siguiente trozo; quien llama lo suelta con `flush()` si no llega nada más
 * (el eco de lo que se escribe nunca espera: no lleva salto de línea).
 */
export class OutputHighlighter {
  private atLineStart = true;
  private prevBlank = true;
  pending = "";
  constructor(public palette: Palette) {}

  feed(input: string): string {
    const chunk = this.pending + input;
    this.pending = "";
    // Con secuencias de control complejas (pantalla completa, cursor) no se toca.
    if (/\x1b\[\?(1049|47|1047)[hl]|\x1b\[\d*;\d*H/.test(chunk)) {
      this.atLineStart = /\n$/.test(chunk);
      return chunk;
    }
    const parts = chunk.split(/(\r?\n)/);
    const last = parts[parts.length - 1];
    if (parts.length > 1 && last && this.atLineStartAfter(parts) && !last.includes("\x1b") && last.length < 400) {
      this.pending = last;
      parts[parts.length - 1] = "";
    }
    let out = "";
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i];
      if (i % 2 === 1) {
        out += seg;
        this.atLineStart = true;
        continue;
      }
      const complete = i < parts.length - 1;
      if (complete && this.atLineStart) {
        const nextBlank = i + 2 < parts.length - 1 ? !parts[i + 2].trim() : false;
        if (this.prevBlank && nextBlank && LONE_TITLE_RE.test(seg) && !seg.includes("\x1b")) out += `${fg(this.palette.title, true)}${seg}${RESET}`;
        else out += colorLine(seg, this.palette);
        this.prevBlank = !seg.trim();
      } else {
        out += inline(seg, this.palette);
        if (complete) this.prevBlank = false;
      }
      if (seg.length) this.atLineStart = false;
    }
    return out;
  }

  private atLineStartAfter(parts: string[]): boolean {
    return parts.length >= 3 || this.atLineStart;
  }

  /** Suelta lo guardado (coloreando solo IPs dentro). */
  flush(): string {
    const p = this.pending;
    this.pending = "";
    if (!p) return "";
    this.atLineStart = false;
    return inline(p, this.palette);
  }
}

const IP_WORD = new RegExp(`^${IPV4_RE.source}$`);
const ELEVATE = new Set(["sudo", "doas", "su", "pkexec", "runas"]);
const OPS = /^(\|\||&&|>>|2>&1|2>|&>|[|;&<>])/;

/**
 * 2.1: colorea el comando por partes sin cambiar su longitud visible:
 * comando, sudo, opciones, textos entre comillas, rutas, $VARIABLES,
 * operadores (| > && ;), números e IP.
 */
export function colorCommand(cmd: string, p: Palette): string {
  let out = "";
  let i = 0;
  let expectCmd = true;
  const paint = (rgb: string, t: string, bold = false) => `${fg(rgb, bold)}${t}${RESET}`;
  while (i < cmd.length) {
    const rest = cmd.slice(i);
    const ws = rest.match(/^\s+/);
    if (ws) { out += ws[0]; i += ws[0].length; continue; }
    const op = rest.match(OPS);
    if (op) {
      out += paint(p.op, op[0], true);
      i += op[0].length;
      if (/^(\|\||&&|[|;&])$/.test(op[0])) expectCmd = true;
      continue;
    }
    const q = rest[0];
    if (q === '"' || q === "'") {
      const end = rest.indexOf(q, 1);
      const t = end < 0 ? rest : rest.slice(0, end + 1);
      out += paint(p.str, t);
      i += t.length;
      expectCmd = false;
      continue;
    }
    const w = rest.match(/^[^\s|;&<>"']+/)![0];
    i += w.length;
    if (expectCmd && /^\w+=/.test(w)) { out += paint(p.vars, w); continue; }
    if (expectCmd) {
      if (ELEVATE.has(w)) { out += paint(p.sudo, w, true); continue; }
      out += paint(p.cmd, w, true);
      expectCmd = false;
      continue;
    }
    if (/^--?[\w-]/.test(w)) out += paint(p.opt, w);
    else if (/^\$/.test(w)) out += paint(p.vars, w);
    else if (IP_WORD.test(w)) out += paint(p.ip, w, true);
    else if (/^[~./]|\//.test(w)) out += paint(p.path, w);
    else if (/^\d+$/.test(w)) out += paint(p.num, w);
    else out += w;
  }
  return out;
}

/** Prompt + comando de la línea donde está el cursor, si se reconoce. */
export function splitPrompt(line: string): { prompt: string; command: string } | null {
  const m = line.replace(/\s+$/, "").match(PROMPT_RE);
  if (!m || m[1].length > 160) return null;
  return { prompt: m[1], command: m[2] };
}

/** Paginación de MX-ONE y otros equipos: «--More--», «Press any key…». */
export const MORE_RE = /(--\s*more\s*--|<\s*more\s*>|\(more\)|--\s*m[áa]s\s*--|press any key to continue|pulse una tecla para continuar)[^\n]*$/i;
