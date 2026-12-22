// Pruebas del buscador por cliente y de lo que se pega al añadir una conexión.
// Uso: node --experimental-strip-types --test tests/unit/*.mjs   (datos ficticios)
import { test } from "node:test";
import assert from "node:assert/strict";
import { searchConns } from "../../src/connsearch.ts";
import { hostPort, isBwName, parsePasted } from "../../src/connparse.ts";

const C = (name, group, protocol = "ssh", kind = "generic", host = "10.0.0.1") => ({ id: name + group, name, group, protocol, kind, host, user: "admin" });
const conns = [
  C("MX-ONE - DEMO", "DEMO PRUEBAS/TORRE", "ssh", "mxone"),
  C("MX-ONE - PRUEBAS", "PRUEBAS", "ssh", "mxone"),
  C("MICOLLAB - PRUEBAS", "PRUEBAS", "web", "micollab"),
  C("MX-ONE - CAJANORTE", "CAJANORTE SEGUROS", "ssh", "mxone"),
  C("MICC-E - CAJANORTE", "CAJANORTE SEGUROS", "rdp", "micc"),
  C("MX-ONE - DFX", "DIPUTACIÓN FORAL DE XEMPLO", "ssh", "mxone", "10.9.9.9"),
  C("INATTEND BSS - DFX", "DIPUTACIÓN FORAL DE XEMPLO", "rdp"),
  C("MX-ONE - VW", "VOLTAWAGEN", "ssh", "mxone"),
  C("MICC - VW", "VOLTAWAGEN", "rdp", "micc"),
  C("MX-ONE - LIM1", "HOSPITAL NORTE", "ssh", "mxone"),
];
const first = (q) => searchConns(conns, q).hits[0];

test("equipo de cliente", () => {
  const r = searchConns(conns, "mxone de pruebas");
  assert.equal(r.hits[0].group, "PRUEBAS");
  assert.equal(r.client, "PRUEBAS");
  assert.deepEqual(r.rest.map((c) => c.name), ["MICOLLAB - PRUEBAS"]);
});
test("a medias, con errata, sin tildes, siglas y alias", () => {
  for (const q of ["mx one cajanorte", "mx-one caja", "mxone de cajanrote"]) assert.equal(first(q).name, "MX-ONE - CAJANORTE", q);
  for (const q of ["mxone diputacion", "mxone dfx", "10.9.9.9"]) assert.equal(first(q).name, "MX-ONE - DFX", q);
  assert.equal(first("inatend diputacion").name, "INATTEND BSS - DFX");
  assert.equal(searchConns(conns, "micc vw").client, "VOLTAWAGEN");
  assert.equal(first("mxone hospital").name, "MX-ONE - LIM1");
});
test("el cliente no tiene ese equipo", () => {
  const r = searchConns(conns, "micollab de caja");
  assert.equal(r.hits.length, 0);
  assert.equal(r.client, "CAJANORTE SEGUROS");
  assert.deepEqual(r.missing, ["micollab"]);
  assert.equal(r.rest.length, 2);
});
test("sin nada parecido", () => assert.deepEqual(searchConns(conns, "zzzz qqqq"), { hits: [], client: "", rest: [], missing: [] }));

test("lo que se pega", () => {
  assert.deepEqual(parsePasted("10.40.1.20"), { protocol: undefined, host: "10.40.1.20", port: undefined, user: undefined });
  assert.equal(parsePasted("10.40.1.20:3389").protocol, "rdp");
  assert.deepEqual(parsePasted("admin@10.40.1.20:2222"), { protocol: undefined, host: "10.40.1.20", port: 2222, user: "admin" });
  assert.deepEqual(parsePasted("ssh -p 2222 -i clave root@equipo"), { protocol: "ssh", port: 2222, user: "root", host: "equipo" });
  assert.deepEqual(parsePasted("https://10.0.0.5:8443/login"), { protocol: "web", url: "https://10.0.0.5:8443/login", host: "10.0.0.5", port: 8443 });
  assert.deepEqual(parsePasted("https://ana:clave@10.0.0.5/x"), { protocol: "web", url: "https://10.0.0.5/x", user: "ana", host: "10.0.0.5", port: 443 });
  assert.equal(parsePasted("mstsc /v:10.0.0.7").protocol, "rdp");
  const l = parsePasted("Servidor MiCC (escritorio remoto)\nIP: 10.0.0.8\nUsuario: Administrador\nContraseña: secreta");
  assert.deepEqual([l.protocol, l.host, l.user], ["rdp", "10.0.0.8", "Administrador"]);
  assert.ok(!JSON.stringify(l).includes("secreta"));
  for (const bad of ["", "hola", "999.1.1.1", "un texto cualquiera"]) assert.equal(parsePasted(bad), null, bad);
  assert.ok(isBwName("CLIENTE\\TORRE > MICC - Administrador - RDP"));
  assert.ok(!isBwName("https://a/b>c"));
  assert.deepEqual(hostPort("10.1.1.1:23"), { host: "10.1.1.1", port: 23 });
  assert.equal(hostPort("10.1.1"), null);
});
