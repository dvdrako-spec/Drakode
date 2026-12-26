// Filtro del panel de archivos: parte del nombre o comodines.
import { test } from "node:test";
import assert from "node:assert/strict";
import { nameFilter } from "../../src/namefilter.ts";

const names = ["traza1.pcap", "TRAZA2.PCAP", "traza3.pcapng", "pcap", "pcap.txt", "xpcap", "a+b (1).log", "año.log"];
const found = (q) => names.filter(nameFilter(q));

test("sin comodines, parte del nombre como siempre", () => {
  assert.deepEqual(found("pcap"), names.slice(0, 6));
  assert.deepEqual(found(".pcap"), names.slice(0, 3));
  assert.deepEqual(found("b (1)."), ["a+b (1).log"]);
});
test("* vale por lo que sea y cuenta el nombre entero", () => {
  assert.deepEqual(found("*.pcap"), ["traza1.pcap", "TRAZA2.PCAP"]);
  assert.deepEqual(found("*.pcap*"), names.slice(0, 3));
  assert.deepEqual(found("traza*"), names.slice(0, 3));
  assert.deepEqual(found("*"), names);
});
test("? vale por un carácter y los demás signos se buscan tal cual", () => {
  assert.deepEqual(found("traza?.pcap"), ["traza1.pcap", "TRAZA2.PCAP"]);
  assert.deepEqual(found("a?o.log"), ["año.log"]);
  assert.deepEqual(found("a+b (?).*"), ["a+b (1).log"]);
  for (const q of ["*[", "*(", "*\\", "*{1}", "*|/^$-"]) assert.deepEqual(found(q), [], q);
});
