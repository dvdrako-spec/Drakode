// Prueba de los efectos animados (2.3.1): salen, no dejan nada puesto al acabar,
// no salen en equipos sin tarjeta gráfica y no estorban a lo que hay debajo.
// Uso: npm run build && node tests/ui/efectos.mjs [carpeta-capturas]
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

// Una conexión que da los pasos, y una bóveda que se desbloquea.
const mock = `${await readFile(resolve("tests/ui/mock.js"), "utf8")}
(() => {
  const old = window.__TAURI_INTERNALS__.invoke;
  const emit = window.__DRAKODE_MOCK__.emit;
  let open = false;
  window.__terms = [];
  window.__seen = {};
  // Apunta qué piezas de los efectos han salido, aunque duren poco.
  const kinds = ["fx-fly", "fx-ring", "fx-frame", "fx-boot", "fx-key", "fx-check", "fx-drop"];
  new MutationObserver((ms) => {
    for (const m of ms) for (const n of m.addedNodes) if (n.classList) for (const k of kinds) {
      if (n.classList.contains(k) || n.querySelector?.("." + k)) window.__seen[k] = (window.__seen[k] || 0) + 1;
    }
  }).observe(document, { childList: true, subtree: true });
  window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
    if (cmd === "gpu_info") return { basic: !!window.__BASIC__, name: "" };
    if (cmd === "sftp_connect") {
      const id = args.connId ?? args.id ?? args.conn?.id;
      for (const step of ["host", "auth"]) {
        emit("conn-step", { id, step, state: "ok", text: "" });
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    if (cmd === "bw_unlock") { open = true; return { unlocked: true, minutesLeft: 30 }; }
    if ((cmd === "bw_state" || cmd === "bw_sync") && open) return { unlocked: true, minutesLeft: 30, lastOk: "10:00", offline: false, error: "" };
    if (cmd === "term_open" && window.__down) throw { code: "connect", msg: "Sin respuesta" };
    const r = await old(cmd, args);
    if (cmd === "term_open") {
      window.__terms.push(r.id);
      setTimeout(() => emit("term", { id: r.id, kind: "data", data: btoa("admin@equipo:~$ status -system\\r\\n1  LIM 1  ACTIVE\\r\\nadmin@equipo:~$ ") }), 60);
    }
    return r;
  };
})();`;

const browser = await chromium.launch();
const errors = [];
async function open(cfg, extra = "", ctxOpts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 760 }, deviceScaleFactor: out ? 2 : 1, ...ctxOpts });
  await ctx.addInitScript(`${extra};window.__DRAKODE_SETTINGS__ = ${JSON.stringify({ theme: "dark", termGpu: "off", bitwarden: { server: "https://vault.bitwarden.com", cli: "", email: "a@b.c" }, ...cfg })};\n${mock}`);
  const p = await ctx.newPage();
  p.setDefaultTimeout(15000);
  p.on("pageerror", (e) => errors.push(e.message));
  await p.goto(`http://127.0.0.1:${server.address().port}/`);
  await p.waitForSelector(".titlebar");
  return p;
}
const seen = (p, k) => p.evaluate((x) => window.__seen[x] || 0, k);
const clean = (p) => p.waitForFunction(() => !document.querySelector(".fx-fly, .fx-ring, .fx-frame, .fx-boot, .fx-key, .fx-drop, .fx-check, .fx-landing, .cs-wrap") && !/fx-(sweep|still)/.test(document.documentElement.className));
const connect = (p, name) => p.locator(".conn-tree .node", { hasText: name }).first().dblclick();

await Promise.all([
  ...["dark", "light"].map(async (theme) => {
    const p = await open({ theme, effects: "on" });
    let n = 0;
    const shot = async (name) => out && p.screenshot({ path: join(out, `efectos-${theme}-${String(++n).padStart(2, "0")}-${name}.png`) });
    // 3. Arranque.
    await p.waitForSelector(".fx-boot", { state: "attached" });
    await shot("arranque");
    await p.waitForSelector(".fx-boot", { state: "detached" });
    await shot("arranque-sale");
    await clean(p);
    assert.equal(await p.locator(".hm-hero .logo").evaluate((e) => getComputedStyle(e).visibility), "visible");
    await shot("inicio");

    // 4. Llave de Bitwarden.
    await p.locator(".tb-key").click();
    await p.getByText("Desbloquear…").click();
    await p.locator("input[type=password]").fill("x");
    await p.keyboard.press("Enter");
    await p.waitForSelector(".fx-key");
    await p.waitForTimeout(200);
    await shot("llave");
    await clean(p);
    assert.equal(await p.locator(".tb-key").getAttribute("data-bw"), "green");
    assert.equal(await p.locator(".tb-key svg").evaluate((e) => getComputedStyle(e).visibility), "visible");

    // 1. Conectar: el logo vuela a la pestaña, y mientras tanto ya se puede escribir.
    await connect(p, "MX-ONE - Cliente Ejemplo");
    await p.waitForSelector(".fx-fly");
    assert.ok(await p.evaluate(() => document.activeElement?.closest(".term-host")), "la terminal tiene el foco durante el vuelo");
    await p.waitForTimeout(150);
    await shot("vuelo");
    await p.waitForSelector(".fx-fly", { state: "detached" });
    await clean(p);
    assert.equal(await p.locator(".tab.active .ktile").evaluate((e) => getComputedStyle(e).opacity), "1");

    // 2. Otro cliente: el color da la vuelta y el marco queda exactamente en el suyo.
    const frame = () => p.evaluate(() => getComputedStyle(document.querySelector(".titlebar")).backgroundColor);
    const first = await frame();
    await connect(p, "MX-ONE - Ayto Ejemplo");
    await p.waitForSelector(".fx-frame", { state: "attached" });
    await clean(p);
    const second = await frame();
    assert.notEqual(second, first);
    await p.locator(".tab", { hasText: "Cliente Ejemplo" }).first().click();
    await p.waitForSelector(".fx-frame", { state: "attached" });
    await p.waitForTimeout(280);
    await shot("marco");
    await clean(p);
    assert.equal(await frame(), first);

    // 6. Se corta: el logo se deshace, se quita solo y el marco pierde el color.
    await p.evaluate(() => {
      window.__down = true;
      window.__DRAKODE_MOCK__.emit("term", { id: window.__terms[0], kind: "closed", dropped: true });
    });
    await p.waitForSelector(".fx-drop");
    await p.waitForTimeout(650);
    await shot("corte");
    await p.waitForSelector(".fx-drop", { state: "detached" });
    assert.notEqual(await frame(), first);
    // El aviso se repinta cada segundo con la cuenta atrás: se mira y se pulsa de una vez.
    const free = await p.waitForFunction(() => {
      const b = [...document.querySelectorAll(".term-banner button")].find((x) => /Reconectar/.test(x.textContent));
      if (!b) return null;
      const r = b.getBoundingClientRect();
      const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      window.__down = false;
      b.click();
      return { ok: b.contains(top) };
    });
    assert.ok((await free.jsonValue()).ok, "nada tapa el botón de reconectar");
    await p.waitForFunction(() => window.__terms.length === 3);
    await clean(p);
    await p.waitForFunction((c) => getComputedStyle(document.querySelector(".titlebar")).backgroundColor === c, first);
    assert.equal(await p.locator(".tab.fx-cut").count(), 0);

    // 5. Subida: línea de progreso y ✓ solo si ha llegado todo.
    await p.locator(".conn-tree .node", { hasText: "MX-ONE - Cliente Ejemplo" }).first().click({ button: "right" });
    await p.locator(".menu button", { hasText: "Archivos" }).first().click();
    await p.waitForSelector(".tab .tprog", { state: "attached" });
    await clean(p);
    const send = (id, state, done) => p.evaluate(([id, state, done]) => window.__DRAKODE_MOCK__.emit("transfer", { id, name: "copia.tar", direction: "up", state, done, total: 100, speed: 10, filesTotal: 1, filesDone: 0, message: "" }), [id, state, done]);
    await send(1, "running", 60);
    await p.waitForSelector(".tab .tprog:not([hidden])");
    await shot("subida");
    await send(1, "error", 60);
    await p.waitForFunction(() => !document.querySelector(".tab .tprog:not([hidden])"));
    await p.waitForTimeout(200);
    assert.equal(await seen(p, "fx-check"), 0, "con error no hay ✓");
    await send(2, "running", 60);
    await p.waitForSelector(".tab .tprog:not([hidden])");
    await send(2, "done", 100);
    await p.waitForSelector(".tab .fx-check");
    await p.waitForTimeout(700);
    await shot("subida-lista");
    await clean(p);
    assert.equal(await p.locator(".tab.active .ktile, .tab.active .ticon").first().evaluate((e) => getComputedStyle(e).opacity), "1");
    await shot("final");
    await p.context().close();
  }),
  // Sin tarjeta gráfica, con las animaciones de Windows quitadas o en «Nunca»: nada.
  ...[
    [{}, "window.__BASIC__ = true"],
    [{}, "", { reducedMotion: "reduce" }],
    [{ effects: "off" }],
    [{}, 'Object.defineProperty(navigator, "hardwareConcurrency", { get: () => 2 })'],
  ].map(async ([cfg, extra, opts]) => {
    // mock.js los quita por defecto: aquí se deja el ajuste de fábrica.
    const p = await open({ effects: "auto", ...cfg }, extra, opts);
    await connect(p, "MX-ONE - Cliente Ejemplo");
    await p.waitForSelector(".xterm-rows");
    await p.waitForFunction(() => window.__terms.length === 1);
    await clean(p);
    await p.evaluate(() => window.__DRAKODE_MOCK__.emit("term", { id: window.__terms[0], kind: "closed", dropped: true }));
    await p.waitForTimeout(300);
    assert.deepEqual(await p.evaluate(() => window.__seen), {}, `no debe haber efectos: ${JSON.stringify(cfg)} ${extra || ""}`);
    await p.context().close();
  }),
]);
await browser.close();
server.close();
assert.deepEqual(errors, []);
console.log("Efectos: OK");
