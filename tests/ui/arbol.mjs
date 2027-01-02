// Árbol de conexiones: rama de la pestaña abierta, sedes como rótulo, filtro por
// palabras, varias a la vez, carpetas vacías y «Comprobar».
// Uso: npm run build && node tests/ui/arbol.mjs [carpeta-capturas]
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
  p.shot = (n) => out && p.screenshot({ path: join(out, `arbol-${name}-${n}.png`) });
  p.calls = (cmd) => p.evaluate((c) => window.__calls.filter((x) => x[0] === c).map((x) => x[1]), cmd);
  p.conn = (ip) => p.locator(".conn-tree .conn-row", { hasText: ip }).first();
  p.toast = (t) => p.locator(".toast", { hasText: t }).first();
  return p;
}
const has = (p, sel, text) => p.locator(sel, { hasText: text }).first().waitFor();
const at = (p, name) => p.locator(`.conn-tree .conn-folder.top[title="${name}"]`);
const row = (p, id) => p.locator(`.conn-tree .conn-row[data-id="${id}"]`);
const away = (p) => p.mouse.move(900, 500);
const ids = (p) => p.locator(".conn-tree .conn-row").evaluateAll((x) => x.map((r) => r.dataset.id));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** Arrastra de verdad (con los sucesos del navegador) una fila hasta otra parte del árbol. */
const drag = (from, to) => from.dragTo(to, { targetPosition: { x: 60, y: 10 } });
const group = (p, id) => p.evaluate((x) => window.__DRAKODE_MOCK__.conns.find((c) => c.id === x)?.group, id);

/** Abre lo primero que sale en Ctrl K. */
const buscar = async (p, q) => { await p.keyboard.press("Control+k"); await p.locator(".qo input").fill(q); await wait(400); await p.keyboard.press("Enter"); };

const tests = {
  // Al cambiar de pestaña, el árbol abre su rama y la señala.
  async rama() {
    const p = await open("rama", "", { settings: { connFolded: ["Hospital Norte", "Ayto Ejemplo"] } });
    assert.equal(await row(p, "c5").count(), 0);
    // Desde Ctrl K, sin tocar el árbol.
    await buscar(p, "mxone hospital norte");
    await row(p, "c5").waitFor();
    assert.equal(await p.locator(".conn-row.here").getAttribute("data-id"), "c5");
    assert.equal(await p.locator(".conn-row.here").evaluate((x) => getComputedStyle(x, "::before").width), "2px", "la línea blanca del que se ve");
    assert.ok(await row(p, "c8").count() === 0, "las demás ramas siguen como estaban");
    await p.shot("rama");
    // Plegada: lo conectado sigue a la vista y lo demás no.
    await at(p, "Hospital Norte").locator(".chev").click();
    await away(p);
    await wait(300);
    assert.deepEqual((await ids(p)).filter((x) => ["c5", "c6", "c7"].includes(x)), ["c5"]);
    assert.equal(await at(p, "Hospital Norte").locator(".punto").getAttribute("aria-label"), "1 abierto");
    assert.equal(await at(p, "Hospital Norte").locator(".meta").textContent(), "3");
    await p.shot("plegada");
    // Con el ratón encima no se mueve: al salir, sí.
    await p.locator(".conn-tree .conn-folder.top").first().hover();
    await buscar(p, "mxone ayto ejemplo");
    await p.locator(".cli.activo", { hasText: "Ayto" }).first().waitFor();
    await p.keyboard.press("Escape");
    await away(p);
    await row(p, "c8").waitFor();
    assert.equal(await p.locator(".conn-row.here").getAttribute("data-id"), "c8");
  },
  // 2.9: Ctrl+K enseña los datos dentro del resultado; con las flechas pasan al siguiente y con el ratón no saltan.
  async datos() {
    const p = await open("datos");
    await p.keyboard.press("Control+k");
    await p.locator(".qo input").fill("hospital norte");
    const open1 = p.locator(".qrow.open");
    await open1.locator(".qd", { hasText: "Usuario" }).waitFor();
    assert.equal(await open1.count(), 1);
    assert.match(await open1.innerText(), /10\.40\.0\.\d+/);
    const first = await open1.locator(".qn").innerText();
    await p.shot("ctrl-k");
    await p.locator(".qrow").nth(2).hover();
    assert.equal(await open1.locator(".qn").innerText(), first);
    await p.locator(".qo input").fill("hospital nort");
    await p.keyboard.press("ArrowDown");
    assert.notEqual(await open1.locator(".qn").innerText(), first);
    await p.keyboard.press("Escape");
  },
  // Las sedes son rótulos y los equipos de una sede, aunque esté dentro de otra, van en la misma columna.
  async sedes() {
    const p = await open("sedes", `if (c === "conn_list" && !window.__more) { window.__more = 1; const l = window.__DRAKODE_MOCK__.conns; l.push({ ...l[4], id: "z1", name: "SBC", host: "10.40.0.90", group: "Hospital Norte/Torre/Planta 2" }, { ...l[4], id: "z2", name: "DNS", host: "10.40.0.91", group: "Hospital Norte/Sur/Baja" }); }`);
    const left = await p.locator(".conn-tree .conn-row.sub .label").evaluateAll((x) => [...new Set(x.map((e) => Math.round(e.getBoundingClientRect().left)))]);
    assert.equal(left.length, 1, `una sola columna: ${left}`);
    const sede = p.locator('.conn-folder.sede[title="Hospital Norte/Torre"]');
    assert.equal(await sede.locator(".label").innerText(), "Torre");
    const order = await ids(p);
    assert.deepEqual(await p.locator('.sede[title^="Hospital Norte"] .label').allInnerTexts(), ["Sur › Baja", "Torre", "Torre › Planta 2"]);
    assert.ok(order.indexOf("c1") < order.indexOf("c3"), "los que no tienen sede van primero");
    await p.shot("sedes");
    await sede.click();
    assert.equal(await row(p, "c5").count(), 0);
    await sede.click();
    await row(p, "c5").waitFor();
  },
  async filtro() {
    const p = await open("filtro", "", { settings: { connFolded: ["Hospital Norte"] } });
    const f = p.locator(".conn-pane .side-filter");
    for (const q of ["mx norte", "norte mxone"]) {
      await f.fill(q);
      assert.deepEqual(await ids(p), ["c5"], q);
    }
    assert.equal(await at(p, "Hospital Norte").locator(".meta").innerText(), "1 de 3");
    assert.equal(await at(p, "Hospital Norte").locator("mark").innerText(), "Norte");
    assert.equal(await row(p, "c5").locator("mark").innerText(), "MX-ONE");
    await p.shot("filtro");
    await f.fill("nada de esto");
    await has(p, ".conn-tree .side-note", "Sin coincidencias");
    await f.fill("");
    assert.equal(await row(p, "c5").count(), 0, "al quitar el filtro la rama sigue plegada");
  },
  async mover() {
    const p = await open("mover");
    const name = async (sel, text) => { await p.locator(sel).click({ button: "right" }); await p.getByText("Nueva carpeta…", { exact: true }).click(); await p.locator(".dialog input").fill(text); await p.keyboard.press("Enter"); };
    await name('.conn-folder.top[title="Clínica Ejemplo"]', "Planta 2");
    const planta = p.locator('.conn-folder.sede[title="Clínica Ejemplo/Planta 2"]');
    await planta.waitFor();
    await has(p, ".conn-empty", "Vacía");
    // Mayús coge las de en medio y Ctrl quita y pone.
    const four = await p.locator('.conn-row[title="Servidor 4"]').getAttribute("data-id");
    const eight = await p.locator('.conn-row[title="Servidor 8"]').getAttribute("data-id");
    const twelve = await p.locator('.conn-row[title="Servidor 12"]').getAttribute("data-id");
    await row(p, four).click();
    await row(p, twelve).click({ modifiers: ["Shift"] });
    assert.equal(await p.locator(".conn-row.selected").count(), 3);
    await row(p, twelve).click({ modifiers: ["Control"] });
    assert.equal(await p.locator(".conn-row.selected").count(), 2);
    await p.shot("marcadas");
    await drag(row(p, four), planta);
    await has(p, ".toast, .isla", "Movidos 2 equipos");
    assert.equal(await group(p, four), "Clínica Ejemplo/Planta 2");
    assert.equal(await group(p, eight), "Clínica Ejemplo/Planta 2");
    assert.equal(await group(p, twelve), "Clínica Ejemplo");
    assert.equal(await p.locator(".conn-empty").count(), 0);
    await p.shot("movidas");
    await p.getByRole("button", { name: "Deshacer" }).click();
    await has(p, ".conn-empty", "Vacía");
    assert.equal(await group(p, eight), "Clínica Ejemplo");
    // Una fila que no está marcada se arrastra sola.
    await drag(row(p, twelve), planta);
    await p.waitForFunction((x) => window.__DRAKODE_MOCK__.conns.find((c) => c.id === x).group.endsWith("Planta 2"), twelve);
    assert.equal(await group(p, four), "Clínica Ejemplo");
    // Borrar una carpeta vacía no toca ninguna conexión.
    await name('.conn-folder.top[title="Clínica Ejemplo"]', "Sobra");
    const n = (await ids(p)).length;
    const sobra = p.locator('.conn-folder.sede[title="Clínica Ejemplo/Sobra"]');
    await sobra.click({ button: "right" });
    await p.getByText(/^Borrar carpeta/).click();
    await sobra.waitFor({ state: "detached" });
    assert.equal((await ids(p)).length, n);
  },
  async comprobar() {
    const p = await open("comprobar", `if (c === "test_probe") { await new Promise((r) => setTimeout(r, 150)); return { ok: a.host !== "10.129.0.50", ms: 9, banner: "", error: "" }; }`);
    await at(p, "Cliente Ejemplo").hover();
    await at(p, "Cliente Ejemplo").getByRole("button", { name: /contestan/ }).click();
    await has(p, ".cres.wait", "probando");
    await row(p, "c4").locator(".cres.no").waitFor();
    for (const id of ["c1", "c2", "c3"]) await row(p, id).locator(".cres.ok").waitFor();
    assert.equal(await p.locator(".cres").count(), 4, "solo ese cliente");
    await p.shot("comprobar");
    await row(p, "c4").locator(".cmeta").waitFor({ state: "attached", timeout: 15000 });
    await at(p, "Cliente Ejemplo").hover();
    await at(p, "Cliente Ejemplo").getByRole("button", { name: /Nueva conexión/ }).click();
    await p.waitForFunction(() => [...document.querySelectorAll("input")].some((x) => x.value === "Cliente Ejemplo"));
  },
};
// Un equipo con varios accesos: una fila con sus botones.
const VARIOS = `if (c === "conn_list" && !window.__more) { window.__more = 1; const l = window.__DRAKODE_MOCK__.conns, b = l.find((x) => x.id === "c1");
  l.push({ ...b, id: "w1", protocol: "web", url: "https://" + b.host + "/", user: "" }, { ...b, id: "r1", user: "root" }, { ...b, id: "o1", host: "10.129.10.99" }); }`;
Object.assign(tests, {
  async accesos() {
    const p = await open("accesos", VARIOS);
    const f = row(p, "c1");
    assert.equal(await f.getAttribute("data-ids"), "c1 w1 r1");
    assert.deepEqual(await f.locator(".acc-n").allInnerTexts(), ["SSH", "Web"]);
    // Otra IP con el mismo nombre: fila aparte, y las dos enseñan siempre la IP.
    assert.equal(await row(p, "o1").locator(".cmeta").isVisible(), true);
    assert.equal(await f.locator(".cmeta").isVisible(), true);
    assert.equal(await row(p, "c5").locator(".cmeta").isVisible(), false);
    // El destino se ve siempre antes de entrar.
    const tip = await f.locator(".acc-b[data-acceso=ssh]").getAttribute("data-tip");
    assert.match(tip, /admin@10\.129\.10\.10:22/);
    assert.match(tip, /root@10\.129\.10\.10:22/);
    // Dos usuarios: se pregunta, tanto en el botón como con doble clic.
    await f.locator(".acc-b[data-acceso=ssh]").click();
    await has(p, ".menu", "¿con qué usuario?");
    assert.equal(await p.locator(".tab").count(), 0);
    await p.shot("usuarios");
    await p.locator(".menu button", { hasText: "root" }).click();
    await p.waitForFunction(() => document.querySelectorAll(".tab").length === 1);
    await row(p, "c1").locator(".acc-b.on[data-acceso=ssh]").waitFor();
    assert.equal(await p.locator(".conn-row.here").getAttribute("data-id"), "c1");
  },
  async volver() {
    const p = await open("volver", VARIOS);
    const ssh = row(p, "c5").locator(".acc-b[data-acceso=ssh]");
    await ssh.click();
    await row(p, "c5").locator(".acc-b.on").waitFor();
    await ssh.click();
    await wait(300);
    assert.equal(await p.locator(".tab").count(), 1, "el segundo clic va a la que ya está abierta");
    await row(p, "c5").click({ button: "right" });
    await p.getByText("Abrir otra terminal").click();
    await p.waitForFunction(() => document.querySelectorAll(".tab").length === 2);
  },
  async borrarEquipo() {
    const p = await open("borrar", VARIOS);
    await row(p, "c1").click();
    await p.keyboard.press("Delete");
    await has(p, ".dialog", "y sus 3 conexiones");
    await has(p, ".dialog", "root@10.129.10.10");
    await p.shot("borrar");
    await p.keyboard.press("Escape");
    assert.equal((await p.calls("conn_delete")).length, 0);
    // Se mueve entero.
    await drag(row(p, "c1"), at(p, "Hospital Norte"));
    await has(p, ".toast, .isla", "movido");
    for (const id of ["c1", "w1", "r1"]) assert.equal(await group(p, id), "Hospital Norte");
    assert.equal(await group(p, "o1"), "Cliente Ejemplo");
  },
  async ayuda() {
    const p = await open("ayuda");
    await p.locator(".arbol-ayuda").getByRole("button").click();
    await wait(500);
    assert.equal(await p.locator(".arbol-ayuda").count(), 0);
    assert.match(JSON.stringify(await p.calls("save_settings")), /"treeHelp":false/);
  },
});
const only = process.env.ONLY?.split(",");
const bad = [];
await Promise.all(Object.entries(tests).filter(([k]) => !only || only.includes(k)).map(async ([k, f]) => {
  try { await f(); } catch (e) { if (out) await pages[k]?.screenshot({ path: join(out, `fallo-${k}.png`) }).catch(() => {}); bad.push(`${k}: ${e.message}\n${(e.stack || "").split("\n").filter((l) => l.includes("arbol.mjs")).slice(0, 2).join("\n")}`); }
}));
await browser.close();
server.close();
if (bad.length || errors.length) {
  console.error([...bad, ...errors].join("\n\n"));
  process.exit(1);
}
console.log("Árbol: OK");
