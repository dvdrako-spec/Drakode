// 2.7: la barra limpia: menús en el logo, pestañas que se encogen y la lista.
// Uso: npm run build && node tests/ui/barra.mjs [carpeta-capturas]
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
  p.shot = (n) => out && p.screenshot({ path: join(out, `barra-${name}-${n}.png`) });
  p.calls = (cmd) => p.evaluate((c) => window.__calls.filter((x) => x[0] === c).map((x) => x[1]), cmd);
  p.conn = (ip) => p.locator(".conn-tree .conn-row", { hasText: ip }).first();
  p.toast = (t) => p.locator(".toast", { hasText: t }).first();
  return p;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const files = `if (c === "plugin:dialog|open") return [window.__OPEN__];
  if (c === "stat_path") return { exists: true, dir: false, size: 1, modified: 1 };
  if (c === "read_text_file") return { path: a.path, text: "hola", encoding: "utf-8", eol: "LF", binary: false, size: 4, modified: 1 };`;
const tabs = (p) => p.locator(".tabbar .tab");
/** Solo se ven las del cliente elegido; las demás se cuentan en la cabecera. */
const total = (p) => p.evaluate(() => [...document.querySelectorAll(".cli-num")].reduce((a, e) => a + Number(e.textContent), 0));
const conn = async (p, ip) => {
  const n = await total(p);
  await p.conn(ip).dblclick();
  await p.waitForFunction((k) => [...document.querySelectorAll(".cli-num")].reduce((a, e) => a + Number(e.textContent), 0) > k, n);
};
const file = async (p, name) => {
  // La terminal recién abierta coge el foco cuando conecta, y entonces Ctrl+O es
  // del servidor: la tecla va derecha a la página, tenga quien tenga el foco.
  await p.evaluate((x) => {
    window.__OPEN__ = `C:\\pruebas\\${x}`;
    document.activeElement?.blur();
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "o", code: "KeyO", ctrlKey: true, bubbles: true, cancelable: true }));
  }, name);
  await tabs(p).filter({ hasText: name }).waitFor();
};
const many = async (p) => {
  for (const ip of ["10.129.10.10", "10.129.10.31", "10.40.0.10", "172.30.101.10"]) await conn(p, ip);
  for (const f of ["auditoria.csv", "mxone-config.txt", "notas.md", "auditoria.html"]) await file(p, f);
};
const measure = (p) => p.evaluate(() => {
  const bar = document.querySelector(".tabbar").getBoundingClientRect();
  return [...document.querySelectorAll(".tabbar .tab")].map((t) => {
    const r = t.getBoundingClientRect(), n = t.querySelector(".tname");
    return { name: n.textContent, seen: r.left >= bar.left - 1 && r.right <= bar.right + 1, whole: n.scrollWidth <= n.clientWidth + 1, w: r.width };
  });
});
const list = (p) => p.getByRole("dialog", { name: "Pestañas abiertas" });

const tests = {
  // Con ocho archivos se ven todos; al estrechar se encogen y al ensanchar vuelven.
  async encoger() {
    const p = await open("encoger", files);
    await p.setViewportSize({ width: 1800, height: 640 });
    for (const f of ["auditoria.csv", "mxone-config.txt", "notas.md", "copia-central-norte.log.txt", "puertos.txt", "usuarios.csv", "plan-de-numeracion.txt", "auditoria.html"]) await file(p, f);
    await wait(300);
    let m = await measure(p);
    await p.shot("ancha");
    assert.ok(m.length === 8 && m.every((t) => t.seen && t.whole), JSON.stringify(m));
    await p.setViewportSize({ width: 1300, height: 640 });
    await wait(300);
    m = await measure(p);
    await p.shot("estrecha");
    assert.ok(m.every((t) => t.seen), JSON.stringify(m));
    assert.ok(m.find((t) => t.name === "auditoria.html").whole, "la activa, entera");
    // La × de una de fondo sale encima, sin mover nada.
    const back = tabs(p).filter({ hasText: "notas.md" });
    const w = (await back.boundingBox()).width;
    await back.hover();
    await back.locator(".tclose").waitFor();
    assert.equal((await back.boundingBox()).width, w);
    await p.setViewportSize({ width: 1800, height: 640 });
    await wait(300);
    assert.ok((await measure(p)).every((t) => t.seen && t.whole));
    // Muy estrecha: se desplaza, y la activa se ve.
    await p.setViewportSize({ width: 820, height: 640 });
    await wait(300);
    m = await measure(p);
    await p.shot("minima");
    assert.ok(m.every((t) => t.w >= 40) && m.find((t) => t.name === "auditoria.html").seen, JSON.stringify(m));
  },

  // Los clientes que no caben se quedan en su ficha; el abierto enseña su nombre.
  async apretada() {
    const p = await open("apretada", files);
    await p.setViewportSize({ width: 1526, height: 700 });
    await many(p);
    const names = () => p.locator(".cli").evaluateAll((l) => l.map((e) => { const n = e.querySelector(".cli-nombre"); return [n.textContent, n.offsetWidth > 0, n.scrollWidth <= n.clientWidth + 1]; }));
    let n = await names();
    assert.deepEqual(n.map((x) => x[0]), ["Cliente Ejemplo", "Hospital Norte", "Ayto Ejemplo", "Este PC"]);
    assert.ok(n.every((x) => x[1] && x[2]), JSON.stringify(n));
    await p.locator(".cli", { hasText: "Hospital Norte" }).click();
    await p.setViewportSize({ width: 860, height: 700 });
    await wait(300);
    await p.shot("clientes");
    n = await names();
    assert.deepEqual(n.filter((x) => x[1]).map((x) => x[0]), ["Hospital Norte"]);
    assert.ok(n.find((x) => x[1])[2], "el abierto, entero");
    await p.locator(".cli").nth(2).click();
    await p.locator(".cli.activo", { hasText: "Ayto Ejemplo" }).waitFor();
  },

  // Los menús, en el logo; «Presentar», en ⋯.
  async menus() {
    const p = await open("menus", files);
    await file(p, "notas.md");
    assert.equal(await p.locator(".tb-present").isVisible(), false);
    await p.locator(".tb-logo").click();
    assert.deepEqual(await p.locator("body > .menu > button").evaluateAll((b) => b.map((x) => x.textContent.trim())), ["Archivo", "Editar", "Buscar", "Ver", "Herramientas", "Terminal PowerShellCtrlAltT", "PowerShell como administrador (ventana aparte)", "PresentarF9", "Túneles", "Guía de pruebas", "AjustesCtrl,", "Atajos de tecladoF1"]);
    await p.locator("body > .menu > button", { hasText: "Archivo" }).hover();
    await p.locator(".menu button", { hasText: "Guardar como" }).waitFor();
    await p.shot("logo");
    await p.keyboard.press("Escape");
    await p.keyboard.press("Escape");
    await p.locator(".tb-logo").click();
    await p.locator("body > .menu > button", { hasText: "Presentar" }).click();
    await p.locator(".tb-present", { hasText: "Terminar" }).waitFor();
    await p.locator(".tb-present").click();
    await p.waitForFunction(() => !document.body.classList.contains("pres"));
  },

  // La lista: buscar, ir, cerrar una, un grupo y las demás, y reabrir.
  async lista() {
    const p = await open("lista", files);
    await p.setViewportSize({ width: 1526, height: 700 });
    await many(p);
    const more = p.locator(".tb-more");
    assert.equal(await more.textContent(), "8");
    await more.click();
    await list(p).waitFor();
    await wait(300);
    await p.shot("abierta");
    assert.equal(await list(p).locator(".tl-row").count(), 8);
    assert.deepEqual(await list(p).locator(".tl-head b").allTextContents(), ["Cliente Ejemplo", "Hospital Norte", "Ayto Ejemplo", "Este PC"]);
    await p.keyboard.type("hospital");
    assert.equal(await list(p).locator(".tl-row").count(), 1);
    await p.keyboard.press("Enter");
    await list(p).waitFor({ state: "detached" });
    await p.locator(".cli.activo", { hasText: "Hospital Norte" }).waitFor();
    assert.equal(await more.getAttribute("aria-expanded"), "false");
    // Cerrar deja la lista abierta.
    await more.click();
    await list(p).getByRole("button", { name: "Cerrar notas.md" }).click();
    await p.waitForFunction(() => document.querySelectorAll(".tl-row").length === 7);
    await list(p).getByRole("button", { name: "Cerrar las 2" }).first().click();
    // Pregunta por cada sesión abierta, y la pregunta no queda tapada por la lista.
    for (let i = 0; i < 2; i++) {
      assert.equal(await list(p).count(), 0);
      await p.locator(".scrim button.primary").click();
      await wait(250);
    }
    await p.waitForFunction(() => document.querySelectorAll(".tl-row").length === 5);
    await list(p).getByRole("button", { name: "Reabrir la cerrada" }).click();
    await p.waitForFunction(() => document.querySelector(".tb-more").textContent === "6");
    await more.click();
    await list(p).getByRole("button", { name: "Cerrar las demás" }).click();
    for (let i = 0; i < 2; i++) {
      await p.locator(".scrim button.primary").click();
      await wait(250);
    }
    await p.waitForFunction(() => document.querySelectorAll(".cli").length === 1 && document.querySelectorAll(".tabbar .tab").length === 1);
    await p.keyboard.press("Escape");
    await list(p).waitFor({ state: "detached" });
    assert.equal(await more.isVisible(), false);
  },

  // Las pestañas van dentro de la sesión, con y sin árbol, y la cabecera no las lleva.
  async dentro() {
    const p = await open("dentro", files, { settings: { treeAuto: false, termFontSize: 15 } });
    await conn(p, "172.30.101.10");
    await conn(p, "10.40.0.10");
    const ok = async (n) => {
      await wait(500);
      await p.shot(n);
      const x = await p.evaluate(() => {
        const r = (s) => document.querySelector(s).getBoundingClientRect();
        const m = r(".main"), t = r(".tabbar .tab"), c = r(".content");
        return { dentro: t.left >= m.left && t.top >= m.top && t.bottom <= c.top, arriba: document.querySelectorAll(".titlebar .tab").length };
      });
      assert.deepEqual(x, { dentro: true, arriba: 0 }, n);
    };
    await ok("arbol");
    await p.keyboard.press("Control+b");
    await ok("sin-arbol");
    // La letra de la terminal está cargada, no la de recambio.
    assert.ok(await p.evaluate(() => document.fonts.check('15px "Cascadia Mono"') && [...document.fonts].some((f) => /Mono/.test(f.family) && f.status === "loaded")));
  },
};
const only = process.env.ONLY?.split(",");
const bad = [];
await Promise.all(Object.entries(tests).filter(([k]) => !only || only.includes(k)).map(async ([k, f]) => {
  try { await f(); } catch (e) { if (out) await pages[k]?.screenshot({ path: join(out, `fallo-${k}.png`) }).catch(() => {}); bad.push(`${k}: ${e.message}\n${(e.stack || "").split("\n").filter((l) => l.includes("barra.mjs")).slice(0, 2).join("\n")}`); }
}));
await browser.close();
server.close();
if (bad.length || errors.length) {
  console.error([...bad, ...errors].join("\n\n"));
  process.exit(1);
}
console.log("Barra: OK");
