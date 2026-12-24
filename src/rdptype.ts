// 2.5: escribir lo copiado como si se tecleara, para donde no se puede pegar:
// la pantalla de entrada de Windows, una consola de VMware dentro del servidor…
import type { RdpInput } from "./api";

/** Tecla (código de exploración) → lo que escribe sola, con Mayús y con AltGr. */
type Layout = { keys: Record<number, string>; dead: Record<string, [number, "" | "s" | "g"]> };
const letters: Record<number, string> = {};
[..."qwertyuiop"].forEach((c, i) => (letters[0x10 + i] = c + c.toUpperCase()));
[..."asdfghjkl"].forEach((c, i) => (letters[0x1e + i] = c + c.toUpperCase()));
[..."zxcvbnm"].forEach((c, i) => (letters[0x2c + i] = c + c.toUpperCase()));

export const LAYOUTS: Record<"es" | "us", Layout> = {
  es: {
    keys: { ...letters, 0x12: "eE€", 0x29: "ºª\\", 0x02: "1!|", 0x03: "2\"@", 0x04: "3·#", 0x05: "4$", 0x06: "5%", 0x07: "6&¬", 0x08: "7/", 0x09: "8(", 0x0a: "9)", 0x0b: "0=",
      0x0c: "'?", 0x0d: "¡¿", 0x1a: "\0\0[", 0x1b: "+*]", 0x27: "ñÑ", 0x28: "\0\0{", 0x2b: "çÇ}", 0x56: "<>", 0x33: ",;", 0x34: ".:", 0x35: "-_", 0x39: "  " },
    // Teclas muertas: se pulsan y luego la letra (o el espacio, si van solas).
    dead: { "\u0301": [0x28, ""], "\u0308": [0x28, "s"], "\u0300": [0x1a, ""], "\u0302": [0x1a, "s"], "\u0303": [0x05, "g"], "´": [0x28, ""], "¨": [0x28, "s"], "`": [0x1a, ""], "^": [0x1a, "s"], "~": [0x05, "g"] },
  },
  us: {
    keys: { ...letters, 0x29: "`~", 0x02: "1!", 0x03: "2@", 0x04: "3#", 0x05: "4$", 0x06: "5%", 0x07: "6^", 0x08: "7&", 0x09: "8*", 0x0a: "9(", 0x0b: "0)", 0x0c: "-_", 0x0d: "=+",
      0x1a: "[{", 0x1b: "]}", 0x2b: "\\|", 0x27: ";:", 0x28: "'\"", 0x33: ",<", 0x34: ".>", 0x35: "/?", 0x39: "  " },
    dead: {},
  },
};

const tap = (code: number): RdpInput[] => [{ t: "key", code, down: true }, { t: "key", code, down: false }];
function press(code: number, mod: "" | "s" | "g"): RdpInput[] {
  if (!mod) return tap(code);
  const m = mod === "s" ? 0x2a : 0xe038;
  return [{ t: "key", code: m, down: true }, ...tap(code), { t: "key", code: m, down: false }];
}

function byKeys(ch: string, l: Layout): RdpInput[] | null {
  const find = (c: string): RdpInput[] | null => {
    for (const [code, t] of Object.entries(l.keys)) {
      const i = t.indexOf(c);
      if (i >= 0) return press(Number(code), (["", "s", "g"] as const)[i]);
    }
    return null;
  };
  const one = find(ch);
  if (one) return one;
  if (l.dead[ch]) return [...press(...l.dead[ch]), ...tap(0x39)];
  const [base, mark] = ch.normalize("NFD");
  const letter = mark && l.dead[mark] ? find(base) : null;
  return letter && [...press(...l.dead[mark]), ...letter];
}

/**
 * Las pulsaciones de cada letra. Sin teclado se mandan como texto (vale en
 * Windows sea cual sea el idioma); con teclado, como teclas de verdad, que es
 * lo único que entienden las consolas de máquinas virtuales. `lost`: lo que ese
 * teclado no puede escribir.
 */
export function typed(text: string, kb?: "es" | "us"): { keys: RdpInput[][]; lost: string } {
  const keys: RdpInput[][] = [];
  let lost = "";
  for (const ch of text.replace(/\r\n?/g, "\n").normalize("NFC")) {
    if (ch === "\n") keys.push(tap(0x1c));
    else if (ch === "\t") keys.push(tap(0x0f));
    else if (ch < " ") continue;
    else if (!kb) keys.push([{ t: "unicode", ch, down: true }, { t: "unicode", ch, down: false }]);
    else {
      const k = byKeys(ch, LAYOUTS[kb]);
      if (k) keys.push(k);
      else lost += ch;
    }
  }
  return { keys, lost };
}
