// Colores de la salida de la terminal: qué se pinta de cada color.
import { test } from "node:test";
import assert from "node:assert/strict";
import { colorLine, OutputHighlighter, palette } from "../../src/termcolor.ts";

const p = palette(true);
const plain = (s) => s.replace(/\x1b\[[\d;]*m/g, "");
/** Trozos pintados de ese color. */
const painted = (line, rgb) => [...colorLine(line, p).matchAll(/\x1b\[(?:1;)?38;2;([\d;]+)m([^\x1b]*)/g)].filter((m) => m[1] === rgb).map((m) => m[2]);

test("una baja de extensión nunca sale en verde", () => {
  for (const l of ["SIP extension 2001 unregistered", "2001 not registered", "ext 2001 de-registered", "UNREGISTERED", "0 registered", "no registered phones"]) assert.deepEqual(painted(l, p.ok), [], l);
  assert.deepEqual(painted("SIP extension 2001 unregistered", p.warn), ["unregistered"]);
  assert.deepEqual(painted("extension 2001 registered", p.ok), ["registered"]);
  assert.deepEqual(painted("extension 2001 registered", p.str), ["2001"]);
});
test("lo que va bien en verde, y lo que no, en ámbar", () => {
  assert.deepEqual(painted("SIP/2.0 200 OK", p.ok), ["200 OK"]);
  assert.deepEqual(painted("tcp 0 0 10.0.0.1:22 LISTEN", p.ok), ["LISTEN"]);
  assert.deepEqual(painted("service not running", p.ok), []);
  assert.deepEqual(painted("unit inactive", p.ok), []);
  assert.deepEqual(painted("node B STANDBY", p.warn), ["STANDBY"]);
});
test("porcentajes por tramos", () => {
  assert.deepEqual(painted("/dev/sda1 20G 69% /", p.warn), []);
  assert.deepEqual(painted("/dev/sda1 20G 70% /", p.warn), ["70%"]);
  assert.deepEqual(painted("/dev/sda1 20G 89% /", p.warn), ["89%"]);
  assert.deepEqual(painted("/dev/sda1 20G 90% /", p.error), ["90%"]);
  assert.deepEqual(painted("/dev/sda1 20G 12% /var/log", p.ok), ["12%"]);
  assert.deepEqual(painted("/dev/sda1 20G 12% /var/log", p.path), ["/dev/sda1", "/var/log"]);
  assert.deepEqual(painted("cpu 97% idle", p.error), []);
});
test("registros del sistema y listados", () => {
  const ok = "Jan  2 10:11:12 equipo sshd[123]: sesion abierta";
  assert.deepEqual(painted(ok, p.title), ["sshd[123]:"]);
  assert.deepEqual(painted("Jan  2 10:11:12 equipo sshd[123]: login failed", p.error), [" login failed"]);
  assert.deepEqual(painted("drwxr-xr-x 2 root root 4096 Jan  2 10:11 datos", p.title), ["datos"]);
  assert.deepEqual(painted("-rwxr-xr-x 1 root root 12K Jan  2 10:11 arranca.sh", p.ok), ["arranca.sh"]);
  assert.deepEqual(painted("-rw-r--r-- 1 root root 812 Jan  2 10:11 notas.txt", p.str), ["812"]);
});
test("el prompt: usuario en verde y carpeta en azul", () => {
  const hl = new OutputHighlighter(p);
  const out = hl.feed("hola\r\nadmin@equipo:/var/log$ ") + hl.flush();
  assert.equal(plain(out), "hola\r\nadmin@equipo:/var/log$ ");
  assert.ok(out.includes(`38;2;${p.ok}madmin`) && out.includes(`38;2;${p.title}m/var/log`));
});
test("no cambia ni un carácter y respeta los colores del programa", () => {
  for (const l of ["a 10.0.0.1 95% registered ext 2001", "Jan  2 10:11:12 h p: x", "IPv4 . . . : 10.0.0.1", "admin@h:~$ ls -l /tmp | grep 'a b'", "-rw-r--r-- 1 a b 1 Jan  2 10:11 x y"]) assert.equal(plain(colorLine(l, p)), l);
  const own = "\x1b[31mregistered\x1b[0m";
  assert.equal(colorLine(own, p), own);
});
