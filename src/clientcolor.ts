// El color de cada cliente, sin depender de la interfaz (lo prueba tests/unit).
// Se guarda y se calcula el tono del tema oscuro; `clientTone` da el valor que
// se pinta, que sobre fondo claro es una tinta más oscura (tokens.css).

/** [tono, nombre, variable de tokens.css, el que había hasta la 2.9]. */
const TONES: [string, string, string, string][] = [
  ["#74bdb3", "Petróleo", "--cli-petroleo", "#4fb98a"],
  ["#e29d8a", "Teja", "--cli-teja", "#f08a5d"],
  ["#cfac6a", "Ocre", "--cli-ocre", "#e8b93e"],
  ["#b4aae2", "Violeta", "--cli-violeta", "#b79cf2"],
  ["#8fb3d3", "Acero", "--cli-acero", "#58b7d4"],
  ["#d29fc2", "Ciruela", "--cli-ciruela", "#ee8fae"],
  ["#a9b0bb", "Pizarra", "--cli-pizarra", "#c4a484"],
  ["#a8ba78", "Oliva", "--cli-oliva", "#a8b545"],
];

/** 2.3: colores para elegir a mano (vacío: el automático). */
export const CLIENT_COLORS: [string, string][] = [["", "Automático"], ...TONES.map(([c, n]) => [c, n] as [string, string])];

/** Reparto estable por nombre: cada cliente conserva su posición de siempre. */
export function toneFor(name: string): string {
  let n = 0;
  for (const ch of name.toLowerCase()) n = (n * 31 + ch.charCodeAt(0)) >>> 0;
  return TONES[n % TONES.length][0];
}

/** Uno de los ocho tonos antiguos, guardado en los ajustes, se pinta con su equivalente. */
export function modernTone(hex: string): string {
  const k = hex.toLowerCase();
  return TONES.find((t) => t[3] === k)?.[0] || hex;
}

function rgb(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : null;
}
function luminance(c: number[]): number {
  const [r, g, b] = c.map((x) => {
    const v = x / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const ratio = (a: number[], b: number[]) => {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
/** Contraste entre dos colores #rrggbb (1 a 21). */
export function contrast(a: string, b: string): number {
  const x = rgb(a), y = rgb(b);
  return x && y ? ratio(x, y) : 1;
}

/** La tinta se acerca a negro (o a blanco) hasta leerse sobre su ficha: ella misma al 14 % en `bg`. */
function legible(hex: string, bg: string): string {
  const c = rgb(hex), b = rgb(bg);
  if (!c || !b) return hex;
  const end = luminance(b) > 0.2 ? 0 : 255;
  for (let k = 0; k <= 1; k += 0.04) {
    const t = c.map((v) => Math.round(v + (end - v) * k));
    if (ratio(t, t.map((v, i) => v * 0.14 + b[i] * 0.86)) >= 4.5) return "#" + t.map((v) => v.toString(16).padStart(2, "0")).join("");
  }
  return end ? "#ffffff" : "#000000";
}

/** Cómo se pinta un color de cliente en la interfaz, en los dos temas. */
export function clientTone(hex: string): string {
  if (!hex) return "";
  const known = TONES.find((t) => t[0] === modernTone(hex).toLowerCase());
  if (known) return `var(${known[2]})`;
  return rgb(hex) ? `light-dark(${legible(hex, "#e2e3e5")}, ${legible(hex, "#191b1e")})` : hex;
}

/** 2.3: tinta que se lee encima de un color de cliente (los elegidos a mano pueden ser oscuros). */
export function inkOn(hex: string): string {
  const c = rgb(hex);
  return !c || ratio(c, [17, 19, 22]) >= ratio(c, [255, 255, 255]) ? "#111316" : "#ffffff";
}
