// Un equipo, varios accesos: qué conexiones se juntan y cuáles no.
import { test } from "node:test";
import assert from "node:assert/strict";
import { destino, equipos, nombreBase } from "../../src/equipos.ts";

const c = (name, protocol, mas = {}) => ({ id: `${name}-${protocol}-${mas.user ?? ""}-${mas.host ?? ""}`, name, protocol, host: "192.0.2.10", port: 0, jump: "", via: "", user: "admin", group: "CLIENTE EJEMPLO/Hospital", url: "", production: false, ...mas });

test("SSH y web del mismo equipo son una fila", () => {
  const l = equipos([c("MX-ONE", "ssh"), c("MX-ONE", "web", { url: "https://192.0.2.10/" })]);
  assert.equal(l.length, 1);
  assert.deepEqual(Object.keys(l[0].accesos).sort(), ["ssh", "web"]);
  assert.equal(l[0].sede, "Hospital");
});
test("la cola que añade Bitwarden no separa el equipo", () => {
  assert.equal(nombreBase(c("MX-ONE · admin SSH", "ssh")), "MX-ONE");
  assert.equal(equipos([c("MX-ONE · admin SSH", "ssh"), c("MX-ONE · root SSH", "ssh", { user: "root" })])[0].accesos.ssh.length, 2);
});
test("mismo nombre y tipo con otra IP: dos equipos", () => {
  assert.equal(equipos([c("SBC", "ssh"), c("SBC", "ssh", { host: "192.0.2.11" })]).length, 2);
});
test("no se juntan sedes, clientes ni el árbol común con el propio", () => {
  const l = [c("SBC", "ssh"), c("SBC", "web", { group: "CLIENTE EJEMPLO/Almacén" }), c("SBC", "web", { group: "OTRO EJEMPLO/Hospital" }), c("SBC", "web", { shared: true })];
  assert.equal(equipos(l).length, 4);
});
test("el nombre que acaba en otro protocolo se respeta", () => {
  assert.equal(nombreBase(c("Servidor SQL", "ssh")), "Servidor SQL");
  assert.equal(nombreBase(c("Informes - web", "ssh")), "Informes - web");
  assert.equal(nombreBase(c("Informes (web)", "web")), "Informes");
});
test("producción si lo es cualquiera; credenciales y rápidas, fuera", () => {
  const l = equipos([c("MX-ONE", "ssh", { production: true }), c("MX-ONE", "web"), c("VPN", "cred"), c("x@y", "ssh", { temporary: true }), c("MX-ONE", "ssh", { elevated: true })]);
  assert.equal(l.length, 1);
  assert.equal(l[0].conns.length, 2);
  assert.equal(l[0].produccion, true);
});
test("ninguna conexión se pierde ni se repite", () => {
  const todas = [c("A", "ssh"), c("A", "ssh", { host: "192.0.2.9" }), c("A", "web"), c("B", "rdp"), c("B", "sql")];
  assert.deepEqual(equipos(todas).flatMap((e) => e.conns.map((x) => x.id)).sort(), todas.map((x) => x.id).sort());
});
test("SSH y web con distinta IP no se juntan, y se marcan como repetidos", () => {
  const l = equipos([c("SBC", "ssh"), c("SBC", "web", { url: "https://192.0.2.11/" })]);
  assert.equal(l.length, 2);
  assert.ok(l.every((e) => e.repetido));
});
test("NAT: la misma IP con otro puerto es otro equipo, y la web no se asigna a ninguno", () => {
  const l = equipos([c("MX-ONE", "ssh", { port: 2201, id: "a" }), c("MX-ONE", "ssh", { port: 2202, id: "b" }), c("MX-ONE", "web", { id: "w" })]);
  assert.deepEqual(l.map((e) => e.conns.map((x) => x.id)), [["a"], ["b"], ["w"]]);
});
test("dos usuarios en la misma IP y puerto sí son un equipo", () => {
  const l = equipos([c("MX-ONE", "ssh", { port: 0 }), c("MX-ONE", "ssh", { port: 22, user: "root" })]);
  assert.equal(l.length, 1);
  assert.equal(l[0].repetido, false);
});
test("la misma IP privada por dos saltos distintos son dos equipos", () => {
  assert.equal(equipos([c("SBC", "ssh", { jump: "salto-1", id: "a" }), c("SBC", "ssh", { jump: "salto-2", id: "b" })]).length, 2);
  assert.equal(equipos([c("SBC", "ssh", { jump: "salto-1" }), c("SBC", "web", { via: "salto-2" })]).length, 2);
});
test("la web que pasa por el SSH de su propio equipo sigue con él", () => {
  assert.equal(equipos([c("MX-ONE", "ssh", { id: "s", jump: "salto-1" }), c("MX-ONE", "web", { via: "s" })]).length, 1);
  assert.equal(equipos([c("MX-ONE", "ssh", { jump: "salto-1" }), c("MX-ONE", "web", { via: "salto-1" })]).length, 1);
});
test("el camino aprendido no cambia los equipos", () => {
  assert.equal(equipos([c("SBC", "ssh", { route: "x" }), c("SBC", "web", { route: "y" })]).length, 1);
});
test("sin dirección, cada una va sola", () => {
  assert.equal(equipos([c("A", "ssh", { host: "" }), c("A", "rdp", { host: "" })]).length, 2);
});
test("el destino de una web sale de su dirección", () => {
  assert.deepEqual(destino(c("A", "web", { url: "https://[2001:db8::1]:8443/x" })), { host: "2001:db8::1", puerto: 8443 });
  assert.deepEqual(destino(c("A", "web", { url: "192.0.2.10" })), { host: "192.0.2.10", puerto: 443 });
  assert.deepEqual(destino(c("A", "web", { url: "http://192.0.2.10" })), { host: "192.0.2.10", puerto: 80 });
});
