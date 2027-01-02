// Separar y juntar pestañas arrastrando: varias ventanas, cada una en su página.
// Uso: npm run build && node tests/ui/ventanas.mjs [carpeta-capturas]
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
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: out ? 2 : 1 });

/** Las ventanas abiertas: cada una es una página con el nombre que le daría Tauri. */
const wins = new Map();
/** Ventana bajo el ratón, como la diría Windows. */
let over = null;
const queue = new Map();
const held = [];
let created = 0;

async function open(label = "main") {
  const p = await ctx.newPage();
  p.setDefaultTimeout(12000);
  p.on("pageerror", (e) => errors.push(`${label}: ${e.message}`));
  wins.set(label, p);
  await p.exposeFunction("__native", (c, a) => native(label, c, a));
  await p.addInitScript(`window.__DRAKODE_SETTINGS__ = ${JSON.stringify({ theme: process.env.THEME || "dark", termGpu: "off" })};\n${mock}
(() => {
  const T = window.__TAURI_INTERNALS__, old = T.invoke;
  T.metadata = { currentWindow: { label: "${label}" }, currentWebview: { windowLabel: "${label}", label: "${label}" } };
  window.__calls = [];
  T.invoke = async (c, a = {}) => {
    window.__calls.push([c, a]);
    if (c === "plugin:dialog|open") return [window.__OPEN__];
    if (c === "stat_path") return { exists: true, dir: false, size: 1, modified: 1 };
    if (c === "read_text_file") return { path: a.path, text: "hola", encoding: "utf-8", eol: "LF", binary: false, size: 4, modified: 1 };
    if (/^window_|^term_hold$|emit_to$|window\\|(destroy|close)$/.test(c)) {
      const r = await window.__native(c, a);
      if (r && r.error) throw { code: "", message: r.error };
      return r;
    }
    return old(c, a);
  };
})();`);
  await p.goto(`http://127.0.0.1:${server.address().port}/`);
  await p.waitForSelector(".titlebar");
  return p;
}

const emit = (p, ev, payload) => p.evaluate(([e, x]) => window.__DRAKODE_MOCK__.emit(e, x), [ev, payload]).catch(() => {});

/** Lo que hace windows.rs, para varias páginas a la vez. */
async function native(label, c, a) {
  const put = (to, h) => queue.set(to, [...(queue.get(to) || []), h]);
  if (c === "window_at_cursor") return over;
  if (c === "window_handoff") return queue.get(label)?.shift() ?? null;
  if (c === "window_detach") {
    const to = `drakode-${++created}`;
    put(to, a.handoff);
    open(to).catch((e) => errors.push(String(e)));
    return to;
  }
  if (c === "window_send") {
    if (!wins.has(a.to)) return { error: "La otra ventana de Drakode ya está cerrada" };
    put(a.to, a.handoff);
    emit(wins.get(a.to), "tab-handoff", a.to);
    return null;
  }
  if (c === "term_hold") return void held.push([label, a.id, a.on]);
  if (c === "plugin:event|emit_to") {
    if (wins.has(a.target.label)) emit(wins.get(a.target.label), a.event, a.payload);
    return null;
  }
  if (c.startsWith("plugin:window|")) {
    const p = wins.get(label);
    wins.delete(label);
    setTimeout(() => p.close(), 50);
  }
  return null;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, what) => {
  for (let i = 0; i < 100; i++) {
    const r = await f();
    if (r) return r;
    await wait(60);
  }
  assert.fail(`No llega: ${what}`);
};
/** Solo se ven las del cliente elegido; las demás se cuentan en la cabecera. */
const total = (p) => p.evaluate(() => [...document.querySelectorAll(".cli-num")].reduce((a, e) => a + Number(e.textContent), 0));
const client = (p, name) => p.locator(".cli", { hasText: name }).first().click();
const tabs = (p) => p.locator(".tabbar .tab");
const tab = (p, name) => tabs(p).filter({ hasText: name });
const shot = (p, n) => out && p.screenshot({ path: join(out, `ventanas-${n}.png`) });
const calls = (p, c) => p.evaluate((x) => window.__calls.filter((y) => y[0] === x).map((y) => y[1]), c);
const conn = async (p, ip) => {
  const n = await total(p);
  await p.locator(".conn-tree .conn-row", { hasText: ip }).first().dblclick();
  await p.waitForFunction((k) => [...document.querySelectorAll(".cli-num")].reduce((a, e) => a + Number(e.textContent), 0) > k, n);
};
/** Coge la pestaña y la lleva a un punto, sin soltarla. */
const grab = async (p, t, x, y) => {
  const b = await t.boundingBox();
  await p.mouse.move(b.x + 30, b.y + b.height / 2);
  await p.mouse.down();
  await p.mouse.move(b.x + 45, b.y + b.height / 2 + 8);
  await p.mouse.move(x, y, { steps: 4 });
  await wait(250);
};
const write = (p, id, text) => emit(p, "term", { id, kind: "data", data: Buffer.from(text).toString("base64"), code: null, dropped: false });

const tests = {
  // Fuera de la ventana: una nueva, con la misma sesión y lo que había en pantalla.
  async separar() {
    const p = await open();
    await p.waitForSelector(".conn-tree .conn-row");
    await conn(p, "10.129.10.10");
    await conn(p, "10.40.0.10");
    await wait(300);
    await write(p, 1, "alarma en la central\r\n");
    await wait(200);
    await client(p, "Cliente Ejemplo");
    const t = tab(p, "MX-ONE");
    // Por la franja de abajo se puede sin salir de la ventana: se ve al arrastrar.
    await grab(p, t, 700, 400);
    assert.ok(await p.locator(".zone.win", { hasText: "Soltar aquí" }).isVisible());
    await shot(p, "zonas");
    over = null;
    await p.mouse.move(700, 1000);
    await p.locator(".zone.win.hot", { hasText: "ventana nueva" }).waitFor();
    await shot(p, "fuera");
    await p.mouse.up();
    const w = await until(() => wins.get("drakode-1"), "la ventana nueva");
    await tab(w, "MX-ONE").waitFor();
    await until(async () => (await total(p)) === 1, "que la pestaña se vaya de la principal");
    assert.equal((await calls(p, "window_detach"))[0].atCursor, true);
    await until(async () => (await w.locator(".xterm-rows").first().textContent()).includes("alarma en la central"), "la pantalla de antes");
    // La misma sesión: ni se cierra ni se abre otra, y la salida espera entre medias.
    assert.equal((await calls(w, "term_open")).length, 0);
    assert.equal((await calls(p, "term_close")).length, 0);
    assert.deepEqual(held, [["main", 1, true], ["drakode-1", 1, false]]);
    await write(w, 1, "sigue viva\r\n");
    await until(async () => (await w.locator(".xterm-rows").first().textContent()).includes("sigue viva"), "la salida en la ventana nueva");
  },

  // De vuelta: la principal avisa, recibe la pestaña y la ventana vacía se cierra.
  async juntar() {
    const p = wins.get("main"), w = wins.get("drakode-1");
    over = "main";
    // Encima de la principal aunque el punto esté dentro de esta (una tapa a la otra).
    await grab(w, tab(w, "MX-ONE"), 600, 400);
    await w.locator(".zone.win", { hasText: "juntarla" }).waitFor({ state: "attached" });
    await p.locator(".join-overlay", { hasText: "MX-ONE" }).waitFor();
    await shot(p, "juntar");
    await w.mouse.up();
    await until(async () => (await total(p)) === 2, "la pestaña en la principal");
    await until(() => !wins.has("drakode-1"), "que se cierre la ventana vacía");
    await p.locator(".join-overlay").waitFor({ state: "detached" });
    await until(async () => (await p.locator(".xterm-rows").allTextContents()).some((x) => x.includes("sigue viva")), "la pantalla de la otra ventana");
    assert.equal((await calls(p, "term_open")).length, 2, "sin abrir otra sesión");
    assert.equal((await calls(p, "term_close")).length, 0);
  },

  // Lo que no tiene que sacar la pestaña: Esc, y pasarse un poco del borde.
  async quieta() {
    const p = wins.get("main");
    over = null;
    await client(p, "Hospital");
    await grab(p, tab(p, "MX-ONE"), 700, 1000);
    await p.keyboard.press("Escape");
    await p.mouse.up();
    await grab(p, tab(p, "MX-ONE"), 500, -10);
    await p.mouse.up();
    await wait(300);
    assert.equal(await total(p), 2);
    assert.equal(created, 1);
    assert.equal(await p.locator(".split-zones.show, .dnd-ghost").count(), 0);
  },

  // Dividir arrastrando vuelve a pintar la barra a mitad: lo arrastrado ya no está
  // en la página y Drakode se quedaba creyendo que seguía el arrastre, sin atajos.
  async dividir() {
    const p = wins.get("main");
    over = "main";
    const box = await p.locator(".rdp-tab, .term-tab").first().boundingBox();
    await grab(p, tab(p, "MX-ONE"), box.x + box.width - 30, box.y + box.height / 2);
    await p.mouse.up();
    await until(async () => (await p.locator(".group").count()) === 2, "la ventana dividida");
    assert.equal(await p.evaluate(() => document.body.matches(".tab-drag, .tab-over, .dnd-active")), false, "el arrastre ha terminado");
    await p.keyboard.press("F11");
    await p.waitForFunction(() => document.body.classList.contains("term-full"));
    await p.keyboard.press("F11");
    await p.waitForFunction(() => !document.body.classList.contains("term-full"));
    // El aviso de cómo salir se va al salir: si no, tapa las pestañas.
    await until(async () => (await p.locator(".toast", { hasText: "Solo la sesión" }).count()) === 0, "que se vaya el aviso");
    // Y juntas otra vez, para lo que sigue.
    // Cada lado dice de qué cliente es, y el que tiene el foco manda en la cabecera.
    const side = (name) => p.locator(".group", { has: p.locator(".de-quien", { hasText: name }) });
    assert.ok(await side("Cliente Ejemplo").locator(".de-quien").isVisible() && await side("Hospital Norte").locator(".de-quien").isVisible());
    for (const name of ["Cliente Ejemplo", "Hospital Norte"]) {
      await side(name).locator(".content").click();
      await p.locator(".cli.activo", { hasText: name }).waitFor();
    }
    await shot(p, "dividida");
    const b = await side("Cliente Ejemplo").locator(".tab").boundingBox();
    await grab(p, side("Hospital Norte").locator(".tab"), b.x + 20, b.y + b.height / 2);
    await p.mouse.up();
    await until(async () => (await p.locator(".group").count()) === 1, "un solo panel");
  },

  // Ni el clic en la pestaña abierta ni los botones de la ventana se quedan el teclado.
  async teclado() {
    const p = wins.get("main");
    const inTerm = () => p.waitForFunction(() => document.activeElement?.classList.contains("xterm-helper-textarea"));
    await client(p, "Hospital");
    await inTerm();
    await tab(p, "MX-ONE").click();
    await inTerm();
    await p.locator(".winbtns button").nth(1).click();
    await inTerm();
    // Al cerrar un diálogo se sigue escribiendo donde se estaba.
    await tab(p, "MX-ONE").getByRole("button").click();
    await p.locator(".scrim", { hasText: "¿Cerrar la terminal?" }).waitFor();
    await p.keyboard.press("Escape");
    await p.locator(".scrim").waitFor({ state: "detached" });
    await inTerm();
  },

  // Si la otra ventana se cierra justo al soltar, la sesión se queda donde estaba.
  async fallo() {
    const p = wins.get("main");
    over = "drakode-9";
    held.length = 0;
    await grab(p, tab(p, "MX-ONE"), 700, 400);
    await p.mouse.up();
    await until(() => held.length === 2, "que la sesión vuelva");
    assert.deepEqual(held.map((x) => x[2]), [true, false]);
    assert.equal(await total(p), 2);
    await write(p, 2, "aquí sigo\r\n");
    await client(p, "Hospital");
    await until(async () => (await p.locator(".xterm-rows").allTextContents()).some((x) => x.includes("aquí sigo")), "la salida");
  },

  // Un archivo se saca por la franja; con cambios sin guardar, no.
  async archivo() {
    const p = wins.get("main");
    over = "main";
    await p.evaluate(() => { window.__OPEN__ = "C:\\pruebas\\notas.md"; document.activeElement?.blur(); });
    await p.keyboard.press("Control+o");
    await tab(p, "notas.md").waitFor();
    // El aviso de la prueba anterior se cierra: en una ventana estrecha tapa las pestañas.
    await p.locator(".isla").getByRole("button", { name: "Cerrar" }).click();
    await p.waitForTimeout(600);
    await p.locator(".cm-content").click();
    await p.keyboard.type("x");
    const strip = async () => {
      await grab(p, tab(p, "notas.md"), 700, 300);
      const z = await p.locator(".zone.win").boundingBox();
      await p.mouse.move(z.x + z.width / 2, z.y + 20);
      await p.mouse.up();
    };
    await strip();
    await wait(300);
    assert.equal(created, 1, "con cambios se queda");
    assert.equal(await total(p), 3);
    await p.locator(".cm-content").click();
    await p.keyboard.press("Control+z");
    await until(async () => !(await tab(p, "notas.md").locator(".dirty").count()), "sin cambios");
    await strip();
    const w = await until(() => wins.get("drakode-2"), "la ventana del archivo");
    await tab(w, "notas.md").waitFor();
    await until(async () => (await total(p)) === 2, "que se vaya de la principal");
    // Su única pestaña, soltada fuera: se mueve la ventana, no se abre otra.
    over = null;
    await grab(w, tab(w, "notas.md"), 700, 1000);
    await w.mouse.up();
    await until(async () => (await calls(w, "window_to_cursor")).length === 1, "mover la ventana");
    assert.equal(created, 2);
    // Con el menú también vuelve.
    await tab(w, "notas.md").click({ button: "right" });
    await w.locator(".menu button", { hasText: "Devolver a la ventana principal" }).click();
    await tab(p, "notas.md").waitFor();
    await until(() => !wins.has("drakode-2"), "que se cierre");
  },
};

// Van seguidas: cada una parte de como quedaron las ventanas en la anterior.
let failed = 0;
for (const [name, run] of Object.entries(tests)) {
  try {
    await run();
    console.log(`✔ ${name}`);
  } catch (e) {
    failed++;
    console.error(`✘ ${name}: ${e.stack}`);
    break;
  }
}
await browser.close();
server.close();
if (errors.length) console.error(errors.join("\n"));
process.exit(failed || errors.length ? 1 : 0);
