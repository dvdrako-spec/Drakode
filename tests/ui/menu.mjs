// Menú de la izquierda: buscador con filtros a la vista, botones de Túneles y Trazas,
// Archivos del equipo de delante, buscar en ellos y fragmentos en la terminal.
// Uso: npm run build && node tests/ui/menu.mjs [carpeta-capturas]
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
  p.shot = (n) => out && p.screenshot({ path: join(out, `menu-${name}-${n}.png`) });
  p.calls = (cmd) => p.evaluate((c) => window.__calls.filter((x) => x[0] === c).map((x) => x[1]), cmd);
  p.conn = (ip) => p.locator(".conn-tree .conn-row", { hasText: ip }).first();
  p.toast = (t) => p.locator(".toast", { hasText: t }).first();
  return p;
}
const has = (p, sel, text) => p.locator(sel, { hasText: text }).first().waitFor();
const PROMPT = "admin@mx:/var/log/mxone$ ";

// Una terminal que repite lo que se escribe, como un equipo de verdad.
const shell = String.raw`
  window.__typed ||= [];
  window.__say ||= (id, t) => window.__DRAKODE_MOCK__.emit("term", { id, kind: "data", data: btoa(String.fromCharCode(...new TextEncoder().encode(t))) });
  if (c === "term_open") { const id = (window.__n = (window.__n || 0) + 1); setTimeout(() => window.__say(id, "${PROMPT}"), 60); return { id, log: "" }; }
  if (c === "term_write") { window.__typed.push(a.data); if (!a.data.startsWith("\x1b")) window.__say(a.id, a.data.replace("\r", "\r\n")); return null; }`;

// Un servidor con dos carpetas, y una carpeta de este PC.
const FILES = String.raw`
  const f = (path, dir = false) => ({ name: path.split(/[\\/]/).pop(), path, dir, size: 1200, modified: 1765000000, hidden: false });
  if (c === "sftp_list") {
    if (a.path === "/var/log/mxone") return [f("/var/log/mxone/viejos", true), f("/var/log/mxone/trunk.log"), f("/var/log/mxone/sip.log")];
    if (a.path === "/home/admin") return [f("/home/admin/notas.txt")];
    if (a.path === "/var/log") return [f("/var/log/mxone", true), f("/var/log/messages")];
    throw { code: "io", message: "Permiso denegado" };
  }
  if (c === "sftp_read_text") return { path: a.path, text: "hola", encoding: "utf-8", eol: "LF", binary: false, size: 4, modified: 1 };
  if (c === "walk_files") return ["Logs\\2026\\trunk-norte.log", "mxone-config.txt", "Capturas\\trunk.png"];
  if (c === "folder_search") return { files: [], total: 0, truncated: false, skipped: [], scanned: 12, ms: 3 };`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (p, id, text) => p.evaluate(([i, t]) => window.__say(i, t), [id, text]);
const wrote = (p) => p.evaluate(() => (window.__typed || []).join(""));
const act = (p, name) => p.locator(".act").and(p.getByLabel(name)).first();
const field = (p) => p.locator(".side-pane:visible .side-top .side-filter");
const plus = (p) => p.locator(".side-pane:visible .side-plus").click();

const tests = {
  // Los filtros salen al pulsar en el campo y se quedan mientras haya uno puesto.
  async filtros() {
    const p = await open("filtros", "", { settings: { treeAuto: true } });
    const chips = p.locator(".conn-pane .side-chips");
    assert.equal(await chips.isVisible(), false);
    await p.shot("reposo");
    await field(p).click();
    await chips.waitFor();
    await p.getByRole("button", { name: "RDP", exact: true }).click();
    assert.ok(await field(p).evaluate((e) => e === document.activeElement), "el campo no pierde el teclado");
    const n = await p.locator(".conn-tree .conn-row").count();
    assert.ok(n > 0 && n < 6, `solo RDP: ${n}`);
    await p.shot("filtros");
    await p.locator(".titlebar").click({ position: { x: 600, y: 10 } });
    await field(p).evaluate((e) => e.blur());
    assert.ok(await chips.isVisible());
    await p.getByRole("button", { name: "RDP", exact: true }).click();
    assert.ok(await p.locator(".conn-tree .conn-row").count() > n);
    await plus(p);
    await p.getByText("Dejar el árbol fijo al conectar").click();
    await plus(p);
    await has(p, ".menu", "✓ Dejar el árbol fijo");
  },
  // Cada botón con su nombre; el de lo que ya se ve, lo esconde.
  async botones() {
    const p = await open("botones");
    assert.deepEqual(await p.locator(".act").allInnerTexts(), ["Conexiones", "Archivos", "Túneles", "Fragmentos", "Trazas", "Claves", "Ajustes"]);
    assert.equal(await p.locator(".act[role=tab]").count(), 5);
    await act(p, "Túneles").click();
    await has(p, ".side-pane:visible h2", "Túneles");
    await act(p, "Túneles").click();
    await p.waitForFunction(() => !document.querySelector(".side-main").offsetWidth);
    await act(p, /^Claves/).click();
    await has(p, ".side-pane:visible", "Abre un equipo");
    assert.ok(await act(p, "Analizar una traza SIP…").isVisible());
    await p.shot("botones");
  },
  // Archivos sigue a la sesión de delante y devuelve lo de este PC al quitarla.
  async archivos() {
    const p = await open("archivos", shell + FILES);
    await p.locator(".conn-tree .conn-row", { hasText: "10.40.0.10" }).first().dblclick();
    await p.locator(".tab.active .tlive.on").waitFor();
    await wait(400);
    await act(p, /^Archivos/).click();
    await p.mouse.move(900, 500);
    await has(p, ".files-pane .node", "trunk.log");
    await has(p, ".files-pane .segmentos [aria-pressed=true]", "MX-ONE");
    await p.shot("equipo");
    // Navegar a mano se respeta hasta que la terminal cambia de carpeta.
    await p.getByLabel("Carpeta superior").click();
    await has(p, ".files-pane .node", "messages");
    await wait(2500);
    await has(p, ".files-pane .node", "messages");
    await say(p, 1, "\r\nadmin@mx:~$ ");
    await has(p, ".files-pane .node", "notas.txt");
    // Lo que se abre a mano manda, y se puede volver.
    await p.getByRole("button", { name: "Este PC", exact: true }).click();
    await p.locator(".files-pane .ex-place", { hasText: "Carpeta personal" }).click();
    await has(p, ".files-pane .node", "informe.pdf");
    await wait(2500);
    await has(p, ".files-pane .node", "informe.pdf");
    // Un clic elige; sin elegir nada no se puede subir.
    const sube = p.locator(".sec-pie button", { hasText: "Subir a MX-ONE" });
    assert.equal(await sube.isEnabled(), false);
    await p.locator(".files-pane .node", { hasText: "informe.pdf" }).click();
    await sube.click();
    await p.waitForFunction(() => window.__calls.some(([c]) => c === "transfer_enqueue"));
    const up = (await p.calls("transfer_enqueue"))[0].items[0];
    assert.deepEqual([up.connId, up.direction, up.remote], ["c5", "up", "/home/admin"]);
    await p.locator(".files-pane .segmentos button", { hasText: "MX-ONE" }).click();
    await has(p, ".files-pane .node", "notas.txt");
    await p.locator(".files-pane .node", { hasText: "notas.txt" }).click();
    await p.getByRole("button", { name: "Bajar a este PC" }).click();
    await p.waitForFunction(() => window.__calls.filter(([c]) => c === "transfer_enqueue").length === 2);
    const down = (await p.calls("transfer_enqueue"))[1].items[0];
    assert.deepEqual([down.direction, down.remote], ["down", "/home/admin/notas.txt"]);
    await p.locator(".files-pane .node", { hasText: "notas.txt" }).dblclick();
    await has(p, ".tab.active", "notas.txt");
    await p.locator(".tab.active").click({ button: "middle" });
    await p.locator(".tab.active", { hasText: "MX-ONE" }).waitFor();
    // Sin permiso para esa carpeta, la de inicio.
    await say(p, 1, "\r\nadmin@mx:/root$ ");
    await wait(2600);
    await has(p, ".files-pane .node", "notas.txt");
    // Al cerrar la sesión vuelve lo de este PC.
    await p.locator(".tab.active").click({ button: "middle" });
    await p.locator(".scrim").getByRole("button", { name: "Cerrar", exact: true }).click();
    await has(p, ".files-pane .node", "informe.pdf");
    assert.equal(await p.locator(".toast.error").count(), 0);
  },
  async buscar() {
    const p = await open("buscar", FILES);
    await act(p, /^Archivos/).click();
    await p.locator(".files-pane .ex-place", { hasText: "Carpeta personal" }).click();
    await has(p, ".files-pane .node", "informe.pdf");
    await field(p).fill("trunk log");
    await has(p, ".node.found", "trunk-norte.log");
    assert.equal(await p.locator(".node.found").count(), 1);
    await p.shot("nombre");
    await field(p).fill("snmp");
    await p.getByRole("button", { name: "Contenido", exact: true }).click();
    await p.waitForFunction(() => window.__calls.some(([c, a]) => c === "folder_search" && JSON.stringify(a).includes("snmp")));
    assert.equal(await p.locator(".fs-row:visible").count(), 0, "opciones y reemplazar, solo si se piden");
    await p.getByRole("button", { name: "Opciones", exact: true }).click();
    await p.getByRole("button", { name: "Reemplazar", exact: true }).click();
    await p.shot("contenido");
    // Con el atajo se llega aquí desde cualquier panel.
    await act(p, /^Conexiones/).click();
    await p.keyboard.press("Control+Shift+F");
    await p.locator(".files-pane.by-content").waitFor();
    assert.equal(await act(p, /^Archivos/).getAttribute("aria-selected"), "true");
    await field(p).press("Escape");
    await has(p, ".files-pane .node", "informe.pdf");
  },
  // Con una terminal delante se escriben en ella sin ejecutarse; si no, en el editor.
  async fragmentos() {
    const SNIPS = String.raw`
      const D = "C:\\F", s = (n, dir) => ({ name: n, path: D + "\\" + n, dir, size: 90, modified: 1, hidden: false });
      if (c === "stat_path" && a.path === D) return { exists: true, dir: true, size: 0, modified: 1 };
      if (c === "list_dir" && a.path === D) return [s("puertos.txt", false), s("reinicio.txt", false)];
      if (c === "read_text_file" && a.path.startsWith(D)) return { path: a.path, text: a.path.includes("puertos") ? "# Quién escucha\r\nss -ltnp | grep \${1:5060}\r\n" : "systemctl stop snmpd\r\nsystemctl start snmpd\r\n", encoding: "utf-8", eol: "CRLF", binary: false, size: 90 };`.replace("\\${1", "${1");
    const p = await open("fragmentos", shell + SNIPS, { settings: { snippetsDir: "C:\\F" } });
    await p.locator(".conn-tree .conn-row", { hasText: "10.40.0.10" }).first().dblclick();
    await p.locator(".tab.active .tlive.on").waitFor();
    await wait(400);
    await act(p, "Fragmentos").click();
    await has(p, ".fragmento code", "ss -ltnp | grep 5060");
    await p.shot("lista");
    await p.locator(".fragmento", { hasText: "puertos" }).click();
    await p.waitForFunction(() => (window.__typed || []).join("").includes("grep 5060"));
    assert.ok(!/[\r\n]/.test(await wrote(p)), "no se ejecuta");
    await p.shot("escrito");
    await say(p, 1, "\r\nadmin@mx:/var/log/mxone$ ");
    await p.waitForFunction(() => [...document.querySelectorAll(".xterm-rows > div")].filter((r) => r.textContent.includes("mxone$")).length === 2);
    await wait(200);
    const before = await wrote(p);
    await p.locator(".fragmento", { hasText: "reinicio" }).click();
    await p.locator(".scrim").getByRole("button", { name: "Cancelar" }).click();
    await wait(200);
    assert.equal(await wrote(p), before, "varias líneas: antes se pregunta");
  },
};
const only = process.env.ONLY?.split(",");
const bad = [];
await Promise.all(Object.entries(tests).filter(([k]) => !only || only.includes(k)).map(async ([k, f]) => {
  try { await f(); } catch (e) { if (out) await pages[k]?.screenshot({ path: join(out, `fallo-${k}.png`) }).catch(() => {}); bad.push(`${k}: ${e.message}\n${(e.stack || "").split("\n").filter((l) => l.includes("menu.mjs")).slice(0, 2).join("\n")}`); }
}));
await browser.close();
server.close();
if (bad.length || errors.length) {
  console.error([...bad, ...errors].join("\n\n"));
  process.exit(1);
}
console.log("Menú de la izquierda: OK");
