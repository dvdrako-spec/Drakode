// Buscar, filtrar y marcar lo repetido en la terminal.
import { test } from "node:test";
import assert from "node:assert/strict";
import { findRegex, hits, repeatRegex } from "../../src/termfind.ts";

const found = (q, text, o = {}) => hits(findRegex(q, { caseSensitive: false, regex: false, ...o }), text).length;
const again = (sel, text, before = "", after = "") => { const re = repeatRegex(sel, before, after); return re && hits(re, text).length; };

test("se busca tal cual, sin mirar mayúsculas ni tildes", () => {
  assert.equal(found("conexion", "Conexión CONEXION conexiones"), 3);
  assert.equal(found("año", "ano AÑO"), 1);
  assert.equal(found(".log", "a.log blog"), 1);
  assert.equal(found("Error", "error Error", { caseSensitive: true }), 1);
});
test("expresión regular: la que no vale no rompe y la vacía no se cuelga", () => {
  assert.equal(findRegex("(", { caseSensitive: false, regex: true }), null);
  assert.equal(findRegex("", { caseSensitive: false, regex: false }), null);
  assert.equal(found("x*", "axxb", { regex: true }), 1);
});
test("una IP o palabra entera solo marca las enteras", () => {
  assert.equal(again("10.0.0.1", "10.0.0.1 10.0.0.10 110.0.0.1 10.0.0.1:22 10.0.0.1."), 3);
  assert.equal(again("error", "error errores ERROR"), 2);
});
test("un trozo marca también dentro de las palabras", () => {
  assert.equal(again("err", "error errores", "", "or"), 2);
});
test("los signos de los lados no cuentan y lo que no es texto no marca nada", () => {
  assert.equal(again("ERROR:", "ERROR en error:"), 2);
  assert.equal(again("--", "-- --"), null);
  assert.equal(again("a", "a a"), null);
});
