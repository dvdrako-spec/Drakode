// Las pestañas que se encogen: nombres cortos y reparto del ancho.
import { test } from "node:test";
import assert from "node:assert/strict";
import { capFor, shortNames, TAB_MIN } from "../../src/tabfit.ts";

test("nombres cortos que siguen diciendo qué equipo es", () => {
  assert.deepEqual(shortNames(["MX-ONE - Hospital Norte", "MX-ONE - Ayto Ejemplo", "dany@192.168.1.137", "OAS1"]), ["MX-ONE Hospital", "MX-ONE Ayto", "dany", "OAS1"]);
});
test("si dos quedan iguales, se dejan enteras", () => {
  const n = ["root@10.0.0.1", "root@10.0.0.2", "MX-ONE - Hospital Norte", "MX-ONE - Hospital Sur"];
  assert.deepEqual(shortNames(n), n);
});
test("se recortan solo las anchas y la suma cabe", () => {
  assert.equal(capFor([60, 100], 200), null);
  const w = [60, 200, 180, 90];
  const cap = capFor(w, 400);
  assert.equal(cap, 125);
  assert.ok(w.reduce((a, x) => a + Math.min(x, cap), 0) <= 400);
  assert.equal(capFor([200, 200, 200], 90), TAB_MIN);
});
