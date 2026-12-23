// Buscar en las líneas de la terminal: expresiones regulares para la barra de
// buscar, el filtro y las palabras repetidas. Sin DOM (tests/unit/terminal.test.mjs).

export interface FindOpts { caseSensitive: boolean; regex: boolean }

const variants = new Map<string, string>();
for (let c = 0xc0; c <= 0x17f; c++) {
  const ch = String.fromCharCode(c);
  const base = ch.normalize("NFD")[0];
  if (base !== ch) variants.set(base, (variants.get(base) || base) + ch);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Texto tal cual, sin mirar las tildes («conexion» encuentra «conexión»). La ñ
 * escrita es solo ñ. Vale sin la marca «u» porque el buscador de xterm no la pone.
 */
export function loosePattern(text: string): string {
  let out = "";
  for (const ch of text.normalize("NFC")) {
    const base = ch.normalize("NFD")[0];
    const all = variants.get(base);
    out += all && !/ñ/i.test(ch) ? `[${all}]` : escapeRe(ch);
  }
  return out;
}

/** Lo escrito en la barra; null si está vacío o la expresión no vale. */
export function findRegex(q: string, o: FindOpts): RegExp | null {
  if (!q) return null;
  try {
    return new RegExp(o.regex ? q : loosePattern(q), o.caseSensitive ? "g" : "gi");
  } catch {
    return null;
  }
}

/** Trozos encontrados (los vacíos, como los de «a*», no cuentan). */
export function hits(re: RegExp, text: string, max = Infinity): [number, number][] {
  const out: [number, number][] = [];
  re.lastIndex = 0;
  for (let m = re.exec(text); m && out.length < max; m = re.exec(text)) {
    if (m[0]) out.push([m.index, m.index + m[0].length]);
    else re.lastIndex++;
  }
  re.lastIndex = 0;
  return out;
}

const BEFORE = "(?<![\\p{L}\\p{N}_])(?<!\\p{N}\\.)";
const AFTER = "(?![\\p{L}\\p{N}_])(?!\\.\\p{N})";

/**
 * Lo seleccionado, para marcar las demás veces que sale; null si no merece la
 * pena (un solo signo, un espacio…). Si es una palabra o una IP entera solo
 * valen las enteras: 10.0.0.1 no marca 10.0.0.10.
 */
export function repeatRegex(selected: string, before = "", after = ""): RegExp | null {
  const lead = /^[\s.,:;=]*/.exec(selected)![0].length;
  const word = selected.slice(lead).replace(/[\s.,:;=]+$/, "");
  if (word.length < 2 || word.length > 200 || !/[\p{L}\p{N}]/u.test(word)) return null;
  const esc = escapeRe(word);
  const l = before + selected.slice(0, lead);
  const line = l + word + selected.slice(lead + word.length) + after;
  const whole = new RegExp(BEFORE + esc + AFTER, "giu");
  whole.lastIndex = l.length;
  const m = whole.exec(line);
  return m?.index === l.length ? new RegExp(whole.source, "giu") : new RegExp(esc, "giu");
}
