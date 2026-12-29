// Ruta por partes del panel de archivos y fecha apagada de los registros.
import { test } from "node:test";
import assert from "node:assert/strict";
import { migas, stampOf } from "../../src/migas.ts";

test("cada parte lleva la ruta entera hasta ella", () => {
  assert.deepEqual(migas("C:\\Users\\prueba"), [["C:", "C:\\"], ["Users", "C:\\Users"], ["prueba", "C:\\Users\\prueba"]]);
  assert.deepEqual(migas("/var/log/"), [["/", "/"], ["var", "/var"], ["log", "/var/log"]]);
  assert.deepEqual(migas("/"), [["/", "/"]]);
  assert.deepEqual(migas("C:\\"), [["C:", "C:\\"]]);
  assert.deepEqual(migas(""), []);
});
test("carpeta de red y barra invertida en un nombre de Linux", () => {
  assert.deepEqual(migas("\\\\equipo\\datos\\x"), [["\\\\equipo\\datos", "\\\\equipo\\datos\\"], ["x", "\\\\equipo\\datos\\x"]]);
  assert.deepEqual(migas("/tmp/a\\b"), [["/", "/"], ["tmp", "/tmp"], ["a\\b", "/tmp/a\\b"]]);
});
test("día y hora al empezar la línea, y nada si no los hay", () => {
  const cut = (s) => { const [d, t] = stampOf(s); return [s.slice(0, d), s.slice(d, t), s.slice(t)]; };
  assert.deepEqual(cut("2026-03-20 20:32:29.686 status: ok"), ["2026-03-20 ", "20:32:29.686", " status: ok"]);
  assert.deepEqual(cut("[2026-03-20T20:32:29Z] x"), ["[2026-03-20T", "20:32:29Z]", " x"]);
  assert.deepEqual(cut("Dec  8 01:02:03 mx sshd: x"), ["Dec  8 ", "01:02:03", " mx sshd: x"]);
  assert.deepEqual(stampOf("status: 2026-03-20 20:32:29"), [0, 0]);
  assert.deepEqual(stampOf("2026-03-20 sin hora"), [0, 0]);
});
