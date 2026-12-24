// 2.5: teclear lo copiado, avisos de la terminal y diálogo de `passwd`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { typed } from "../../src/rdptype.ts";

test("lo copiado se convierte en teclas y dice lo que no se puede", () => {
  const es = typed("Hola ñ@á", "es");
  assert.equal(es.lost, "");
  assert.ok(es.keys.length >= 8);
  assert.equal(typed("Contraseña_1\\#", "es").lost, "");
  assert.equal(typed("P@ss{w}0rd!", "us").lost, "");
  // Cada tecla que baja, sube: nada se queda pulsado.
  const down = {};
  for (const e of es.keys.flat()) down[JSON.stringify(e.code ?? e.scancode ?? e.key)] = (down[JSON.stringify(e.code ?? e.scancode ?? e.key)] || 0) + (e.down ?? e.pressed ? 1 : -1);
  assert.ok(Object.values(down).every((n) => n === 0), JSON.stringify(down));
});
