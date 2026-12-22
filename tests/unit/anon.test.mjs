// Datos ficticios (modo demo y Presentar): lo real no puede verse, tampoco
// pegado a un código de color ni en el prompt. Nombres inventados.
import { test } from "node:test";
import assert from "node:assert/strict";
import { demoConnsAll, demoText, realClient, realConn, undoText } from "../../src/anon.ts";

const conns = [
  { id: "1", name: "MX-ONE - BANCAEJEMPLO", group: "BANCAEJEMPLO/TORRE", host: "10.44.0.10", user: "soporte", notes: "", url: "", protocol: "ssh" },
  { id: "2", name: "MICC - GRUPO VERDE", group: "GRUPO VERDE", host: "10.45.0.20", user: "root", notes: "", url: "", protocol: "rdp" },
];
const demo = demoConnsAll(conns);

test("la conexión enseñada no lleva nada real y se puede volver a la de verdad", () => {
  assert.doesNotMatch(JSON.stringify(demo), /BANCAEJEMPLO|GRUPO VERDE|10\.4[45]\.|soporte/);
  assert.equal(realConn(demo[0]), conns[0]);
  assert.equal(realClient(demo[1].group), "GRUPO VERDE");
});
test("IP y nombres pegados a un código de color", () => {
  const t = demoText("\x1b[1;38;2;1;2;3m10.44.0.10\x1b[0m caído en \x1b[31mGRUPO VERDE\x1b[0m\r\n");
  assert.doesNotMatch(t, /10\.44|VERDE/);
  assert.ok(t.startsWith("\x1b[1;38;2;1;2;3m10.0.") && t.includes("\x1b[31m") && t.endsWith("\x1b[0m\r\n"));
});
test("el equipo del prompt cambia y sigue siendo un prompt", () => {
  for (const p of ["mxone@BANCAEJEMPLO-MX1:~$ ", "\x1b[32madmin@srvcaja01\x1b[0m:~$ ", "[root@srvcaja01 ~]# "]) {
    const t = demoText(p);
    assert.doesNotMatch(t, /BANCAEJEMPLO|srvcaja01/, p);
    assert.match(t.replace(/\x1b\[[\d;]*m/g, ""), /^\[?\w+@equipo\d+[: ]/, p);
  }
});
test("el mismo dato sale siempre igual y se puede deshacer en el prompt", () => {
  assert.equal(demoText("10.44.0.10"), demoText("10.44.0.10"));
  assert.equal(undoText(demoText("mxone@srvotro9:~$ ")), "mxone@srvotro9:~$ ");
});
test("la ficha de un escritorio remoto no enseña sus credenciales de dentro", () => {
  const c = { id: "z1", name: "MiCC - Banca Ejemplo", group: "Banca Ejemplo", host: "10.44.0.20", user: "admin", protocol: "rdp", inner: [{ id: "k", name: "Banca Ejemplo > DATOS - ANA - SQL", kind: "SQL" }] };
  const [d] = demoConnsAll([c]);
  assert.doesNotMatch(JSON.stringify(d), /Banca Ejemplo|ANA/);
  assert.equal(realConn(d).inner.length, 1);
});
