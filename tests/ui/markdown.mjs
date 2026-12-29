// Vista previa de Markdown: que se vea entera aunque haya líneas largas, los
// tres modos, el divisor, el desplazamiento a la par, casillas, avisos e imágenes.
// Uso: npm run build && node tests/ui/markdown.mjs [carpeta-capturas]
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

const guia = `---
title: Cambio programado
cliente: CLIENTE EJEMPLO
---

# Actualización de la centralita

Guía para **actualizar** el equipo de *CLIENTE EJEMPLO*. Antes de tocar nada, lee [la vuelta atrás](#vuelta-atrás) y [las notas](notas.md#fin). El acceso es con \`ssh admin@192.0.2.10\` desde la VPN.

## Antes de empezar

1. Copia de seguridad
   - Configuración
   - Base de datos
2. Avisar al cliente

- [x] Copia hecha
- [ ] Ventana aprobada
  - [ ] Correo enviado

> [!WARNING]
> No reinicies los dos servidores a la vez.

## Pasos

\`\`\`bash
# Parar el servicio
sudo systemctl stop ejemplo.service
for i in 1 2 3; do echo "vuelta $i"; done
\`\`\`

| Equipo | IP | Estado | Notas |
|:-------|:--:|-------:|-------|
| MX-ONE | \`192.0.2.10\` | Correcto | Versión 7.5 con todos los parches del mes pasado |
| MiCC | 192.0.2.20 | ~~Pendiente~~ | /una/ruta/muy/larga/que/no/se/puede/partir/en/ningun/sitio/archivo-de-configuracion.conf |

![Esquema de red](img/esquema.svg)

![Insignia](https://example.com/a.png) ![No está](img/falta.png) ![Otro equipo](\\\\\\\\192.0.2.1\\\\x\\\\a.png)

## Vuelta atrás

Restaurar la copia con <kbd>Ctrl</kbd>+<kbd>R</kbd>.[^1] <span id="root" class="titlebar" style="position:fixed">x</span>

<style>.titlebar{display:none}</style>

${Array.from({ length: 40 }, (_, i) => `Párrafo ${i + 1} para que haya que bajar.\n`).join("\n")}
[^1]: Solo en la versión 7.
`;
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="80"><g fill="none" stroke="#7d838e" stroke-width="2"><rect x="5" y="20" width="100" height="40" rx="8"/><rect x="255" y="20" width="100" height="40" rx="8"/><path d="M105 40h150"/></g><g fill="#7d838e" font-family="sans-serif" font-size="14" text-anchor="middle"><text x="55" y="45">MX-ONE</text><text x="305" y="45">SBC</text></g></svg>`;

const mock = `${await readFile(resolve("tests/ui/mock.js"), "utf8")}
(() => {
  window.__PEEK__ = []; window.__READ__ = [];
  const extra = {
    "plugin:dialog|open": () => [window.__OPEN__],
    read_text_file: ({ path }) => { window.__READ__.push(path); return { text: path.endsWith("guia.md") ? ${JSON.stringify(guia).replace(/</g, "\\u003c")} : "# Notas", encoding: "utf-8", eol: "LF", path, binary: false, size: 1, modified: 1 }; },
    stat_path: () => ({ exists: true, dir: false, size: 1, modified: 1 }),
    file_peek: ({ id, path }) => { window.__PEEK__.push(id + "|" + path); if (path.includes("falta")) throw { code: "io", message: "no está" }; return btoa(${JSON.stringify(svg)}); },
  };
  const old = window.__TAURI_INTERNALS__.invoke;
  window.__TAURI_INTERNALS__.invoke = async (cmd, args) => (extra[cmd] ? extra[cmd](args || {}) : old(cmd, args));
})();`;

const browser = await chromium.launch({ ignoreDefaultArgs: ["--hide-scrollbars"] });
const errors = [];
for (const theme of ["dark", "light"]) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: out ? 2 : 1 });
  await ctx.addInitScript(`window.__DRAKODE_SETTINGS__ = { theme: "${theme}", mdWrap: false };\n${mock}`);
  const p = await ctx.newPage();
  p.setDefaultTimeout(4000);
  p.on("pageerror", (e) => errors.push(e.message));
  p.on("request", (r) => { if (!/^(http:\/\/127\.0\.0\.1:|data:|blob:)/.test(r.url())) errors.push(`pide ${r.url()}`); });
  await p.goto(`http://127.0.0.1:${server.address().port}/`);
  await p.waitForSelector(".titlebar");
  await p.waitForTimeout(500);
  const shot = async (name) => { await p.waitForTimeout(200); if (out) await p.screenshot({ path: join(out, `md-${name}-${theme}.png`) }); };
  const open = async (path) => { await p.evaluate((x) => { window.__OPEN__ = x; }, path); await p.keyboard.press("Control+o"); await p.waitForTimeout(500); };
  const code = p.locator(".cm-scroller");
  const box = (s) => p.locator(s).boundingBox();
  const mode = () => p.locator('.md-bar [aria-checked="true"]').textContent();
  const topOf = (sel) => p.evaluate((s) => { const v = document.querySelector(".md-preview"); return document.querySelector(s).getBoundingClientRect().top - v.getBoundingClientRect().top; }, sel);

  // ----- se ve entera, también sin ajuste de línea -----
  await open("C:/d/guia.md");
  assert.equal(await mode(), "Dividido");
  const pv = await box(".md-preview");
  assert.ok(pv.width > 400 && pv.x + pv.width <= 1400, `la vista previa cabe en la ventana: ${JSON.stringify(pv)}`);
  await p.locator(".cm-content").click();
  await p.keyboard.press("Alt+z");
  assert.ok(await p.locator(".cm-lineWrapping").count(), "Alt+Z parte las líneas del .md");
  await code.evaluate((e) => { e.scrollTop = 0; });
  await shot("1-dividido");

  // ----- lo que se dibuja -----
  const page = p.locator(".md-page");
  assert.ok(!(await page.textContent()).includes("[!WARNING]"));
  assert.equal(await page.locator(".md-note-title").textContent(), "Atención");
  assert.deepEqual(await page.locator(".md-meta div").allInnerTexts(), ["Título\nCambio programado", "Cliente\nCLIENTE EJEMPLO"], "los datos del principio van aparte");
  assert.ok(await page.locator('pre[data-lang="bash"] span').count() > 3, "código con colores");
  assert.ok(await page.locator('td[align="right"]').first().evaluate((e) => getComputedStyle(e).textAlign.includes("right")));
  assert.ok(await p.evaluate(() => { const v = document.querySelector(".md-preview"); return v.scrollWidth <= v.clientWidth; }), "la tabla ancha se desplaza sola");
  assert.match(await page.locator("img").getAttribute("src"), /^data:image\/svg/);
  assert.equal(await page.locator(".md-img").count(), 3);
  assert.deepEqual([...new Set(await p.evaluate(() => window.__PEEK__))], ["|C:/d/img/esquema.svg", "|C:/d/img/falta.png"], "a otro equipo no se le pide nada");
  assert.equal(await page.locator(`#root, .titlebar, [style]:not([style=""]), style`).count(), 0, "el documento no toca el aspecto de Drakode");
  assert.ok(await p.locator(".titlebar").isVisible());

  // ----- a la par -----
  await code.evaluate((e) => { e.scrollTop = 600; });
  await p.waitForTimeout(200);
  const line = Number(await p.evaluate(() => { const s = document.querySelector(".cm-scroller").getBoundingClientRect(); return [...document.querySelectorAll(".cm-lineNumbers .cm-gutterElement")].find((g) => g.getBoundingClientRect().bottom > s.top + 6 && g.style.visibility !== "hidden").textContent; }));
  const near = await p.evaluate(() => { const v = document.querySelector(".md-preview").getBoundingClientRect(); return Number([...document.querySelectorAll(".md-page [data-line]")].filter((e) => e.getBoundingClientRect().top <= v.top + 6).pop().dataset.line) + 1; });
  assert.ok(near <= line + 1 && line - near < 9, `editor en la ${line}, vista previa en la ${near}`);
  await p.locator(".md-preview").evaluate((e) => { e.scrollTop = e.scrollHeight; });
  await p.waitForTimeout(200);
  assert.ok(await code.evaluate((e) => e.scrollTop + e.clientHeight >= e.scrollHeight - 3), "abajo del todo los dos");
  await shot("2-final");

  // ----- enlaces y casillas -----
  await p.locator(".md-preview").evaluate((e) => { e.scrollTop = 0; });
  await p.waitForTimeout(200);
  await page.locator("a", { hasText: "la vuelta atrás" }).click();
  await p.waitForTimeout(200);
  assert.ok(Math.abs(await topOf('[data-slug="vuelta-atrás"]')) < 40, "el enlace lleva a su título");
  await p.locator(".md-preview").evaluate((e) => { e.scrollTop = 0; });
  await p.waitForTimeout(200);
  await page.locator("input[data-task]").nth(2).click();
  await p.waitForTimeout(300);
  assert.ok((await p.locator(".cm-content").textContent()).includes("- [x] Correo enviado"));

  // ----- divisor -----
  const sp = await box(".md-splitter");
  await p.mouse.move(sp.x + sp.width / 2, 400);
  await p.mouse.down();
  await p.mouse.move(sp.x + sp.width / 2 - 200, 400, { steps: 5 });
  await p.mouse.up();
  assert.ok((await box(".md-preview")).width > pv.width + 150, "el divisor da más sitio a la vista previa");
  await p.locator(".md-splitter").dblclick();
  assert.ok(Math.abs((await box(".md-preview")).width - pv.width) < 3);

  // ----- modos -----
  await p.locator(".md-preview").evaluate((e) => { e.scrollTop = 500; });
  await p.waitForTimeout(200);
  const before = await topOf('[data-slug="pasos"]');
  await p.locator(".md-bar button", { hasText: "Vista" }).click();
  await p.waitForTimeout(200);
  assert.equal(await p.locator(".cm-editor").count(), 0);
  assert.ok(Math.abs(await topOf('[data-slug="pasos"]') - before) < 120, "se sigue por el mismo sitio");
  await p.locator(".md-preview").evaluate((e) => { e.scrollTop = 0; });
  await shot("3-vista");
  await p.locator(".md-preview").evaluate((e) => { e.scrollTop = 700; });
  await p.waitForTimeout(100);
  const kept = await topOf('[data-slug="pasos"]');
  await p.locator(".md-page a", { hasText: "las notas" }).evaluate((a) => a.click());
  await p.waitForTimeout(500);
  assert.ok((await p.evaluate(() => window.__READ__)).includes("C:/d/notas.md"), "abre el otro documento");
  assert.equal(await mode(), "Vista", "se abre como se dejó la última vez");
  await p.locator(".tab", { hasText: "guia" }).click();
  await p.waitForTimeout(300);
  assert.ok(Math.abs(await topOf('[data-slug="pasos"]') - kept) < 40, "al volver sigue por donde iba");
  await p.keyboard.press("Control+f");
  await p.waitForTimeout(200);
  assert.equal(await mode(), "Dividido", "al buscar se ve el texto");
  await p.keyboard.press("Escape");
  await p.keyboard.press("Control+Shift+V");
  assert.equal(await mode(), "Vista");
  await p.keyboard.press("Control+Shift+V");
  assert.equal(await mode(), "Código");
  assert.equal(await p.locator(".md-preview").count(), 0);
  await shot("4-codigo");
  await ctx.close();
}
await browser.close();
server.close();
assert.deepEqual(errors, []);
console.log("Markdown: correcto");
