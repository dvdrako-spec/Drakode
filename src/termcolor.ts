// Resaltado automático de la salida del terminal (1.5), al estilo MobaXterm
// (maqueta aprobada: drakode-terminal-oscuro.png):
//   títulos azul · etiquetas gris · puntos atenuados · IPs verde ·
//   errores y «desconectado» rojo · el comando escrito, amarillo.
// Solo toca texto sin colores propios: si el programa ya manda códigos ANSI
// (ls --color, vim, top…) o la terminal está en pantalla alternativa, se
// deja tal cual.

export interface Palette { title: string; label: string; dots: string; ip: string; error: string; warn: string; ok: string; command: string; value: string }

// 2.0: paleta Zed / Apple de alto contraste para MX-ONE y Linux.
const DARK: Palette = { title: "96;165;250", label: "139;148;167", dots: "75;85;105", ip: "52;211;153", error: "248;113;113", warn: "251;191;36", ok: "52;211;153", command: "251;191;36", value: "227;230;237" };
const LIGHT: Palette = { title: "0;102;220", label: "90;96;110", dots: "160;166;178", ip: "5;150;105", error: "217;48;37", warn: "180;83;9", ok: "5;150;105", command: "161;98;7", value: "29;29;31" };

export function palette(dark: boolean): Palette {
  return dark ? DARK : LIGHT;
}

const fg = (rgb: string, bold = false) => `\x1b[${bold ? "1;" : ""}38;2;${rgb}m`;
const RESET = "\x1b[0m";

const ERROR_RE = /\b(error(es|s)?|fail(ed|ure)?|fallo|fall[óo]|denied|denegad[oa]s?|refused|rechazad[oa]s?|timed? ?out|tiempo de espera agotado|unreachable|inalcanzable|desconectad[oa]s?|disconnected|not found|no se encuentra|no encontrad[oa]|fatal|cr[íi]tic[oa]|critical|abort(ed)?|no route to host|permission denied)\b/i;
const OK_TOKEN_RE = /\b(ACTIVE|RUNNING|ONLINE|CONNECTED|ESTABLISHED|OPERATIONAL|ENABLED|OK|UP)\b/g;
const WARN_TOKEN_RE = /\b(STANDBY|PASSIVE|MAJOR|MINOR|WARNING|WARN|DEGRADED|SLOW|WAIT(ING)?)\b/g;
const CRIT_TOKEN_RE = /\b(CRITICAL|DOWN|OFFLINE|FAILED|INACTIVE|DEAD|ALARM)\b/g;
const IPV4_RE = /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}(?:\/\d{1,2}|:\d{1,5})?\b/g;
const IPV6_RE = /(?<![\w:])(?:[0-9a-f]{1,4}:){1,7}(?::?[0-9a-f]{1,4}){1,7}(?:%\w+)?(?![\w:])|(?<![\w:])::(?:[0-9a-f]{1,4}:?){1,7}(?![\w:])/gi;
// «   Dirección IPv4. . . . . . . . . : 192.168.1.15»
const LABEL_RE = /^(\s+)(\S.*?)((?:\s?\.){2,}\s*)(:)(\s*)(.*)$/;
// Título: línea sin sangría que termina en «:» (Adaptador de LAN…:).
const TITLE_RE = /^\S[^\x1b]{1,100}:\s*$/;
// Prompt habitual: PowerShell, usuario@equipo, MX-ONE…
const PROMPT_RE = /^(PS [^>\n]{1,200}> |\[[^\]\n]{1,100}\][$#] |\S{1,160}?[$#>%] )(\S.*)$/;

/** Colorea las IPs y estados semánticos (MX-ONE / Linux) dentro de un trozo de línea. */
export function inline(text: string, p: Palette): string {
  if (!text || text.includes("\x1b")) return text;
  let out = text.replace(IPV4_RE, (m) => `${fg(p.ip, true)}${m}${RESET}`);
  out = out.replace(IPV6_RE, (m) => (/[a-f]/i.test(m) || m.includes("::") ? `${fg(p.ip, true)}${m}${RESET}` : m));
  // Resaltado de tokens de estado (evitando tocar secuencias ANSI recién insertadas).
  out = out.replace(/\x1b\[[0-9;]*m|[^\x1b]+/g, (seg) => {
    if (seg.startsWith("\x1b")) return seg;
    return seg
      .replace(CRIT_TOKEN_RE, (m) => `${fg(p.error, true)}${m}${RESET}`)
      .replace(WARN_TOKEN_RE, (m) => `${fg(p.warn, true)}${m}${RESET}`)
      .replace(OK_TOKEN_RE, (m) => `${fg(p.ok, true)}${m}${RESET}`);
  });
  return out;
}

/** Línea completa (desde el principio). */
export function colorLine(line: string, p: Palette): string {
  if (!line.trim() || line.includes("\x1b") || line.includes("\r")) return line;
  if (PROMPT_RE.test(line) && /^(PS |[\w.-]+@)/.test(line)) {
    // Prompt con comando ya escrito (p. ej. al pegar varias líneas).
    const m = line.match(PROMPT_RE)!;
    return `${fg(p.dots)}${m[1]}${RESET}${fg(p.command, true)}${m[2]}${RESET}`;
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

/** Prompt + comando de la línea donde está el cursor, si se reconoce. */
export function splitPrompt(line: string): { prompt: string; command: string } | null {
  const m = line.replace(/\s+$/, "").match(PROMPT_RE);
  if (!m || m[1].length > 160) return null;
  return { prompt: m[1], command: m[2] };
}

/** Paginación de MX-ONE y otros equipos: «--More--», «Press any key…». */
export const MORE_RE = /(--\s*more\s*--|<\s*more\s*>|\(more\)|--\s*m[áa]s\s*--|press any key to continue|pulse una tecla para continuar)[^\n]*$/i;
