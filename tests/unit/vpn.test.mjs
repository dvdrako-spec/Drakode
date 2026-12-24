// 2.5: pase de acceso: puerta de enlace, puerto y pasos sacados de 【ACCESO】.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseVpn, userOf } from "../../src/vpnparse.ts";

test("puerta de enlace con puerto, y los pasos aparte", () => {
  assert.deepEqual(parseVpn("VPN FortiClient\n  https://vpn.hospitalnorte.example:10443\n  Aceptar el aviso de FortiToken\n"), { host: "vpn.hospitalnorte.example", port: "10443", steps: ["VPN FortiClient", "Aceptar el aviso de FortiToken"] });
});
test("puerto en otra línea y direcciones IP", () => {
  assert.deepEqual(parseVpn("Puerta de enlace: 203.0.113.7\nPuerto: 8443\n1. Conectar\n2. Abrir MX-ONE"), { host: "203.0.113.7", port: "8443", steps: ["Conectar", "Abrir MX-ONE"] });
});
test("la de la VPN antes que la de un equipo", () => {
  assert.equal(parseVpn("Grabador 10.0.0.5\nVPN: acceso.cliente.example").host, "acceso.cliente.example");
});
test("ni correos ni programas son la puerta de enlace", () => {
  assert.deepEqual(parseVpn("Pedir acceso a soporte@cliente.example\nAbrir FortiClient.exe"), { host: "", port: "", steps: ["Pedir acceso a soporte@cliente.example", "Abrir FortiClient.exe"] });
  assert.deepEqual(parseVpn(""), { host: "", port: "", steps: [] });
});
test("usuario del nombre de la entrada", () => {
  assert.equal(userOf("FORTICLIENT - ANA"), "ANA");
  assert.equal(userOf("FORTICLIENT"), "");
});
