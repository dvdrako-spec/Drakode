import test from "node:test";
import assert from "node:assert/strict";
import { cleanPath, inside, matches, pieces, remap, treeWords } from "../../src/treefind.ts";

const c = (name, group, host = "10.40.0.10") => ({ name, group, host, user: "admin", url: "", notes: "" });
const hit = (x, q) => matches(x, treeWords(q));
const show = (t, q) => pieces(t, treeWords(q)).map((p) => (p.hit ? `[${p.t}]` : p.t)).join("");

test("palabras sueltas, en cualquier orden, sin tildes ni guiones", () => {
  const mx = c("MX-ONE", "Hospital Norte/Torre");
  for (const q of ["mx norte", "norte mx", "mxone norte", "mx-one de hospital", "torre 10.40", "NÓRTE"]) assert.ok(hit(mx, q), q);
  for (const q of ["mx sur", "micollab norte", "10.41"]) assert.ok(!hit(mx, q), q);
  assert.ok(hit(c("Grabación", "Clínica"), "grabacion clinica"));
});

test("una palabra no se forma juntando el final de un campo con el siguiente", () => {
  assert.ok(!hit(c("SBC", "Norte", "10.0.0.1"), "sbc10"));
});

test("se marca lo que coincide, con sus tildes", () => {
  assert.equal(show("Hospital Norte", "mx norte"), "Hospital [Norte]");
  assert.equal(show("MX-ONE", "mxone"), "[MX-ONE]");
  assert.equal(show("Grabación", "cion"), "Graba[ción]");
  assert.equal(show("<b>x</b>", "b"), "<[b]>x</[b]>");
  assert.equal(show("MiCC", ""), "MiCC");
});

test("rutas de carpetas", () => {
  assert.equal(cleanPath(" A / B/"), "A/B");
  assert.ok(inside("A/B", "A") && !inside("AB", "A"));
  assert.deepEqual(remap(["A", "A/B", "AB"], "A", "C/A"), ["C/A", "C/A/B", "AB"]);
  assert.deepEqual(remap(["A", "A/B", "AB"], "A", ""), ["AB"]);
});
