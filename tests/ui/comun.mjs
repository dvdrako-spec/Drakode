// Lo común de las pruebas de interfaz del rediseño: sirve dist/ y abre la app con mock.js.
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
export const errors = [];

/**
 * `hook`: código que ve cada orden antes que mock.js (`c` el nombre, `a` los datos).
 * `before`: código que corre antes que mock.js.
 * `after`: código que corre al cargar mock.js (para cambiar sus conexiones).
 */
export async function open(name, { before = "", hook = "", after = "", settings = {}, width = 1366, height = 768 } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: out ? 2 : 1 });
  await ctx.addInitScript(`window.__DRAKODE_SETTINGS__ = ${JSON.stringify({ theme: process.env.THEME || "dark", termGpu: "off", ...settings })};\n${before};\n${mock}
(() => {
  ${after};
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
  p.shot = (n) => out && p.screenshot({ path: join(out, `${name}-${n}.png`) });
  p.calls = (cmd) => p.evaluate((c) => window.__calls.filter((x) => x[0] === c).map((x) => x[1]), cmd);
  return p;
}
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export async function run(title, steps) {
  let failed = 0;
  try {
    for (const [what, fn] of steps) {
      try { await fn(); console.log(`ok  ${what}`); }
      catch (e) { failed++; console.error(`MAL ${what}\n${e.stack || e}`); }
    }
  } finally { await browser.close(); server.close(); }
  if (errors.length) { failed++; console.error("Errores de la interfaz:\n" + errors.join("\n")); }
  console.log(`${title}: ${failed ? "FALLA" : "OK"}`);
  process.exit(failed ? 1 : 0);
}
