// De quién es lo que se ve: cada fila de la tabla 4.3 de la guía del rediseño.
import assert from "node:assert/strict";
import { test } from "node:test";
import { deQuien, ESTE_PC, SIN_CLIENTE } from "../../src/dequien.ts";

const c = (id, group) => ({ id, group, name: id, host: "192.0.2.1", protocol: "ssh" });
const A = c("a", "CLIENTE EJEMPLO/Torre");
const B = c("b", "Hospital Norte");
const suelta = c("s", "");
const busca = (id) => [A, B, suelta].find((x) => x.id === id) || null;
const tab = (x) => ({ kind: "custom", title: () => "t", tabConn: () => null, ...x });
const que = (x) => { const { cliente, conn, tira } = deQuien(x && tab(x), busca); return [cliente, conn?.id || null, tira]; };

test("una sesión es de su conexión", () => {
  for (const type of ["terminal", "rdp", "web", "sql"]) assert.deepEqual(que({ type, conn: A, tabConn: () => A }), ["CLIENTE EJEMPLO", "a", "CLIENTE EJEMPLO"], type);
  assert.deepEqual(que({ type: "sql", conn: B }), ["Hospital Norte", "b", "Hospital Norte"], "aunque no diga tabConn");
});
test("la página del cliente es del cliente, sin equipo", () => {
  assert.deepEqual(que({ type: "panel", client: "Hospital Norte" }), ["Hospital Norte", null, "Hospital Norte"]);
});
test("un archivo del servidor es de ese servidor", () => {
  assert.deepEqual(que({ kind: "text", source: { kind: "remote", connId: "a" } }), ["CLIENTE EJEMPLO", "a", "CLIENTE EJEMPLO"]);
  assert.deepEqual(que({ type: "log", source: { kind: "remote", connId: "b" } }), ["Hospital Norte", "b", "Hospital Norte"]);
  assert.deepEqual(que({ type: "hex", conn: "b" }), ["Hospital Norte", "b", "Hospital Norte"]);
});
test("un archivo de un servidor borrado no se atribuye a nadie", () => {
  assert.deepEqual(que({ kind: "text", source: { kind: "remote", connId: "zz" } }), ["", null, SIN_CLIENTE]);
});
test("los dos paneles de archivos son del servidor elegido", () => {
  assert.deepEqual(que({ type: "files", tabConn: () => B }), ["Hospital Norte", "b", "Hospital Norte"]);
  assert.deepEqual(que({ type: "files" }), ["", null, ESTE_PC]);
});
test("lo de este PC no es de ningún cliente", () => {
  for (const x of [{ kind: "text", source: { kind: "local" } }, { kind: "text", source: { kind: "untitled" } }, { type: "terminal", conn: c("local", "") }, { type: "log", source: { kind: "local" } }, { type: "pdf" }, { type: "compare" }, { type: "panel", local: true }])
    assert.deepEqual(que(x), ["", null, ESTE_PC], JSON.stringify(x));
});
test("Inicio, Ajustes, Trazas y Túneles no marcan a nadie", () => {
  for (const x of [null, { type: "settings" }, { type: "trace" }, { type: "panel" }]) assert.deepEqual(que(x), ["", null, ""]);
});
test("una conexión sin carpeta tiene su tira, y no se confunde con un cliente", () => {
  assert.deepEqual(que({ type: "terminal", conn: suelta, tabConn: () => suelta }), ["", "s", SIN_CLIENTE]);
  const raro = c("r", "Este PC");
  assert.notEqual(deQuien(tab({ tabConn: () => raro }), () => raro).tira, ESTE_PC);
});
