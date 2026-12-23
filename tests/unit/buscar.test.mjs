// Buscar sin tildes (editor y registros).
import { test } from "node:test";
import assert from "node:assert/strict";
import { foldPattern } from "../../src/foldtext.ts";

const has = (q, text) => new RegExp(foldPattern(q), "giu").test(text);

test("con y sin tilde se encuentran entre sí", () => {
  for (const [q, t] of [["como", "cómo deshacerlo"], ["cómo", "como siempre"], ["CONEXION", "Conexión"], ["pinguino", "pingüino"], ["como", "co\u0301mo"]]) assert.ok(has(q, t), `${q} → ${t}`);
});
test("la ñ escrita es solo ñ; la n vale por las dos", () => {
  assert.ok(has("espana", "España") && has("año", "AÑO") && has("año", "an\u0303o"));
  assert.ok(!has("año", "ano"));
});
test("los signos se buscan tal cual", () => {
  assert.ok(has("C:\\new (1).txt", "en C:\\new (1).txt hay"));
  assert.ok(!has("10.1", "1031") && has("[error]*$", "x [ERROR]*$ y") && has("a-b/c#&~", "a-b/c#&~"));
});
