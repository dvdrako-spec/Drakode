// Resaltado automático de la salida del terminal (1.5), al estilo MobaXterm
// (maqueta aprobada: drakode-terminal-oscuro.png):
//   títulos y etiquetas azul · IPs cian · lo que va bien verde · avisos ámbar ·
//   errores y «desconectado» rojo · rutas violeta · textos y extensiones naranja.
// Solo toca texto sin colores propios: si el programa ya manda códigos ANSI
// (ls --color, vim, top…) o la terminal está en pantalla alternativa, se
// deja tal cual.

export interface Palette {
  prompt: string; title: string; label: string; dots: string; ip: string; error: string; command: string; value: string;
  // 2.1: partes del comando escrito (como fish / zsh-syntax-highlighting).
  cmd: string; sudo: string; opt: string; str: string; path: string; vars: string; op: string; num: string;
  // 3.0: estado que va bien y avisos.
  ok: string; warn: string;
}

// Los mismos tonos que --term-* en tokens.css (lo comprueba tests/unit/contraste).
const DARK: Palette = {
  prompt: "133;137;145", title: "125;177;242", label: "125;177;242", dots: "133;137;145", ip: "98;208;210", error: "255;122;112", command: "236;197;90", value: "255;255;255",
  cmd: "255;255;255", sudo: "255;122;112", opt: "98;208;210", str: "237;164;104", path: "200;160;242", vars: "237;164;104", op: "236;197;90", num: "98;208;210",
  ok: "111;209;143", warn: "236;197;90",
};
const LIGHT: Palette = {
  prompt: "102;107;115", title: "31;86;163", label: "31;86;163", dots: "102;107;115", ip: "11;98;102", error: "179;38;30", command: "122;86;0", value: "0;0;0",
  cmd: "0;0;0", sudo: "179;38;30", opt: "11;98;102", str: "150;67;0", path: "111;58;166", vars: "150;67;0", op: "122;86;0", num: "11;98;102",
  ok: "26;107;59", warn: "122;86;0",
};

export function palette(dark: boolean): Palette {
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

// Estados sueltos. Una negación delante («not running», «unregistered») nunca es verde.
const WARN_WORDS = String.raw`(?:un|de)-?registered|(?:not|no)[ -](?:registered|registrad[oa]s?|running|active|activ[oa]s?)|warning|minor|standby|inactive|inactiv[oa]s?|degraded`;
const OK_WORDS = String.raw`running|active|listen(?:ing)?|200 OK|registered`;
const WORD_RE = new RegExp(String.raw`(?<![\w-])(?:(?<warn>${WARN_WORDS})|(?<ok>(?<!\b(?:not|no|never|sin) |(?<![\d.])0 )(?:${OK_WORDS}))|(?<what>(?:ext(?:ensi[oó]n)?|route|ruta|cause|causa|LIM|alarm|call)[ :=#]{1,3})(?<num>\d[\d-]*))(?![\w-])|(?<![\w.,])(?<pct>\d{1,3})%(?! ?(?:id\b|idle|libre|free))|(?<path>(?<!\S)\/[\w./-]+)`, "gi");

/** Estados, porcentajes, rutas y extensiones de un trozo sin colores ni IP. */
function words(text: string, p: Palette): string {
  return text.replace(WORD_RE, (m, ...args) => {
    const g = args[args.length - 1] as Record<string, string | undefined>;
    if (g.warn) return `${fg(p.warn)}${m}${RESET}`;
    if (g.ok) return `${fg(p.ok)}${m}${RESET}`;
    if (g.num) return `${g.what}${fg(p.str)}${g.num}${RESET}`;
    if (g.path) return `${fg(p.path)}${m}${RESET}`;
    const n = Number(g.pct);
    return `${fg(n >= 90 ? p.error : n >= 70 ? p.warn : p.ok)}${m}${RESET}`;
  });
}

/** Colorea las IPs dentro de un trozo de línea y, con `state`, también los estados. */
export function inline(text: string, p: Palette, state = false): string {
  if (!text || text.includes("\x1b")) return text;
  let out = text.replace(IPV4_RE, (m) => `${fg(p.ip, true)}${m}${RESET}`);
  out = out.replace(IPV6_RE, (m) => (/[a-f]/i.test(m) || m.includes("::") ? `${fg(p.ip, true)}${m}${RESET}` : m));
  // Lo que ya lleva color (las IP) se salta entero.
  return state ? out.split(/(\x1b\[[\d;]+m[^\x1b]*\x1b\[0m)/).map((s, i) => (i % 2 ? s : words(s, p))).join("") : out;
}

/** «usuario@equipo:carpeta$ »: el usuario en verde y la carpeta en azul. */
const USER_PROMPT_RE = /^(\[?)([\w.-]+)(@[\w.-]+)([: ])([^$#\]]*)(\]?[$#] ?)$/;
function paintPrompt(s: string, p: Palette): string {
  const m = s.match(USER_PROMPT_RE);
  if (!m) return `${fg(p.prompt)}${s}${RESET}`;
  const gray = (t: string) => (t ? `${fg(p.prompt)}${t}${RESET}` : "");
  return `${gray(m[1])}${fg(p.ok)}${m[2]}${RESET}${gray(m[3] + m[4])}${m[5] ? `${fg(p.title)}${m[5]}${RESET}` : ""}${gray(m[6])}`;
}

// «Jan  2 10:11:12 equipo proceso[123]: mensaje», también con fecha ISO.
const SYSLOG_RE = /^((?:[A-Z][a-z]{2}\s+\d{1,2}\s\d\d:\d\d:\d\d|\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:?\d\d)?)\s[\w.-]+\s)([^\s:[]+(?:\[\d+\])?:)(\s.*)$/;
// Cabeceras de df, ss, docker ps y systemctl.
const TABLE_RE = /^\s*(?:Filesystem {2}|S\.ficheros |Netid\s+State|NAME {2}|UNIT {2}|CONTAINER ID)/;
// «drwxr-xr-x 2 root root 4096 ene  2 10:11 nombre».
const LS_RE = /^([bcdlps-][rwxsStT-]{9}[.+@]?)(\s+\d+\s+\S+\s+\S+\s+)([\d.,]+[KMGTP]?)(\s+\S+\s+\S+\s+[\d:]{4,5}\s)(.+)$/;

/** Línea completa (desde el principio). */
export function colorLine(line: string, p: Palette): string {
  if (!line.trim() || line.includes("\x1b") || line.includes("\r")) return line;
  if (PROMPT_RE.test(line) && /^(PS |[\w.-]+@)/.test(line)) {
    // Prompt con comando ya escrito (p. ej. al pegar varias líneas).
    const m = line.match(PROMPT_RE)!;
    return `${paintPrompt(m[1], p)}${colorCommand(m[2], p)}`;
  }
  const sl = line.match(SYSLOG_RE);
  if (sl) return `${fg(p.prompt)}${sl[1]}${RESET}${fg(p.title)}${sl[2]}${RESET}${ERROR_RE.test(sl[3]) ? `${fg(p.error)}${sl[3]}${RESET}` : inline(sl[3], p, true)}`;
  if (TABLE_RE.test(line)) return `${fg(p.title, true)}${line}${RESET}`;
  const ls = line.match(LS_RE);
  if (ls) {
    const name = ls[1][0] === "d" ? p.title : ls[1][0] === "-" && /x/.test(ls[1]) ? p.ok : "";
    return `${fg(p.prompt)}${ls[1]}${RESET}${ls[2]}${fg(p.str)}${ls[3]}${RESET}${fg(p.prompt)}${ls[4]}${RESET}${name ? `${fg(name)}${ls[5]}${RESET}` : ls[5]}`;
  }
  const lm = line.match(LABEL_RE);
  if (lm) {
    const [, ind, label, dots, colon, sp, value] = lm;
    let v = value;
    if (value.trim()) {
      if (ERROR_RE.test(value)) v = `${fg(p.error, true)}${value}${RESET}`;
      else if (inline(value, p, true) !== value) v = inline(value, p, true);
      else v = `${fg(p.value, true)}${value}${RESET}`;
    }
    return `${ind}${fg(p.label)}${label}${RESET}${fg(p.dots)}${dots}${colon}${RESET}${sp}${v}`;
  }
  if (ERROR_RE.test(line)) return `${fg(p.error, true)}${line}${RESET}`;
  if (TITLE_RE.test(line)) return `${fg(p.title, true)}${line}${RESET}`;
  return inline(line, p, true);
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
  palette: Palette;
  constructor(palette: Palette) {
    this.palette = palette;
  }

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

  /** Suelta lo guardado (coloreando el prompt o, si no lo es, solo las IP). */
  flush(): string {
    const p = this.pending;
    this.pending = "";
    if (!p) return "";
    this.atLineStart = false;
    return USER_PROMPT_RE.test(p) ? paintPrompt(p, this.palette) : inline(p, this.palette);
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
