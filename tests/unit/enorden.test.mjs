// Las teclas no se adelantan aunque Rust conteste desordenado.
import { test } from "node:test";
import assert from "node:assert/strict";
import { inOrder } from "../../src/enorden.ts";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("llega en orden aunque cada llamada tarde lo que quiera", async () => {
  const got = { 1: "", 2: "" };
  // Como Rust: lo que se manda se apunta al rato, no al llamar.
  const write = inOrder(async (id, d) => { await wait(Math.random() * 4); got[id] += d; }, (a, b) => a + b);
  const text = "tar czf copia.tgz /etc && ls -l copia.tgz\r";
  const all = [];
  for (const c of text) {
    all.push(write(1, c), write(2, c));
    if (Math.random() < 0.3) await wait(1);
  }
  await Promise.all(all);
  assert.deepEqual(got, { 1: text, 2: text });
});

test("la primera tecla sale al momento y lo que espera va junto", async () => {
  const sent = [];
  const write = inOrder(async (_id, d) => { sent.push(d); await wait(5); }, (a, b) => a + b);
  const p = [write(1, "a"), write(1, "b"), write(1, "c")];
  assert.deepEqual(sent, ["a"]);
  await Promise.all(p);
  assert.deepEqual(sent, ["a", "bc"]);
});

test("un envío que falla avisa a quien lo mandó y no para la fila", async () => {
  const sent = [];
  const write = inOrder(async (_id, d) => { await wait(1); if (d === "x") throw new Error("cerrada"); sent.push(d); }, (a, b) => a + b);
  const bad = write(1, "x");
  const good = write(1, "y");
  await assert.rejects(bad, /cerrada/);
  await good;
  assert.deepEqual(sent, ["y"]);
});
