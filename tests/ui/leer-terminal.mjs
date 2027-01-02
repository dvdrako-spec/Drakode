// Leer salidas en la terminal: filtrar líneas, marcar lo repetido y pasarlas al editor.
// Uso: npm run build && node tests/ui/leer-terminal.mjs [carpeta-capturas]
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

const prompt = "mxone@MX1:~$ ";
const log = [];
for (let i = 0; i < 60; i++) {
  log.push(`12:${String(i).padStart(2, "0")} INFO  trunk ${i} registrado en 10.129.10.${i % 3 ? 1 : 10}`);
  if (i % 12 === 5) log.push(`12:${i} ERROR sin respuesta de 10.129.10.1 (conexion ${i})`);
}
log.push(`12:59 ERROR ${"larga ".repeat(40)}10.129.10.1 fin`);
const mock = `${await readFile(resolve("tests/ui/mock.js"), "utf8")}
(() => {
  const old = window.__TAURI_INTERNALS__.invoke;
  window.__say = (data) => window.__DRAKODE_MOCK__.emit("term", { id: 1, kind: "data", data: btoa(data) });
  window.__sent = [];
  window.__clip = [];
  window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
    if (cmd === "term_write") window.__sent.push(args.data);
    if (/clip/i.test(cmd)) { window.__clip.push(args?.text); return cmd.includes("read") ? "" : true; }
    const r = await old(cmd, args);
    if (cmd === "term_open") setTimeout(() => window.__say(${JSON.stringify(`${prompt}cat trunk.log\r\n${log.join("\r\n")}\r\n${prompt}`)}), 100);
    return r;
  };
})();`;

const browser = await chromium.launch();
const errors = [];
await Promise.all(["dark", "light"].map(async (theme) => {
  const ctx = await browser.newContext({ viewport: { width: 1262, height: 700 }, deviceScaleFactor: out ? 2 : 1 });
  await ctx.addInitScript(`window.__DRAKODE_SETTINGS__ = { theme: "${theme}", termGpu: "off" };\n${mock}`);
  const p = await ctx.newPage();
  p.setDefaultTimeout(15000);
  p.on("pageerror", (e) => errors.push(e.message));
  const shot = (n) => out && p.screenshot({ path: join(out, `leer-${n}-${theme}.png`) });
  await p.goto(`http://127.0.0.1:${server.address().port}/`);
  await p.waitForSelector(".titlebar");
  await p.getByTitle("MX-ONE - Cliente Ejemplo", { exact: true }).first().dblclick();
  const rows = p.locator(".term-host .xterm-rows > div");
  await rows.filter({ hasText: "larga" }).first().waitFor();
  await p.mouse.move(900, 600);
  await p.waitForFunction(() => !document.querySelector(".conn-card") && !document.querySelector(".term-banner").textContent);
  await p.waitForTimeout(200);

  // Doble clic en una IP: se marcan las demás, no las que solo empiezan igual.
  const pick = async (row, word) => {
    const box = await row.boundingBox();
    const scr = await p.locator(".term-host .xterm-screen").boundingBox();
    const cols = await p.evaluate(() => Number(/(\d+) × /.exec(document.body.textContent)?.[1]) || 0);
    const text = await row.textContent();
    const cw = cols ? scr.width / cols : 9;
    await p.mouse.dblclick(scr.x + (text.indexOf(word) + 2.5) * cw, box.y + box.height / 2);
  };
  await pick(rows.filter({ hasText: "ERROR sin" }).last(), "10.129.10.1");
  await p.waitForSelector(".tr-hits i");
  // Según el ancho, una IP puede quedar partida entre dos filas: entonces lleva dos marcas.
  const marcas = () => p.evaluate(() => {
    const rows = [...document.querySelectorAll(".term-host .xterm-rows > div")].map((r) => r.textContent);
    const cols = Number(/(\d+) × /.exec(document.body.textContent)[1]);
    const n = (t) => (t.match(/10\.129\.10\.1(?!\d)/g) || []).length;
    let want = -1;
    rows.forEach((t, i) => {
      want += n(t);
      const next = rows[i + 1];
      if (next === undefined || t.length < cols) return;
      // Solo lo que cruza el salto: diez letras de cada lado.
      want += 2 * n(t.slice(cols - 10, cols) + next.slice(0, 10));
    });
    return [document.querySelectorAll(".tr-hits i").length, want];
  });
  let m = await marcas();
  for (let i = 0; i < 20 && m[0] !== m[1]; i++) { await p.waitForTimeout(100); m = await marcas(); }
  assert.equal(m[0], m[1], "todas las IP enteras menos la seleccionada");
  // El recuadro cae justo encima de su texto.
  const cover = await p.evaluate(() => {
    const i = document.querySelector(".tr-hits i").getBoundingClientRect();
    const row = [...document.querySelectorAll(".xterm-rows > div")].find((r) => Math.abs(r.getBoundingClientRect().top - i.top) < 2);
    const cw = document.querySelector(".xterm-screen").getBoundingClientRect().left;
    const n = Math.round(i.width / 11 * 100) / 100;
    return row.textContent.slice(Math.round((i.left - cw) / n), Math.round((i.right - cw) / n));
  });
  assert.equal(cover, "10.129.10.1");
  await shot("repetidas");

  // Ctrl+F con lo seleccionado y «Filtrar».
  await p.keyboard.press("Control+f");
  const input = p.locator(".term-find input");
  assert.equal(await input.inputValue(), "10.129.10.1");
  await input.fill("conexión");
  await p.waitForFunction(() => /^\d+ de 5$/.test(document.querySelector(".term-find .find-count").textContent));
  await p.locator(".term-find .chip", { hasText: "Filtrar" }).click();
  await input.fill("error");
  await p.waitForFunction(() => document.querySelectorAll(".tr-row").length === 6);
  assert.equal(await p.locator(".term-find .find-count").textContent(), "6 líneas");
  assert.match(await p.locator(".tr-row").last().textContent(), /larga.*10\.129\.10\.1 fin/, "la línea partida por el ancho sale entera");
  await shot("filtro");
  // Lo que llega entra solo.
  await p.evaluate(() => window.__say("\r\n13:00 ERROR nuevo\r\n13:01 INFO nada\r\n"));
  await p.waitForFunction(() => document.querySelectorAll(".tr-row").length === 7);
  await p.locator(".term-find .chip", { hasText: "Copiar" }).click();
  await p.waitForFunction(() => window.__clip.some((t) => t?.split("\n").length === 7));
  // Expresión a medio escribir.
  await p.locator(".term-find .chip", { hasText: ".*" }).click();
  await input.fill("(");
  await p.waitForFunction(() => document.querySelector(".find-count").textContent === "Expresión no válida" && !document.querySelector(".tr-view"));
  await p.locator(".term-find .chip", { hasText: ".*" }).click();
  await input.fill("conexion 17");
  // Clic en una línea: vuelve a la terminal, en esa línea.
  await p.locator(".tr-row").click();
  assert.equal(await p.locator(".tr-view").count(), 0);
  await rows.filter({ hasText: "conexion 17" }).waitFor();
  assert.ok(await p.locator(".term-find").isHidden());
  await shot("ir");
  // Nada de esto se ha escrito en el equipo.
  assert.deepEqual(await p.evaluate(() => window.__sent), []);

  // Las líneas filtradas, al editor.
  await p.keyboard.press("Control+f");
  await input.fill("error");
  await p.locator(".term-find .chip", { hasText: "Filtrar" }).click();
  await p.locator(".term-find .chip", { hasText: "Abrir en el editor" }).click();
  await p.waitForSelector(".cm-content");
  assert.equal(await p.locator(".cm-line").filter({ hasText: "ERROR" }).count(), 7);
  assert.match(await p.locator(".tab.active").textContent(), /Salida de MX-ONE/);
  await shot("editor");
  // Al cerrarla no pide guardar.
  await p.keyboard.press("Control+w");
  await p.waitForFunction(() => !document.querySelector(".cm-content"));
  assert.equal(await p.locator(".dialog").count(), 0);

  // Al volver sigue el filtro y lo que se teclea va a la barra, no al equipo que no se ve.
  await p.waitForFunction(() => document.activeElement?.closest(".term-find"));
  await p.evaluate(() => document.querySelector(".xterm-helper-textarea").focus());
  await p.keyboard.type("s");
  assert.ok(await p.evaluate(() => !!document.activeElement?.closest(".term-find")));
  assert.deepEqual(await p.evaluate(() => window.__sent), []);
  await p.keyboard.press("Escape");
  assert.equal(await p.locator(".tr-view").count(), 0);
  // Cerrado el filtro, se vuelve a escribir en el equipo.
  await p.keyboard.type("x");
  assert.deepEqual(await p.evaluate(() => window.__sent), ["x"]);

  // La salida entera, desde el menú.
  await p.locator(".term-host").click({ button: "right", modifiers: ["Control"], position: { x: 300, y: 200 } });
  await p.getByText("Abrir la salida en el editor", { exact: true }).click();
  await p.waitForSelector(".cm-content");
  assert.ok(await p.locator(".cm-line", { hasText: "13:01 INFO nada" }).count(), "se abre por el final");
  await ctx.close();
}));

// Un programa a pantalla completa que captura el ratón (Claude Code) copia por su cuenta con OSC 52.
{
  const ctx = await browser.newContext({ viewport: { width: 1262, height: 700 } });
  await ctx.addInitScript(`window.__DRAKODE_SETTINGS__ = { termGpu: "off" };\n${mock}`);
  const p = await ctx.newPage();
  p.setDefaultTimeout(15000);
  p.on("pageerror", (e) => errors.push(e.message));
  await p.goto(`http://127.0.0.1:${server.address().port}/`);
  await p.getByTitle("MX-ONE - Cliente Ejemplo", { exact: true }).first().dblclick();
  const rows = p.locator(".term-host .xterm-rows > div");
  await rows.filter({ hasText: "larga" }).first().waitFor();
  await p.waitForFunction(() => !document.querySelector(".conn-card") && !document.querySelector(".term-banner").textContent);
  const say = (d) => p.evaluate((x) => window.__say(x), d);
  const clip = () => p.evaluate(() => window.__clip.splice(0));
  await say("\x1b[?1049h\x1b[2J\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[4;1Hhola desde el programa");
  await rows.filter({ hasText: "hola desde" }).waitFor();
  await clip();
  const b64 = Buffer.from("línea 1\nlínea 2").toString("base64");
  // Partida en dos trozos.
  await say(`\x1b]52;c;${b64.slice(0, 7)}`);
  await say(`${b64.slice(7)}\x07`);
  await p.getByText(/^Copiado desde /).waitFor();
  assert.deepEqual(await clip(), ["línea 1\nlínea 2"]);
  // Con Mayús se sigue seleccionando a mano.
  const box = await rows.nth(3).boundingBox();
  await p.keyboard.down("Shift");
  await p.mouse.move(box.x + 2, box.y + box.height / 2);
  await p.mouse.down();
  await p.mouse.move(box.x + 120, box.y + box.height / 2, { steps: 5 });
  await p.mouse.up();
  await p.keyboard.up("Shift");
  assert.match((await clip()).join(), /^hola desde/);
  await p.keyboard.press("Control+c");
  await clip();
  // Ni sin selección, ni preguntando, ni desde una pestaña de fondo se toca.
  await p.evaluate(() => { window.__sent.length = 0; });
  await p.keyboard.press("Control+Shift+C");
  await say("\x1b]52;c;?\x07");
  await p.waitForTimeout(300);
  assert.deepEqual(await clip(), []);
  assert.deepEqual(await p.evaluate(() => window.__sent), [], "no se contesta al equipo");
  await p.keyboard.press("Control+Shift+D");
  await p.waitForFunction(() => document.querySelectorAll(".tab").length === 2);
  await p.waitForTimeout(300);
  await p.evaluate(() => { window.__sent.length = 0; });
  await say(`\x1b]52;c;${b64}\x07`);
  await p.waitForTimeout(300);
  assert.deepEqual(await clip(), []);
  assert.deepEqual(await p.evaluate(() => window.__sent), [], "no se contesta al equipo");
  await ctx.close();
}

// Con el historial lleno (20.000 líneas) no se atasca y copiar las lleva todas.
{
  const ctx = await browser.newContext({ viewport: { width: 1262, height: 700 } });
  await ctx.addInitScript(`window.__DRAKODE_SETTINGS__ = { termGpu: "off" };\n${mock}`);
  const p = await ctx.newPage();
  p.on("pageerror", (e) => errors.push(e.message));
  await p.goto(`http://127.0.0.1:${server.address().port}/`);
  await p.getByTitle("MX-ONE - Cliente Ejemplo", { exact: true }).first().dblclick();
  await p.locator(".xterm-rows > div", { hasText: "larga" }).first().waitFor();
  await p.evaluate(() => { for (let k = 0; k < 25; k++) window.__say(Array.from({ length: 1000 }, (_, i) => `linea ${k * 1000 + i} ERROR algo\r\n`).join("")); });
  await p.locator(".xterm-rows > div", { hasText: "linea 24999" }).first().waitFor({ timeout: 60000 });
  await p.keyboard.press("Control+f");
  await p.locator(".term-find input").fill("error");
  const t0 = Date.now();
  await p.locator(".term-find .chip", { hasText: "Filtrar" }).click();
  await p.waitForSelector(".tr-note");
  const ms = Date.now() - t0;
  assert.equal(await p.locator(".tr-row").count(), 1500);
  console.log(`Filtrar 20.000 líneas: ${ms} ms`);
  assert.ok(ms < 3000);
  await ctx.close();
}
await browser.close();
server.close();
assert.deepEqual(errors, []);
console.log("Leer la terminal: OK");
