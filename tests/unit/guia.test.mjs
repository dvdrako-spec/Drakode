// Los apartados de la «Guía de pruebas» (src/guia/) están bien formados.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";

const dir = new URL("../../src/guia/", import.meta.url);
const files = (await readdir(dir)).filter((f) => f.endsWith(".json"));
test("cada apartado lleva título y pruebas con pasos, sin títulos repetidos", async () => {
  assert.ok(files.length);
  for (const f of files) {
    assert.match(f, /^\d\d-[a-z-]+\.json$/, f);
    const s = JSON.parse(await readFile(new URL(f, dir), "utf8"));
    assert.ok(s.titulo && s.pruebas?.length, f);
    assert.equal(new Set(s.pruebas.map((p) => p.titulo)).size, s.pruebas.length, f);
    for (const p of s.pruebas) assert.ok(p.titulo && Array.isArray(p.pasos) && p.pasos.length && p.pasos.every((x) => typeof x === "string" && x), `${f}: ${p.titulo}`);
  }
  assert.equal(new Set(files.map((f) => f.replace(/^\d+-|\.json$/g, ""))).size, files.length);
});
