// 2.5: huella de una línea y dónde está ahora (sin depender de nada, para probarlo).

/** [línea, color, huella] */
export type SavedLine = [number, number, string];

export function lineHash(text: string): string {
  let a = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) a = Math.imul(a ^ text.charCodeAt(i), 0x01000193);
  return `${(a >>> 0).toString(36)}.${text.length.toString(36)}`;
}

/**
 * Dónde está ahora cada línea guardada: en su número o, si han añadido o
 * quitado líneas por encima, cerca. `at(n)` da la huella de la línea n.
 */
export function placeLines(saved: SavedLine[], total: number, at: (n: number) => string, reach = 2000): [number, number][] {
  const out: [number, number][] = [];
  let shift = 0;
  let budget = 200_000;
  for (const [n, c, hash] of [...saved].sort((a, b) => a[0] - b[0])) {
    const ok = (k: number) => k >= 1 && k <= total && budget-- > 0 && at(k) === hash;
    let hit = ok(n + shift) ? n + shift : 0;
    for (let d = 1; !hit && d <= reach && budget > 0; d++) hit = ok(n + shift + d) ? n + shift + d : ok(n + shift - d) ? n + shift - d : 0;
    if (!hit) continue;
    shift = hit - n;
    out.push([hit, c]);
  }
  return out;
}
