// Markdown: casillas, rutas de enlaces e imágenes, anclas y datos del principio.
import { test } from "node:test";
import assert from "node:assert/strict";
import { relativePath, slug, splitFrontMatter, taskLine } from "../../src/markdown.ts";

test("las rutas salen de la carpeta del documento", () => {
  const w = (h) => relativePath("C:\\docs\\red", h, "\\");
  assert.equal(w("img/a%20b.png"), "C:\\docs\\red\\img\\a b.png");
  assert.equal(w("..\\otra.md#paso-1"), "C:\\docs\\otra.md");
  assert.equal(w("100%.md"), "C:\\docs\\red\\100%.md");
  assert.equal(relativePath("C:\\", "a.md", "\\"), "C:\\a.md");
  assert.equal(relativePath("\\\\nas\\docs\\red", "../../../a.md", "\\"), "\\\\nas\\docs\\a.md");
  assert.equal(relativePath("/etc/app", "../b.png", "/"), "/etc/b.png");
});
test("ni otro servidor, ni rutas absolutas, ni otros protocolos", () => {
  for (const h of ["\\\\192.0.2.1\\x\\a.png", "//192.0.2.1/x/a.png", "%5C%5C192.0.2.1%5Cx%5Ca.png", "/a.png", "C:\\a.png", "file:///c:/a.png", "javascript:alert(1)", "", "#x"]) assert.equal(relativePath("C:\\docs", h, "\\"), null, h);
});
test("anclas como en GitHub", () => {
  assert.equal(slug("Vuelta atrás"), "vuelta-atrás");
  assert.equal(slug("1. ¿Qué revisar? (MX-ONE)"), "1-qué-revisar-mx-one");
});
test("los datos del principio no son una raya", () => {
  const f = splitFrontMatter("---\ntitle: x\n---\n# Hola");
  assert.deepEqual(f, { meta: "title: x", body: "# Hola", lines: 3 });
  assert.equal(splitFrontMatter("---\nuna frase\n---\n").meta, "");
  assert.equal(splitFrontMatter("# Hola\n---\na: b\n---\n").meta, "");
});
test("cada casilla con su línea", () => {
  const src = ["- [ ] una", "````md", "```", "- [ ] no", "````", "> - [x] en una cita", "1. [ ] numerada"].join("\n");
  assert.deepEqual([0, 1, 2, 3].map((n) => taskLine(src, n)), [0, 5, 6, -1]);
});
