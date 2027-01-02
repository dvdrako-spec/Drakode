import { test } from "node:test";
import assert from "node:assert/strict";
import { siglas } from "../../src/siglas.ts";

test("siglas de un cliente", () => {
  const casos = { "Cliente Ejemplo": "CE", "Ayuntamiento de Ejemplo": "AE", "Clínica S.L.": "CS", Hospital: "HO", "de la": "DL", "": "?", "Ñu Éxito": "ÑÉ", X: "X" };
  for (const [n, s] of Object.entries(casos)) assert.equal(siglas(n), s, n);
});
