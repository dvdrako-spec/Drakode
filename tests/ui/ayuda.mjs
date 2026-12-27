// Avisos que ayudan (responder, ha terminado, por resolver, mientras no estabas)
// y ayuda al conectar (última vez, qué mirar, otros equipos, siguiente paso).
// Uso: npm run build && node tests/ui/ayuda.mjs [carpeta-capturas]
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";

const { chromium } = await import("playwright").catch(() => createRequire(import.meta.url)("playwright"));
const root = resolve(process.env.DIST || "dist");
const out = process.argv[2] && resolve(process.argv[2]);
if (out) await mkdir(out, { recursive: true });
const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png" };
const server = createServer(async (req, res) => {
  const p = join(root, new URL(req.url, "http://x").pathname.replace(/\/$/, "/index.html"));
  try {
    const body = await readFile(p);
    res.writeHead(200, { "content-type": mime[extname(p)] || "application/octet-stream" });
    res.end(body);
  } catch { res.writeHead(404); res.end(); }
}).listen(0);
const mock = await readFile(resolve("tests/ui/mock.js"), "utf8");
const browser = await chromium.launch();
const errors = [];
const pages = {};

/** `hook`: código que ve cada orden antes que mock.js (`c` el nombre, `a` los datos). */
async function open(name, hook = "", { settings = {}, before = "" } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: out ? 2 : 1 });
  await ctx.addInitScript(`${before};window.__DRAKODE_SETTINGS__ = ${JSON.stringify({ theme: process.env.THEME || "dark", termGpu: "off", ...settings })};\n${mock}
(() => {
  const old = window.__TAURI_INTERNALS__.invoke;
  window.__calls = [];
  window.__TAURI_INTERNALS__.invoke = async (c, a = {}) => { window.__calls.push([c, a]); ${hook}; return old(c, a); };
})();`);
  const p = await ctx.newPage();
  p.setDefaultTimeout(12000);
  p.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
  await p.goto(`http://127.0.0.1:${server.address().port}/`);
  await p.waitForSelector(".titlebar");
  await p.waitForSelector(".conn-tree .conn-row");
  pages[name] = p;
  p.shot = (n) => out && p.screenshot({ path: join(out, `ayuda-${name}-${n}.png`) });
  p.calls = (cmd) => p.evaluate((c) => window.__calls.filter((x) => x[0] === c).map((x) => x[1]), cmd);
  p.conn = (ip) => p.locator(".conn-tree .conn-row", { hasText: ip }).first();
  p.toast = (t) => p.locator(".toast", { hasText: t }).first();
  return p;
}
const has = (p, sel, text) => p.locator(sel, { hasText: text }).first().waitFor();
const unlocked = { before: "window.__DRAKODE_UNLOCKED__ = true" };


const emit = (p, ev, d) => p.evaluate(([e, x]) => window.__DRAKODE_MOCK__.emit(e, x), [ev, d]);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const opened = (p, n) => p.waitForFunction((k) => window.__calls.filter((x) => x[0] === "term_open").length === k, n);
/** Lo que llega de un equipo. */
const say = (p, id, text) => p.evaluate(([i, t]) => window.__say(i, t), [id, text]);
/** El reloj se adelanta sin esperar. */
const later = (p, min) => p.evaluate((m) => { window.__skew += m * 60000; }, min);
const wrote = (p) => p.evaluate(() => window.__typed.join(""));
const PROMPT = "admin@mx:/var/log/mxone$ ";

const clock = "window.__skew = 0; { const now = Date.now.bind(Date); Date.now = () => now() + window.__skew; }";
// Una terminal que repite lo que se escribe, como un equipo de verdad.
const shell = String.raw`
  window.__typed ||= [];
  window.__say ||= (id, t) => window.__DRAKODE_MOCK__.emit("term", { id, kind: "data", data: btoa(String.fromCharCode(...new TextEncoder().encode(t))) });
  if (c === "term_open") { const id = (window.__n = (window.__n || 0) + 1); setTimeout(() => window.__say(id, "${PROMPT}"), 60); return { id, log: "" }; }
  if (c === "term_write") { window.__typed.push(a.data); if (!a.data.startsWith("\x1b")) window.__say(a.id, a.data.replace("\r", "\r\n")); return null; }`;
const HIST = `if (c === "load_store" && a.name === "historial-comandos") return { "Hospital Norte": ["tail -f trunk.log", "ls", "reboot", "systemctl status snmpd"].map((cmd, i) => ({ cmd, host: "MX-ONE - Hospital Norte", at: Date.now() - 7 * 86400000 - i })) };
  if (c === "load_store" && a.name === "ultima-vez") return { c5: { dir: "/var/log/mxone", at: Date.now() - 7 * 86400000 } };`;
const start = (name, hook = "", o = {}) => open(name, shell + hook, { ...o, before: clock });
/** Escribe un comando en la terminal de delante. */
const type = async (p, cmd) => {
  await p.locator(".term-tab:visible .xterm-screen").click({ position: { x: 300, y: 300 } });
  await p.keyboard.type(cmd);
  await p.waitForFunction((t) => [...document.querySelectorAll(".xterm-rows > div")].some((r) => r.textContent.includes(t)), cmd);
  await p.keyboard.press("Enter");
};
const isla = (p, text) => has(p, ".isla .isl-c:not(.out)", text);

const tests = {
  // Una pregunta en otra pestaña se contesta desde el aviso, y solo si sigue siendo la misma.
  async responder() {
    const p = await start("responder");
    await p.conn("10.40.0.10").dblclick();
    await opened(p, 1);
    await p.conn("10.129.10.10").dblclick();
    await opened(p, 2);
    await wait(500);
    await say(p, 1, "\r\nRestart snmpd.service now? [y/N] ");
    await isla(p, "espera respuesta");
    await isla(p, "Restart snmpd.service now? [y/N]");
    await wait(600);
    await p.shot("pregunta");
    // Recogida, al tocarla vuelve con sus botones.
    await later(p, 1);
    await say(p, 2, " ");
    await p.waitForTimeout(100);
    await p.evaluate(() => dispatchEvent(new Event("resize")));
    await p.locator(".isla").getByRole("button", { name: "Responder y" }).click();
    await p.waitForFunction(() => window.__typed.join("").endsWith("y\r"));
    assert.ok(await p.evaluate(() => window.__calls.some(([c, a]) => c === "term_write" && a.id === 1 && a.data === "y\r")), "va a la sesión que preguntaba");
    await say(p, 1, "\r\nPassword: ");
    await isla(p, "pide la contraseña");
    assert.equal(await p.locator(".isla").getByRole("button", { name: /Responder/ }).count(), 0);
    // La pregunta cambia justo antes del clic: no se contesta.
    await say(p, 1, "\r\nBorrar A? [y/N] ");
    await isla(p, "Borrar A?");
    await say(p, 1, "\r\nBorrar todo? [y/N] ");
    await wait(80);
    const n = (await wrote(p)).length;
    await p.locator(".isla").getByRole("button", { name: "Responder y" }).click();
    await has(p, ".isla", "La pregunta ha cambiado");
    assert.equal((await wrote(p)).slice(n).includes("y\r"), false);
  },

  // Un comando de 4 minutos acaba en otra pestaña; uno corto no dice nada.
  async terminado() {
    const p = await start("terminado", `if (c === "clip_write" || c === "copy") { window.__clip = a; return null; }`);
    await p.conn("10.40.0.10").dblclick();
    await opened(p, 1);
    await wait(500);
    await type(p, "tar czf copia.gz /etc");
    await p.conn("10.129.10.10").dblclick();
    await opened(p, 2);
    await wait(1200);
    assert.equal(await p.locator(".isla", { hasText: "ha terminado" }).count(), 0);
    await later(p, 4);
    await say(p, 1, `copia.gz 2,1G\r\n${PROMPT}`);
    await isla(p, "tar ha terminado en MX-ONE de Hospital Norte");
    await isla(p, /4 min \d+ s\. Última línea: copia\.gz 2,1G/);
    await wait(600);
    await p.shot("aviso");
    await p.locator(".isla").getByRole("button", { name: "Ver", exact: true }).click();
    await p.locator(".tb-tabs .tab.active", { hasText: "Hospital" }).waitFor();
    await type(p, "sleep 2");
    await p.locator(".tb-tabs .tab", { hasText: "Cliente" }).first().click();
    await say(p, 1, PROMPT);
    await wait(1100);
    assert.equal(await p.locator(".isla", { hasText: "sleep ha terminado" }).count(), 0);
  },

  // Lo que falla se queda con su botón y, al arreglarse, pasa a resuelto.
  async pendiente() {
    const p = await start("pendiente");
    const tr = (state, done) => emit(p, "transfer", { id: 5, name: "config.zip", direction: "up", state, done, total: 100, speed: 0, message: state === "error" ? "Se cortó la conexión." : "", canOverwrite: false });
    await tr("running", 62);
    await tr("error", 62);
    await p.locator(".toast .t-x").first().click();
    await p.locator(".isla .isl-pend", { hasText: "1" }).waitFor();
    await p.locator(".isla .rest").click();
    await has(p, ".isl-pan", "config.zip no se ha subido");
    await has(p, ".isl-pan", "Se quedó al 62 %");
    await wait(600);
    await p.shot("lista");
    await p.locator(".isl-pan").getByRole("button", { name: "Reintentar" }).click();
    await p.waitForFunction(() => window.__calls.some((x) => x[0] === "transfer_resume" && x[1].id === 5));
    await tr("running", 80);
    await tr("done", 100);
    await p.waitForFunction(() => !document.querySelector(".isla .isl-pend"));
    await p.evaluate(() => { window.__skew += 60000; });
    await p.locator(".isla .rest").click();
    await has(p, ".isl-pan", "Resuelto hoy");
    await has(p, ".isl-pan", "config.zip subido");
  },

  // Al volver tras un rato: qué pasó, sin quitar el teclado a la sesión.
  async ausente() {
    const p = await start("ausente");
    await p.conn("10.40.0.10").dblclick();
    await opened(p, 1);
    await wait(500);
    await type(p, "tar czf copia.gz /etc");
    await later(p, 10);
    await say(p, 1, `copia.gz 2,1G\r\nsnmpd: failed to bind\r\n${PROMPT}`);
    await wait(1200);
    await later(p, 20);
    assert.equal(await p.locator(".isl-r.away").count(), 0);
    await p.mouse.move(700, 500);
    await has(p, ".isl-r.away", "Mientras no estabas, de");
    await has(p, ".isl-r.away", "tar terminó en MX-ONE");
    await has(p, ".isl-r.away", "Un error nuevo en MX-ONE");
    await has(p, ".isl-r.away", "1 sesión sigue conectada");
    assert.ok(await p.evaluate(() => document.activeElement?.classList.contains("xterm-helper-textarea")), "el teclado sigue en la sesión");
    await wait(600);
    await p.shot("resumen");
    await p.locator(".isl-r.away").getByRole("button", { name: "Ir a la línea" }).click();
    await p.waitForFunction(() => !document.querySelector(".isl-c:not(.out) .away"));
    // Un rato corto no se cuenta.
    await later(p, 5);
    await say(p, 1, "otra: failed\r\n");
    await wait(300);
    await p.mouse.move(600, 400);
    await wait(300);
    assert.equal(await p.locator(".isl-c:not(.out) .isl-r.away").count(), 0);
  },

  // Al entrar: carpeta y comandos de la última vez. Se escriben sin ejecutar.
  async ultima() {
    const p = await start("ultima", HIST);
    await p.conn("10.40.0.10").dblclick();
    const dock = p.locator(".dock");
    await dock.waitFor();
    await has(p, ".dock", "/var/log/mxone");
    assert.deepEqual(await dock.locator(".mono").allTextContents(), ["tail -f trunk.log", "systemctl status snmpd"]);
    await p.mouse.move(800, 300);
    await wait(900);
    await p.shot("ficha");
    await dock.getByRole("button", { name: "Volver a la carpeta" }).click();
    await p.waitForFunction(() => window.__typed.join("").endsWith("cd /var/log/mxone"));
    assert.equal(await dock.count(), 0);
    assert.equal((await wrote(p)).includes("\r"), false, "no se ejecuta");
    assert.equal(await p.evaluate(() => window.__calls.some((x) => x[0] === "ssh_exec" || x[0] === "disk_volumes")), false, "no se mira el equipo sin pedirlo");
  },
  // Si se escribe, se quita.
  async escribir() {
    const p = await start("escribir", HIST);
    await p.conn("10.40.0.10").dblclick();
    await p.locator(".dock").waitFor();
    await p.locator(".term-tab:visible .xterm-screen").click({ position: { x: 300, y: 60 } });
    await p.keyboard.type("l");
    await p.locator(".dock").waitFor({ state: "detached" });
  },

  // Con «Mirar el equipo al entrar»: solo lo que está mal.
  async mirar() {
    const p = await start("mirar", `if (c === "disk_volumes") return [{ mount: "/var", total: 100e9, used: 95e9, free: 4e9 }, { mount: "/", total: 100e9, used: 40e9, free: 60e9 }];
      if (c === "ssh_exec") return { code: 0, output: "snmpd.service loaded failed failed SNMP", timedOut: false };`, { settings: { lookAround: true } });
    await p.conn("10.40.0.10").dblclick();
    await has(p, ".dock", "Dos cosas que mirar en este equipo");
    await has(p, ".dock", "/var está al 96 %");
    assert.equal(await p.locator(".dock .dock-r").count(), 2);
    await p.mouse.move(800, 300);
    await wait(900);
    await p.shot("ficha");
    await p.locator(".dock").getByRole("button", { name: "Ver por qué" }).click();
    await p.waitForFunction(() => window.__typed.join("").endsWith("systemctl status snmpd.service --no-pager"));
  },

  // No conecta: ¿el equipo o la red?
  async red() {
    const fail = `if (c === "sftp_connect") throw { code: "timeout", message: "MX-ONE no contesta en el puerto 22" };`;
    const none = await start("red", `${fail} if (c === "test_probe") return { ok: false, ms: 0, error: "" };`);
    await none.conn("10.40.0.10").dblclick();
    await has(none, ".cs-near", "No contesta ninguno de los 3 equipos de Hospital Norte.");
    assert.equal(await none.locator(".cs-near li").count(), 3);
    await none.mouse.move(800, 640);
    await wait(900);
    await none.shot("vpn");
  },
  async equipo() {
    const p = await start("equipo", `if (c === "sftp_connect") throw { code: "timeout", message: "MX-ONE no contesta en el puerto 22" }; if (c === "test_probe") return { ok: a.host !== "10.40.0.10", ms: 9, error: "" };`);
    await p.conn("10.40.0.10").dblclick();
    await has(p, ".cs-near", "Los otros 2 equipos de Hospital Norte sí contestan.");
  },
  // Contraseña mal: no es cosa de la red y no se prueba nada.
  async clave() {
    const p = await start("clave", `if (c === "sftp_connect") throw { code: "hostkey_changed", message: "La huella ha cambiado" };`);
    await p.conn("10.40.0.10").dblclick();
    await wait(1500);
    assert.equal(await p.locator(".cs-near").count(), 0);
  },

  // Del error al siguiente paso.
  async error() {
    const p = await start("error");
    await p.conn("10.40.0.10").dblclick();
    await opened(p, 1);
    await wait(500);
    await type(p, "tar czf c.gz /etc");
    await say(p, 1, `gzip: stdout: No space left on device\r\n${PROMPT}`);
    await isla(p, "No queda sitio en el disco");
    await p.locator(".isla").getByRole("button", { name: "Ver qué lo llena" }).waitFor();
    await wait(600);
    await p.shot("disco");
    await type(p, "mkdir /opt/x");
    await say(p, 1, `mkdir: cannot create directory '/opt/x': Permission denied\r\n${PROMPT}`);
    await isla(p, "Hacen falta permisos");
    await p.locator(".isla").getByRole("button", { name: "Escribirlo con sudo" }).click();
    await p.waitForFunction(() => window.__typed.join("").endsWith("sudo mkdir /opt/x"));
    await p.locator(".term-tab:visible .xterm-screen").click({ position: { x: 300, y: 300 } });
    await p.keyboard.press("Control+c");
    await say(p, 1, `\r\n${PROMPT}`);
    await type(p, "cat messages");
    await say(p, 1, `gzip: stdout: No space left on device\r\n${PROMPT}`);
    await wait(1100);
    assert.equal(await p.locator(".isla .isl-c:not(.out)", { hasText: "No queda sitio" }).count(), 0, "leer un log no es tener el error");
  },
};
const only = process.env.ONLY?.split(",");
const bad = [];
await Promise.all(Object.entries(tests).filter(([k]) => !only || only.includes(k)).map(async ([k, f]) => {
  try { await f(); } catch (e) { if (out) await pages[k]?.screenshot({ path: join(out, `fallo-${k}.png`) }).catch(() => {}); bad.push(`${k}: ${e.message}\n${(e.stack || "").split("\n").filter((l) => l.includes("ayuda.mjs")).slice(0, 2).join("\n")}`); }
}));
await browser.close();
server.close();
if (bad.length || errors.length) {
  console.error([...bad, ...errors].join("\n\n"));
  process.exit(1);
}
console.log("Ayuda: OK");
