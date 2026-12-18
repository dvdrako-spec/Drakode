// Capturas automáticas de la interfaz con el backend simulado (mock.js).
// Uso: npm run build && node tests/ui/capturas.mjs [carpeta-salida]
// Sirve dist/ con un servidor mínimo, abre Chromium y guarda PNG de las
// pantallas principales en oscuro y en claro, y a 1600×900 y 800×600.
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { readFile, mkdir } from "node:fs/promises";
import { extname, join, resolve } from "node:path";

const { chromium } = await import("playwright").catch(() => createRequire(import.meta.url)("playwright"));
const root = resolve("dist");
const out = resolve(process.argv[2] || "capturas");
const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".mjs": "text/javascript", ".wasm": "application/wasm" };
const server = createServer(async (req, res) => {
  let path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (path.endsWith("/")) path += "index.html";
  const p = join(root, path);
  try {
    const body = await readFile(p);
    res.writeHead(200, { "content-type": mime[extname(p)] || "application/octet-stream" });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end();
  }
}).listen(0);
const port = server.address().port;
const mock = await readFile(resolve("tests/ui/mock.js"), "utf8");
await mkdir(out, { recursive: true });

const browser = await chromium.launch();
const errors = [];
async function page(theme, w, hgt) {
  const ctx = await browser.newContext({ viewport: { width: w, height: hgt }, deviceScaleFactor: 1 });
  await ctx.addInitScript(`window.__DRAKODE_SETTINGS__ = ${JSON.stringify({ theme, ...JSON.parse(process.env.SETTINGS || "{}") })};\n${mock}`);
  const p = await ctx.newPage();
  p.on("pageerror", (e) => errors.push(`${theme} ${w}x${hgt}: ${e.message}`));
  await p.goto(`http://127.0.0.1:${port}/`);
  await p.waitForSelector(".titlebar");
  await p.waitForTimeout(600);
  return p;
}
const shots = [];
for (const theme of ["dark", "light"]) {
  for (const [w, hgt] of [[1600, 900], [800, 600]]) {
    const p = await page(theme, w, hgt);
    const tag = `${theme}-${w}x${hgt}`;
    await p.screenshot({ path: join(out, `01-inicio-${tag}.png`) });
    shots.push(`01-inicio-${tag}`);
    // Ajustes
    await p.keyboard.press("Control+Comma");
    await p.waitForTimeout(400);
    await p.screenshot({ path: join(out, `02-ajustes-${tag}.png`) });
    shots.push(`02-ajustes-${tag}`);
    // Paleta Ctrl K
    await p.keyboard.press("Escape");
    await p.keyboard.press("Control+k");
    await p.waitForTimeout(300);
    await p.keyboard.type("mx");
    await p.waitForTimeout(200);
    await p.screenshot({ path: join(out, `03-buscar-${tag}.png`) });
    shots.push(`03-buscar-${tag}`);
    await p.keyboard.press("Escape");
    if (process.env.EXTRA) await (await import(resolve(process.env.EXTRA))).default(p, join(out, tag));
    await p.context().close();
  }
}
await browser.close();
server.close();
console.log(`${shots.length} capturas en ${out}`);
if (errors.length) {
  console.error("Errores de la interfaz:\n" + errors.join("\n"));
  process.exit(1);
}
