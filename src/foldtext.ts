// Buscar sin mirar las tildes: convierte un texto en una expresión regular que
// vale igual para el editor (JS, con la marca «u») y para los registros (Rust).
// «como» encuentra «cómo» y al revés. La ñ escrita es solo ñ; la n vale por las dos.

const variants = new Map<string, string>();
for (let c = 0xc0; c <= 0x17f; c++) {
  const ch = String.fromCharCode(c);
  const base = ch.normalize("NFD")[0];
  if (base !== ch) variants.set(base, (variants.get(base) || base) + ch);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function foldPattern(text: string): string {
  let out = "";
  for (const ch of text.normalize("NFC")) {
    if (ch === "ñ" || ch === "Ñ") {
      out += `(?:${ch}|${ch === "ñ" ? "n" : "N"}\u0303)`;
      continue;
    }
    const base = ch.normalize("NFD")[0];
    const all = variants.get(base);
    // \p{M}*: la tilde también puede ir suelta detrás de la letra (textos de Mac).
    out += all && (ch === base || all.includes(ch)) ? `[${all}]\\p{M}*` : escapeRe(ch);
  }
  return out;
}
