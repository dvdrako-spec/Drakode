// 2.5: las líneas de color vuelven a su sitio aunque el archivo haya cambiado.
import { test } from "node:test";
import assert from "node:assert/strict";
import { lineHash, placeLines } from "../../src/colorplace.ts";

const at = (lines) => (n) => lineHash(lines[n - 1]);
const text = Array.from({ length: 50 }, (_, i) => `linea ${i + 1}`);
const saved = [[10, 0, lineHash("linea 10")], [20, 3, lineHash("linea 20")]];

test("sin cambios, en su número", () => assert.deepEqual(placeLines(saved, 50, at(text)), [[10, 0], [20, 3]]));
test("con líneas añadidas o quitadas por encima, donde estén ahora", () => {
  const more = ["a", "b", "c", ...text];
  assert.deepEqual(placeLines(saved, more.length, at(more)), [[13, 0], [23, 3]]);
  const less = text.slice(4);
  assert.deepEqual(placeLines(saved, less.length, at(less)), [[6, 0], [16, 3]]);
});
test("si la línea ya no está, no se pinta otra", () => {
  const t = text.filter((l) => l !== "linea 10");
  assert.deepEqual(placeLines(saved, t.length, at(t)), [[19, 3]]);
  assert.deepEqual(placeLines(saved, 0, at([])), []);
});
