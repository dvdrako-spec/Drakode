// Lo que lee la terminal para ayudar: cada regla con un caso que salta y otro parecido que no.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cdTo, commandName, failedUnits, knownError, plainHoles, worthRecalling, yesNo } from "../../src/termhelp.ts";

test("preguntas de sí o no", () => {
  assert.deepEqual(yesNo("Restart snmpd.service now? [y/N]"), { yes: "y", no: "N" });
  assert.deepEqual(yesNo("¿Desea continuar? [S/n] "), { yes: "S", no: "n" });
  assert.deepEqual(yesNo("Delete all? (yes/no): "), { yes: "yes", no: "no" });
  // Aceptar una huella no es un sí o no, y lo ya contestado tampoco pregunta.
  assert.equal(yesNo("Are you sure you want to continue connecting (yes/no/[fingerprint])? "), null);
  assert.equal(yesNo("Restart now? [y/N] y"), null);
  assert.equal(yesNo("[y/n]"), null);
  assert.equal(yesNo("admin@mx:~$ "), null);
});

test("errores con un siguiente paso", () => {
  const full = ["tar: Error is not recoverable: exiting now", "gzip: stdout: No space left on device"];
  assert.deepEqual(knownError("tar czf a.gz /etc", full), { kind: "disk" });
  assert.equal(knownError("cat /var/log/messages", full), null);
  assert.equal(knownError("sudo tail -n 40 /var/log/messages", full), null);
  assert.deepEqual(knownError("systemctl2 x", ["bash: /etc/x: Permission denied"]), { kind: "sudo", command: "sudo systemctl2 x" });
  assert.equal(knownError("mkdir /opt/x", ["mkdir: cannot create directory: Permission denied"], "root"), null);
  assert.equal(knownError("sudo mkdir /opt/x", ["mkdir: x: Permission denied"]), null);
  assert.equal(knownError("cd /root", ["bash: cd: /root: Permission denied"]), null);
  // Con redirección, sudo no llega al archivo.
  assert.equal(knownError("echo1 x > /etc/x", ["bash: /etc/x: Permission denied"]), null);
  assert.equal(knownError("ssh otro", ["admin@otro: Permission denied (publickey,password)."]), null);
});

test("lo último que ayuda a seguir", () => {
  const risky = (c) => /\breboot\b/.test(c);
  assert.deepEqual(worthRecalling(["clear;", "ls ;", "df -h;"], () => null), ["df -h"]);
  assert.deepEqual(worthRecalling(["ls", "cd /var", "reboot", "tail -f a.log", "tail -f a.log", "ls -l /opt", "df -h", "uptime"], risky), ["tail -f a.log", "ls -l /opt", "df -h"]);
  assert.equal(cdTo("/var/log/mxone"), "cd /var/log/mxone");
  assert.equal(cdTo("~/mis cosas"), "cd ~/'mis cosas'");
  assert.equal(cdTo("/a/$(reboot)"), "cd '/a/$(reboot)'");
  assert.equal(commandName("sudo LANG=C /usr/bin/tar czf x"), "tar");
});

test("servicios caídos", () => {
  assert.deepEqual(failedUnits("● snmpd.service loaded failed failed SNMP Daemon\nntp.service loaded failed failed NTP\n"), ["snmpd.service", "ntp.service"]);
  assert.deepEqual(failedUnits("bash: systemctl: command not found\n0 loaded units listed."), []);
});

test("un fragmento se escribe en la terminal sin huecos y con sus rutas enteras", () => {
  assert.equal(plainHoles('$log = "${1:C:\\Temp\\registro.log}"'), '$log = "C:\\Temp\\registro.log"');
  assert.equal(plainHoles("echo ${1:a\\}b} ${2}fin"), "echo a}b fin");
});
