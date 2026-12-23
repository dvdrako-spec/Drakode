// Prueba de la terminal: el texto se ve seguido (sin líneas ni horas entre
// comandos) y un clic en un comando lo sigue destacando con su salida.
// Uso: npm run build && node tests/ui/terminal.mjs [carpeta-capturas]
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

// Un equipo que repite lo que se escribe y contesta a «ls -l».
const mock = `${await readFile(resolve("tests/ui/mock.js"), "utf8")}
(() => {
  const prompt = "dany@pruebas:~$ ";
  const say = (id, data) => window.__DRAKODE_MOCK__.emit("term", { id, kind: "data", data: btoa(data) });
  const old = window.__TAURI_INTERNALS__.invoke;
  window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
    if (cmd === "term_open") {
      const r = await old(cmd, args);
      setTimeout(() => say(r.id, prompt), 100);
      return r;
    }
    if (cmd === "term_write") {
      say(args.id, args.data.replace("\\r", "\\r\\ntotal 224\\r\\n-rw-rw-r-- 1 dany dany 12582 Dec 13 23:44 notas.txt\\r\\ndrwxrwxr-x 7 dany dany  4096 Dec 18 19:44 receptor\\r\\n" + prompt));
      return null;
    }
    return old(cmd, args);
  };
})();`;

const browser = await chromium.launch();
const errors = [];
await Promise.all(["dark", "light"].map(async (theme) => {
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 700 }, deviceScaleFactor: out ? 2 : 1 });
  await ctx.addInitScript(`window.__DRAKODE_SETTINGS__ = { theme: "${theme}", termGpu: "off" };\n${mock}`);
  const p = await ctx.newPage();
  p.setDefaultTimeout(15000);
  p.on("pageerror", (e) => errors.push(e.message));
  await p.goto(`http://127.0.0.1:${server.address().port}/`);
  await p.waitForSelector(".titlebar");
  // Doble clic en el árbol: el buscador se carga al vuelo y perdería lo primero que se escribe.
  await p.getByTitle("MX-ONE - Cliente Ejemplo", { exact: true }).first().dblclick();
  const rows = p.locator(".term-host .xterm-rows > div");
  await rows.filter({ hasText: "dany@pruebas" }).first().waitFor();
  // Se aparta el ratón del árbol para que se cierre la ficha de la conexión.
  await p.mouse.move(900, 600);
  await p.waitForFunction(() => !document.querySelector(".conn-card"));
  await p.locator(".term-host .xterm-screen").click({ position: { x: 300, y: 300 } });
  for (let i = 1; i <= 3; i++) {
    await p.keyboard.type("ls -l");
    // El comando ya repetido en pantalla: al pulsar Intro la app lee esa línea.
    await p.waitForFunction((n) => [...document.querySelectorAll(".xterm-rows > div")].filter((r) => r.textContent.includes("$ ls -l")).length === n, i);
    await p.keyboard.press("Enter");
    await p.waitForFunction((n) => [...document.querySelectorAll(".xterm-rows > div")].filter((r) => r.textContent.includes("receptor")).length === n, i);
  }
  await p.mouse.move(600, 650);
  // El aviso «Conectado a…» se va a los 4 s y cambia el alto de la terminal.
  await p.waitForFunction(() => !document.querySelector(".term-banner").textContent);
  await p.waitForTimeout(200);
  if (out) await p.screenshot({ path: join(out, `terminal-${theme}.png`) });
  // Ni línea ni hora: nada dibujado encima de los comandos.
  assert.equal(await p.locator(".term-host .xterm-decoration").count(), 0, "no debe haber separadores entre comandos");

  // El clic en un comando lo destaca, y Esc vuelve.
  await rows.filter({ hasText: "ls -l" }).nth(1).click({ position: { x: 60, y: 8 }, force: true });
  await p.waitForSelector(".tb-card");
  assert.match(await p.locator(".tb-card").textContent(), /ls -l.*total 224.*receptor/s);
  if (out) await p.screenshot({ path: join(out, `terminal-destacado-${theme}.png`) });
  await p.keyboard.press("Escape");
  assert.equal(await p.locator(".tb-card").count(), 0);
  await ctx.close();
}));
await browser.close();
server.close();
assert.deepEqual(errors, []);
console.log("Terminal: OK");
