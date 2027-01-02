// Dos letras para reconocer un cliente. Sin interfaz (tests/unit).
const SOBRAN = new Set(["de", "del", "la", "las", "el", "los", "y", "e", "i", "en", "da", "do", "dos", "das", "sa", "sl", "slu", "sau", "s.a.", "s.l."]);

export function siglas(nombre: string): string {
  const todas = nombre.split(/[\s\-_/·.,()&]+/).filter(Boolean);
  const buenas = todas.filter((p) => !SOBRAN.has(p.toLowerCase()));
  const p = buenas.length ? buenas : todas;
  if (!p.length) return "?";
  const letras = p.length > 1 ? [...p[0]][0] + [...p[1]][0] : [...p[0]].slice(0, 2).join("");
  return letras.toUpperCase();
}
