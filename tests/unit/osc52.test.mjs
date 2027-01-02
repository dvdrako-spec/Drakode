// Copiar desde un programa del equipo (Claude Code, tmux, vim) con OSC 52.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ClipReader, MAX_COPY } from "../../src/osc52.ts";

const b64 = (s) => Buffer.from(s).toString("base64");
const osc = (s, end = "\x07", to = "c") => `\x1b]52;${to};${b64(s)}${end}`;

test("saca el texto y no lo deja en la salida", () => {
  for (const end of ["\x07", "\x1b\\"]) for (const to of ["c", "", "pc", "s0"]) {
    assert.deepEqual(new ClipReader().feed(`antes${osc("año ━ 1\n2", end, to)}después`), { text: "antesdespués", copies: ["año ━ 1\n2"] });
  }
});
test("da igual por dónde se parta", () => {
  const all = `\x1b[31ma\x1b[0m${osc("uno", "\x1b\\")}b${osc("dos")}c\x1b]0;título\x07d`;
  for (let i = 1; i < all.length; i++) {
    const r = new ClipReader();
    const [x, y] = [r.feed(all.slice(0, i)), r.feed(all.slice(i))];
    assert.equal(x.text + y.text, "\x1b[31ma\x1b[0mbc\x1b]0;título\x07d", `corte en ${i}`);
    assert.deepEqual([...x.copies, ...y.copies], ["uno", "dos"], `corte en ${i}`);
  }
  const r = new ClipReader();
  const got = [...all].map((c) => r.feed(c));
  assert.deepEqual(got.flatMap((g) => g.copies), ["uno", "dos"]);
});
test("leer el portapapeles, vaciarlo o mandar algo roto no copia nada", () => {
  for (const body of ["c;?", "c;", "c", "c;%%%", "c;/w==", ""]) {
    assert.deepEqual(new ClipReader().feed(`a\x1b]52;${body}\x07b`), { text: "ab", copies: [] }, body);
  }
});
test("una orden sin cerrar no se traga la sesión", () => {
  const r = new ClipReader();
  assert.deepEqual(r.feed("a\x1b]52;c;AAAA"), { text: "a", copies: [] });
  assert.deepEqual(r.feed("\r\nsigue"), { text: "\r\nsigue", copies: [] });
  assert.deepEqual(r.feed(`\x1b]52;c;AAAA\x1b[1mhola`), { text: "\x1b[1mhola", copies: [] });
  r.feed("\x1b]52;c;AAAA");
  r.reset();
  assert.equal(r.feed("limpio").text, "limpio");
});
test("lo demasiado largo se tira entero y después se sigue copiando", () => {
  const r = new ClipReader();
  let text = r.feed("a\x1b]52;c;").text;
  for (let i = 0; i < 20; i++) text += r.feed("A".repeat(MAX_COPY / 10)).text;
  text += r.feed("\x1b").text + r.feed("\\b").text;
  assert.equal(text, "ab");
  assert.deepEqual(r.feed(osc("vale")).copies, ["vale"]);
  assert.deepEqual(new ClipReader().feed(`\x1b]52;c;${"A".repeat(MAX_COPY + 4)}\x07z`), { text: "z", copies: [] });
});
