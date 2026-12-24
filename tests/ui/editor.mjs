// Prueba del editor y de los registros grandes: buscar sin tildes, marcar
// líneas con color, ver solo las marcadas, y que la selección no tape el texto.
// Uso: npm run build && node tests/ui/editor.mjs [carpeta-capturas]
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";

const { chromium } = await import("playwright").catch(() => createRequire(import.meta.url)("playwright"));
const root = resolve("dist");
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

const correo = Array.from({ length: 400 }, (_, i) => i % 3 === 0
  ? `2026-03-20 20:${String(i % 60).padStart(2, "0")}:50.188 delivery ${i}: deferral: Connected_to_127.0.0.1_but_greeting_failed./Remote_host_said:_451_Could_not_authenticate_the_sender_domain_please_try_again_later/`
  : i % 3 === 1 ? `2026-03-20 20:32:29.686 status: local 0/10 remote ${i % 2}/20` : `2026-03-20 22:20:35.738 starting delivery ${i}: msg 68202768 to remote ana@ejemplo.es`);
const nota = ["# Cambio programado", "", "## Vuelta atrás", "cómo deshacerlo", "como siempre", "Ruta C:\\nuevo\\log.txt", "año y ano", "fin"];

const mock = `${await readFile(resolve("tests/ui/mock.js"), "utf8")}
(() => {
  const files = { "correo.txt": ${JSON.stringify(correo)}, "nota.md": ${JSON.stringify(nota)} };
  const log = ${JSON.stringify(correo)};
  let hits = null;
  const line = (n) => ({ n: n + 1, text: log[n] });
  const extra = {
    "plugin:dialog|open": () => [window.__OPEN__],
    read_text_file: ({ path }) => { const l = files[path.split("\\\\").pop()]; return { text: l.join("\\n"), encoding: "utf-8", eol: "LF", path, binary: false, size: 1, modified: 1 }; },
    stat_path: () => ({ exists: true, dir: false, size: 1, modified: 1 }),
    log_open_local: ({ path }) => ({ id: 1, lines: log.length, size: 90000, ms: 3, display: path }),
    log_filter: ({ pattern, isRegex, case: cs, invert }) => {
      if (!pattern) { hits = null; return { matched: log.length, total: log.length, errors: 0, warnings: 0, ms: 1 }; }
      const re = new RegExp(isRegex ? pattern : pattern.replace(/[.*+?^$\{}()|[\\]\\\\]/g, "\\\\$&"), cs ? "u" : "iu");
      hits = log.map((_, i) => i).filter((i) => re.test(log[i]) !== invert);
      return { matched: hits.length, total: log.length, errors: 0, warnings: 0, ms: 1 };
    },
    log_lines: ({ start, count, filtered }) => (filtered && hits ? hits : log.map((_, i) => i)).slice(start, start + count).map(line),
    profiles_load: () => [],
    log_close: () => null,
  };
  const old = window.__TAURI_INTERNALS__.invoke;
  window.__TAURI_INTERNALS__.invoke = async (cmd, args) => (extra[cmd] ? extra[cmd](args || {}) : old(cmd, args));
})();`;

// Playwright esconde las barras de desplazamiento por defecto.
const browser = await chromium.launch({ ignoreDefaultArgs: ["--hide-scrollbars"] });
const errors = [];
for (const theme of ["dark", "light"]) {
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: out ? 2 : 1 });
  await ctx.addInitScript(`window.__DRAKODE_SETTINGS__ = { theme: "${theme}", wrap: false };\n${mock}`);
  const p = await ctx.newPage();
  p.setDefaultTimeout(4000);
  p.on("pageerror", (e) => errors.push(e.message));
  await p.goto(`http://127.0.0.1:${server.address().port}/`);
  await p.waitForSelector(".titlebar");
  await p.waitForTimeout(500);
  const shot = async (name) => { await p.waitForTimeout(200); if (out) await p.screenshot({ path: join(out, `${name}-${theme}.png`) }); };
  const open = async (path) => { await p.evaluate((x) => { window.__OPEN__ = x; }, path); await p.keyboard.press("Control+o"); await p.waitForTimeout(500); };
  const lines = () => p.locator(".cm-line").allTextContents();
  const visibleNums = () => p.locator(".cm-lineNumbers .cm-gutterElement").evaluateAll((e) => e.filter((x) => x.style.visibility !== "hidden" && x.offsetHeight).map((x) => x.textContent));
  const goTo = async (n) => { await p.keyboard.press("Control+g"); await p.waitForTimeout(150); await p.keyboard.type(String(n)); await p.keyboard.press("Enter"); await p.waitForTimeout(150); };

  // ----- buscar sin tildes -----
  await open("C:\\d\\nota.md");
  await p.keyboard.press("Control+f");
  await p.waitForTimeout(100);
  const count = p.locator(".find .count");
  const search = async (q) => { await p.locator('.find input[aria-label="Buscar"]').fill(q); await p.waitForTimeout(80); return count.textContent(); };
  assert.equal(await search("como"), "1 de 2");
  assert.equal(await search("AÑO"), "1 de 1");
  assert.equal(await search("C:\\nuevo"), "1 de 1");
  await search("como");
  await p.locator(".find .chip", { hasText: "Tildes" }).click();
  assert.equal(await count.textContent(), "1", "con «Tildes» solo sale la escrita igual");
  await p.locator(".find .chip", { hasText: "Tildes" }).click();
  await p.locator(".find .chip", { hasText: "Lista" }).click();
  assert.equal(await p.locator(".find-list button").count(), 2);
  await shot("1-buscar");
  await p.locator(".find .chip", { hasText: "Filtrar" }).click();
  assert.deepEqual(await lines(), ["cómo deshacerlo", "como siempre"]);
  assert.deepEqual(await visibleNums(), ["4", "5"]);
  await p.locator(".cm-colorbar .chip", { hasText: "Ver todo" }).click();
  assert.equal((await lines()).length, nota.length);
  assert.equal(await p.locator(".find .chip", { hasText: "Filtrar" }).getAttribute("aria-pressed"), "false");
  await p.locator(".find .chip", { hasText: "Lista" }).click();
  // Reemplazar distingue tildes: «cómo» no se toca.
  await p.keyboard.press("Control+h");
  await p.waitForTimeout(100);
  await search("como");
  await p.locator('.find input[aria-label="Reemplazar por"]').fill("a $1");
  await p.locator(".find .btn", { hasText: "Todo" }).click();
  assert.deepEqual((await lines()).slice(3, 5), ["cómo deshacerlo", "a $1 siempre"]);
  await p.keyboard.press("Escape");

  // ----- marcar líneas y ver solo las marcadas -----
  await open("C:\\d\\correo.txt");
  await goTo(4);
  for (let i = 0; i < 2; i++) await p.keyboard.press("Shift+ArrowDown");
  await p.keyboard.press("Control+1"); // 4 y 5 (la 6 solo se toca al principio)
  await goTo(10);
  await p.keyboard.press("Control+2");
  await goTo(300);
  await p.keyboard.press("Control+1");
  await p.keyboard.press("Control+9");
  assert.deepEqual(await visibleNums(), ["4", "5", "10", "300"]);
  await shot("2-solo-marcadas");
  await p.locator('.cm-colorbar .chip[aria-label^="Solo amarillo"]').click();
  assert.deepEqual(await visibleNums(), ["4", "5", "300"]);
  const before = await lines();
  await p.keyboard.press("Control+a");
  await p.keyboard.type("x");
  await p.keyboard.press("Delete");
  assert.deepEqual(await lines(), before, "con el filtro puesto no se escribe");
  await p.locator(".cm-content").focus();
  await p.keyboard.press("Escape");
  assert.equal(await p.locator(".cm-colorbar").count(), 0);
  await p.keyboard.press("Control+9");
  await goTo(200);
  assert.equal(await p.locator(".cm-colorbar").count(), 0, "ir a una línea escondida vuelve a enseñar todo");
  await goTo(5);
  await p.keyboard.press("Home");
  for (let i = 0; i < 3; i++) await p.keyboard.press("Shift+ArrowDown");
  await shot("3-seleccion-y-barras");
  const css = await p.evaluate(() => {
    const layer = getComputedStyle(document.querySelector(".cm-selectionLayer"));
    const sc = document.querySelector(".cm-scroller");
    return { z: Number(layer.zIndex), v: sc.offsetWidth - sc.clientWidth, x: sc.offsetHeight - sc.clientHeight };
  });
  assert.ok(css.z < 0, "la selección va debajo del texto");
  assert.ok(css.v >= 14 && css.x >= 14, `barras: ${JSON.stringify(css)}`);

  // 2.5: al cerrar y volver a abrir, los colores siguen.
  await p.waitForTimeout(700);
  await p.keyboard.press("Control+w");
  await p.waitForTimeout(300);
  await open("C:\\d\\correo.txt");
  await p.locator(".cm-content").focus();
  await p.keyboard.press("Control+9");
  assert.deepEqual(await visibleNums(), ["4", "5", "10", "300"], "los colores siguen al volver a abrir");
  await p.keyboard.press("Control+9");

  // ----- registro grande -----
  await open("C:\\d\\correo.log");
  await p.waitForSelector(".lrow .lt");
  const rows = () => p.locator(".lrow .ln").allTextContents().then((l) => l.filter(Boolean));
  await p.locator(".log-filter input").fill("délivery 30");
  await p.keyboard.press("Enter");
  await p.waitForTimeout(200);
  assert.ok((await rows()).includes("301"), "el filtro del registro tampoco mira tildes");
  await p.locator(".log-filter input").fill("");
  await p.keyboard.press("Enter");
  await p.waitForTimeout(200);
  const row = (n) => p.locator(".lrow", { has: p.locator(`.ln:text-is("${n}")`) });
  await row(390).click();
  await row(392).click({ modifiers: ["Shift"] });
  await p.keyboard.press("Control+3");
  await row(395).click();
  await p.keyboard.press("Control+7");
  await p.waitForTimeout(100);
  await shot("4-registro");
  await p.keyboard.press("Control+9");
  assert.deepEqual(await rows(), ["390", "391", "392", "395"]);
  await p.locator('.log-stats .chip[aria-label^="Solo rojo"]').click();
  assert.deepEqual(await rows(), ["395"]);
  await row(395).click({ button: "right" });
  await shot("5-registro-menu");
  await p.keyboard.press("Escape");
  await p.locator(".log-stats .chip", { hasText: "Ver todo" }).click();
  assert.ok((await rows()).length > 10);
  await p.waitForTimeout(700);
  await p.keyboard.press("Control+w");
  await p.waitForTimeout(300);
  await open("C:\\d\\correo.log");
  await p.waitForSelector(".lrow .lt");
  await p.waitForTimeout(300);
  await p.locator(".lrow").first().click();
  await p.keyboard.press("Control+9");
  assert.deepEqual(await rows(), ["390", "391", "392", "395"], "y los del registro");
  await ctx.close();
}
await browser.close();
server.close();
assert.deepEqual(errors, []);
console.log("Editor y registros: correcto");
