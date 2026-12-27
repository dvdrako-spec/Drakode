// 2.6: la isla: conectar, subir, Bitwarden, cortes de otra sesión, avisos y dos
// cosas a la vez, con el backend simulado.
// Uso: npm run build && node tests/ui/isla.mjs [carpeta-capturas]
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
  p.shot = (n) => out && p.screenshot({ path: join(out, `isla-${name}-${n}.png`) });
  p.calls = (cmd) => p.evaluate((c) => window.__calls.filter((x) => x[0] === c).map((x) => x[1]), cmd);
  p.conn = (ip) => p.locator(".conn-tree .conn-row", { hasText: ip }).first();
  p.toast = (t) => p.locator(".toast", { hasText: t }).first();
  return p;
}
const has = (p, sel, text) => p.locator(sel, { hasText: text }).first().waitFor();
const unlocked = { before: "window.__DRAKODE_UNLOCKED__ = true" };


const emit = (p, ev, d) => p.evaluate(([e, x]) => window.__DRAKODE_MOCK__.emit(e, x), [ev, d]);
/** En reposo solo se ve el número; el texto entero va en la etiqueta. */
const rest = (p, text) => p.locator(`.isla .isl-c:not(.out) .rest[aria-label^="${text}"]`).waitFor();
const box = (p) => p.locator(".isla").boundingBox();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** Dos sesiones SSH; la segunda, delante. */
const two = async (p) => {
  await p.conn("10.40.0.10").dblclick();
  await p.waitForFunction(() => window.__calls.filter((x) => x[0] === "term_open").length === 1);
  await p.conn("10.129.10.10").dblclick();
  await p.waitForFunction(() => window.__calls.filter((x) => x[0] === "term_open").length === 2);
  await rest(p, "2 sesiones");
};
const slow = `if (c === "sftp_connect") await new Promise((r) => { window.__go = r; });`;
const rdp = `if (c === "rdp_connect") { const id = (window.__r = (window.__r || 10) + 1); setTimeout(() => window.__DRAKODE_MOCK__.emit("rdp", { id, kind: "connected", width: 1280, height: 720, text: "" }), 300); return id; }`;
const ids = `if (c === "term_open") { window.__n = (window.__n || 0) + 1; return { id: window.__n, log: "" }; }`;

const tests = {
  // Conectar: los pasos de verdad, «dentro» y a reposo. En reposo cabe en la barra.
  async conectar() {
    const p = await open("conectar", slow + ids);
    // Sin nada abierto no ocupa sitio; al conectar, sale.
    await p.locator(".isl.cero").waitFor({ state: "hidden" });
    await p.conn("10.40.0.10").dblclick();
    await has(p, ".isla", "Conectando con MX-ONE");
    await wait(700);
    await p.shot("pasos");
    await emit(p, "conn-step", { id: "c5", step: "host", state: "ok", text: "" });
    await has(p, ".isla .isl-sub", /Acceso|acceso/);
    await p.evaluate(() => window.__go());
    await has(p, ".isla", "MX-ONE, dentro");
    await rest(p, "1 sesión");
    await wait(700);
    const b = await box(p);
    assert.ok(b.height === 32 && b.y + b.height <= 46, `en reposo cabe en la barra: ${JSON.stringify(b)}`);
    await p.shot("reposo");
  },

  // Se corta otra sesión: cuenta atrás en la isla y no en la que se tiene delante.
  async corte() {
    const p = await open("corte", ids);
    await two(p);
    await emit(p, "term", { id: 1, kind: "closed", dropped: true });
    await has(p, ".isla", "MX-ONE se ha cortado");
    await has(p, ".isla", /Se vuelve a probar en \d+ s/);
    await wait(600);
    await p.shot("otra");
    await has(p, ".isla", "MX-ONE ha vuelto");
    // La de delante: la franja de siempre, sin isla.
    await rest(p, "2 sesiones");
    await emit(p, "term", { id: 2, kind: "closed", dropped: true });
    await p.waitForSelector(".cut-strip");
    assert.equal(await p.locator(".isla", { hasText: "se ha cortado" }).count(), 0);
  },

  // Subir un archivo mientras se corta otra: dos cosas a la vez, y se recoge para no tapar.
  async dos() {
    const p = await open("dos", ids);
    await two(p);
    await p.locator(".act", { hasText: "" }).first().waitFor();
    const tr = (done, state = "running") => emit(p, "transfer", { id: 5, name: "copia.tar.gz", direction: "up", state, done, total: 100, speed: 10, message: "" });
    await tr(20);
    await has(p, ".isla", "copia.tar.gz");
    await emit(p, "term", { id: 1, kind: "closed", dropped: true });
    await p.waitForSelector(".isl-sat.on.bad");
    await tr(45);
    await has(p, ".isla", "45 %");
    await wait(600);
    await p.shot("burbuja");
    // A los 2 s la otra sesión vuelve y la isla lo dice 4 s; después se recoge sola.
    await has(p, ".isla", "MX-ONE ha vuelto");
    await p.waitForFunction(() => document.querySelector(".isla").offsetHeight === 32 && /copia\.tar\.gz.*45 %/.test(document.querySelector(".isla .isl-c:not(.out)")?.textContent || ""));
    await p.shot("recogida");
    await tr(100, "done");
    await has(p, ".isla", "Subido copia.tar.gz");
  },

  // Al tocarla: sesiones, en marcha y avisos. Esc la cierra y una sesión lleva a ella.
  async tocar() {
    const p = await open("tocar", ids);
    await two(p);
    await p.locator(".isla .rest").click();
    await p.getByRole("dialog", { name: "Lo que está en marcha" }).waitFor();
    await wait(700);
    await p.shot("abierta");
    await p.keyboard.press("Escape");
    await p.waitForSelector(".isl.rest");
    await p.locator(".isla .rest").click();
    await p.locator(".isl-pan .isl-f", { hasText: "MX-ONE" }).first().click();
    await p.waitForSelector(".isl.rest");
    await p.locator(".tb-tabs .tab.active", { hasText: "MX-ONE" }).waitFor();
    await p.locator(".isla .rest").click();
    await p.mouse.click(700, 700);
    await p.waitForSelector(".isl.rest");
  },

  // Bitwarden: abriendo, abierto y, al cerrarse solo, el botón para volver a abrirlo.
  async bitwarden() {
    const p = await open("bitwarden", `if (c === "bw_unlock") { await new Promise((r) => setTimeout(r, 900)); window.__bw = true; }
      if (c === "bw_lock") window.__bw = false;
      if ((c === "bw_state" || c === "bw_sync") && !a.team) return { ...(await old(c, a)), unlocked: !!window.__bw, minutesLeft: 30 };`);
    await p.locator(".tb-key").click();
    await p.locator(".menu button", { hasText: "Desbloquear…" }).first().click();
    const pw = p.locator(".dialog input[type=password]");
    await p.locator(".dialog input").first().waitFor();
    if (!(await pw.count())) {
      await p.locator(".dialog input").fill("prueba@ejemplo.com");
      await p.locator(".dialog .btn.primary").click();
    }
    await pw.fill("prueba");
    await p.locator(".dialog .btn.primary").click();
    await has(p, ".isla", "Desbloqueando");
    await has(p, ".isla", "Bitwarden abierto");
    await wait(600);
    await p.shot("abierto");
    await p.locator(".tb-key").click();
    await p.locator(".menu button", { hasText: "Bloquear ya" }).click();
    await has(p, ".isla", "Bitwarden bloqueado");
    await p.locator(".isla").getByRole("button", { name: "Desbloquear" }).waitFor();
  },

  // Con las pestañas hasta el centro, a la derecha y sin taparlas. Estrecha, igual.
  async muchas() {
    const p = await open("muchas", ids + rdp);
    await two(p);
    for (const ip of ["10.40.0.21", "10.129.10.20"]) await p.conn(ip).dblclick();
    await p.setViewportSize({ width: 820, height: 700 });
    await rest(p, "4 sesiones");
    await wait(900);
    const r = await p.evaluate(() => {
      const i = document.querySelector(".isla").getBoundingClientRect();
      const t = document.querySelector(".tb-more").getBoundingClientRect();
      const k = document.querySelector(".tb-key").getBoundingClientRect();
      return { left: i.left, right: i.right, tabs: t.right, key: k.left };
    });
    await p.shot("derecha");
    assert.ok(r.right <= r.key + 1 && r.left >= r.tabs - 1, `no tapa la llave ni las pestañas: ${JSON.stringify(r)}`);
  },

  // Un aviso encima de otro: el de debajo vuelve. Sobre una web, en una línea.
  async avisos() {
    const p = await open("avisos", ids);
    const fail = (id, name) => emit(p, "transfer", { id, name, direction: "up", state: "error", done: 0, total: 100, speed: 0, message: "No queda espacio en el disco del servidor, así que no se ha podido subir" });
    await fail(1, "primero.txt");
    await fail(2, "segundo.txt");
    await p.toast("segundo.txt").waitFor();
    assert.equal(await p.locator(".toast").count(), 1);
    await wait(600);
    await p.shot("largo");
    await p.toast("segundo.txt").getByRole("button", { name: "Cerrar aviso" }).click();
    await p.toast("primero.txt").waitFor();
    await p.conn("10.129.0.50").dblclick();
    await p.waitForFunction(() => window.__calls.some((x) => x[0] === "web_open"));
    await fail(3, "tercero.txt");
    await p.toast("tercero.txt").waitFor();
    await wait(800);
    const b = await box(p);
    assert.ok(b.y + b.height <= 46 && b.width <= 561, `sobre una web no baja de la barra: ${JSON.stringify(b)}`);
    await p.shot("web");
  },

  // En claro también es negra; y sin movimiento si los efectos están quitados.
  async claro() {
    const p = await open("claro", `if (c === "clip_write" || c === "copy") return null;${ids}`, { settings: { theme: "light", effects: "off" } });
    await two(p);
    await p.waitForSelector(".isl.still");
    await emit(p, "term", { id: 1, kind: "closed", dropped: true });
    await has(p, ".isla", "se ha cortado");
    assert.equal(await p.locator(".isla").evaluate((x) => getComputedStyle(x).backgroundColor), "rgb(0, 0, 0)");
    await p.shot("corte");
  },
};
const only = process.env.ONLY?.split(",");
const bad = [];
await Promise.all(Object.entries(tests).filter(([k]) => !only || only.includes(k)).map(async ([k, f]) => {
  try { await f(); } catch (e) { if (out) await pages[k]?.screenshot({ path: join(out, `fallo-${k}.png`) }).catch(() => {}); bad.push(`${k}: ${e.message}\n${(e.stack || "").split("\n").filter((l) => l.includes("isla.mjs")).slice(0, 2).join("\n")}`); }
}));
await browser.close();
server.close();
if (bad.length || errors.length) {
  console.error([...bad, ...errors].join("\n\n"));
  process.exit(1);
}
console.log("Isla: OK");
