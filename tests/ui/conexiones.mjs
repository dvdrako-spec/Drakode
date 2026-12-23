// 2.4: rutas, máquina virtual como puente, acceso en la pestaña, túneles,
// guardar en Bitwarden y árbol que se aparta, con el backend simulado.
// Uso: npm run build && node tests/ui/conexiones.mjs [carpeta-capturas]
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

/** `hook`: código que ve cada orden antes que mock.js (`c` el nombre, `a` los datos). */
async function open(name, hook = "", { settings = {}, before = "" } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: out ? 2 : 1 });
  await ctx.addInitScript(`${before};window.__DRAKODE_SETTINGS__ = ${JSON.stringify({ theme: "dark", termGpu: "off", ...settings })};\n${mock}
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
  p.shot = (n) => out && p.screenshot({ path: join(out, `conexiones-${name}-${n}.png`) });
  p.calls = (cmd) => p.evaluate((c) => window.__calls.filter((x) => x[0] === c).map((x) => x[1]), cmd);
  p.conn = (ip) => p.locator(".conn-tree .conn-row", { hasText: ip }).first();
  p.toast = (t) => p.locator(".toast", { hasText: t }).first();
  return p;
}
const has = (p, sel, text) => p.locator(sel, { hasText: text }).first().waitFor();
const unlocked = { before: "window.__DRAKODE_UNLOCKED__ = true" };

const tests = {
  // La máquina virtual: se prepara, se prueba y un cliente entero pasa por ella.
  async puente() {
    const p = await open("puente", `if (c === "sftp_test" && a.secret !== "clave-larga") throw { code: "auth_failed", message: "no" };
      if (c === "routes_get" && window.__vpnOff) window.__vpnOff++;
      if (c === "route_check" && window.__vpnOff) throw { code: "via_dest", message: "no llega" }`, unlocked);
    await p.locator(".hm-client", { hasText: "Hospital Norte" }).click();
    await p.locator(".cp-btn", { hasText: "Pasar por…" }).click();
    await p.shot("menu");
    await p.locator(".menu button", { hasText: "Preparar mi máquina virtual" }).click();
    const d = p.locator(".dialog.bridge");
    assert.ok(await d.getByLabel("Hospital Norte").isChecked(), "el cliente desde el que se abre viene marcado");
    await d.getByRole("button", { name: "Copiar el texto" }).click();
    await p.waitForFunction(() => window.__calls.some((x) => x[0] === "bridge_script"));
    await d.getByLabel("IP de la máquina").fill("192.168.1.50");
    await d.getByLabel("La contraseña que inventaste").fill("mal");
    await d.getByRole("button", { name: "Probar" }).click();
    await has(p, ".dialog.bridge .br-say.err", /contraseña/i);
    await d.getByLabel("La contraseña que inventaste").fill("clave-larga");
    await d.getByRole("button", { name: "Probar" }).click();
    await p.waitForFunction(() => document.querySelector(".br-say")?.textContent && !document.querySelector(".br-say.err"));
    await p.shot("probado");
    await d.getByRole("button", { name: "Guardar" }).click();
    await d.waitFor({ state: "detached" });
    const saved = await p.evaluate(() => window.__DRAKODE_MOCK__.handlers.conn_list().find((c) => c.host === "192.168.1.50"));
    assert.equal(saved.host, "192.168.1.50");
    assert.ok(!JSON.stringify(saved).includes("clave-larga"), "la contraseña no va en la conexión");
    const [rc] = await p.calls("route_client");
    assert.equal(rc.client.toLowerCase(), "hospital norte");
    assert.equal(rc.via, saved.id);
    await has(p, ".cp-btn", "Por Mi MV");
    await p.shot("cliente");
    // Con la VPN quitada, lo dice.
    await p.evaluate(() => (window.__vpnOff = 1));
    await p.conn("10.40.0.21").dblclick();
    await has(p, ".main", "¿Has conectado la VPN en ella?");
    await p.shot("sin-vpn");
    await p.context().close();
  },

  // Rechaza la contraseña: se pide en la pestaña, y después se ofrece guardarlo.
  async acceso() {
    const p = await open("acceso", `if (c === "sftp_connect" && a.secret !== "nueva") throw { code: "auth_failed", message: "no" };
      if (c === "bw_entries") return [...await old(c, a), { id: "e9", name: "CLIENTE EJEMPLO > MX-ONE - soporte - SSH", user: "soporte", host: "10.129.10.10" }]`, unlocked);
    await p.conn("10.129.10.10").dblclick();
    const f = p.locator(".term-tab .acc");
    await f.waitFor();
    assert.equal(await f.getByLabel("Usuario").inputValue(), "admin");
    await has(p, ".acc-more button", "soporte");
    await p.shot("pide");
    await f.getByLabel("Usuario").fill("root");
    await f.getByLabel("Contraseña").fill("nueva");
    await p.keyboard.press("Enter");
    await p.waitForSelector(".term-host .xterm-rows");
    await f.waitFor({ state: "detached" });
    assert.deepEqual((await p.calls("conn_login"))[0], { connId: "c1", user: "root", item: "", keep: false });
    assert.equal((await p.calls("conn_save")).length, 0, "no se guarda nada sin decir que sí");
    const t = p.toast("Has entrado como «root»");
    await t.waitFor();
    await p.shot("ofrece");
    await t.getByRole("button", { name: "Guardar" }).click();
    await p.toast("Guardado en tu Bitwarden").waitFor();
    assert.equal((await p.calls("conn_save"))[0].conn.user, "root");
    const [bw] = await p.calls("bw_save");
    assert.equal(bw.withPassword, true);
    assert.equal(bw.password, null, "la contraseña no vuelve a pasar por la interfaz");
    // «su» pide la contraseña: botón para escribirla.
    await p.evaluate(() => window.__DRAKODE_MOCK__.emit("term", { id: 1, kind: "data", data: btoa("root@eq:/etc# su - admin\r\nPassword: ") }));
    await p.locator(".ask-pass").waitFor();
    await p.shot("sudo");
    await p.locator(".ask-pass").click();
    await p.waitForFunction(() => window.__calls.some((x) => x[0] === "term_type_secret"));
    assert.equal(await p.locator(".ask-pass").count(), 0);
    await p.context().close();
  },

  // Con la cuenta de la empresa abierta no se escribe en la bóveda.
  async empresa() {
    const p = await open("empresa", `if (c === "sftp_connect" && a.secret !== "nueva") throw { code: "auth_failed", message: "no" }`,
      { before: `window.__DRAKODE_UNLOCKED__ = true; window.__DRAKODE_ACCOUNT__ = { email: "tecnico@empresa.example", server: "https://vw.empresa.example", writable: false }` });
    await p.conn("10.129.10.10").dblclick();
    const f = p.locator(".term-tab .acc");
    await f.getByLabel("Usuario").fill("root");
    await f.getByLabel("Contraseña").fill("nueva");
    await p.keyboard.press("Enter");
    const t = p.toast("¿Lo guardo en la conexión?");
    await t.waitFor();
    await t.getByRole("button", { name: "Guardar" }).click();
    await p.toast("Guardado en la conexión").waitFor();
    assert.equal((await p.calls("bw_save")).length, 0);
    // Y Ajustes dice en qué cuenta se está.
    await p.keyboard.press("Control+Comma");
    await p.locator(".s-nav", { hasText: "Bitwarden" }).click();
    await has(p, ".bw-account", "tecnico@empresa.example · vw.empresa.example");
    await has(p, ".bw-account", "solo la lee");
    await p.shot("ajustes");
    await p.getByRole("button", { name: "Cambiar de cuenta…" }).click();
    await p.locator(".dialog").getByLabel("Personal", { exact: false }).first().check();
    await p.getByLabel("Correo de la cuenta").fill("prueba@example.com");
    await p.locator(".dialog").getByRole("button", { name: "Seguir" }).click();
    await has(p, ".dialog", "prueba@example.com · bitwarden.com");
    assert.equal((await p.calls("bw_logout")).length, 1);
    await p.context().close();
  },

  // Lo mismo en escritorio remoto y web.
  async rdp() {
    const p = await open("rdp", `if (c === "rdp_connect" && !a.password) throw { code: "auth_failed", message: "no" }; if (c === "rdp_connect") return 7`, unlocked);
    await p.conn("10.129.10.20").dblclick();
    const f = p.locator(".acc");
    await f.waitFor();
    await p.shot("pide");
    await f.getByLabel("Usuario").fill("EJEMPLO\\ana");
    await f.getByLabel("Contraseña").fill("x");
    await p.keyboard.press("Enter");
    await p.waitForFunction(() => window.__calls.some((x) => x[0] === "rdp_connect" && x[1].password === "x"));
    assert.equal((await p.calls("conn_login"))[0].user, "EJEMPLO\\ana");
    await p.context().close();
  },

  // No llega directo: entra por el SSH del cliente que ya está abierto y lo recuerda.
  async ruta() {
    const p = await open("ruta", `if (c === "test_probe" && a.host === "10.129.10.20") return { ok: false, ms: 0, error: "no" }; if (c === "rdp_connect") return 7`);
    await p.conn("10.129.10.10").dblclick();
    await p.waitForSelector(".term-host .xterm-rows");
    await p.waitForFunction(() => window.__calls.some((x) => x[0] === "term_open"));
    await p.conn("10.129.10.20").dblclick();
    await p.waitForFunction(() => window.__calls.some((x) => x[0] === "rdp_connect"));
    assert.deepEqual((await p.calls("route_learn")).at(-1), { id: "c2", via: "c1" });
    assert.equal((await p.calls("route_check"))[0].hop, "c1");
    await p.context().close();
  },

  // Apagado: se espera y se abre solo al responder.
  async espera() {
    const p = await open("espera", `if (["sftp_connect"].includes(c) && !window.__up) throw { code: "timeout", message: "connection timed out" }; if (c === "test_probe") return { ok: !!window.__up, ms: 3, error: "" }`);
    await p.conn("10.40.0.10").dblclick();
    await p.getByRole("button", { name: "Conectar cuando responda" }).click();
    await has(p, ".now", "Esperando a MX-ONE");
    await p.shot("esperando");
    await p.evaluate(() => (window.__up = true));
    await p.waitForFunction(() => window.__calls.some((x) => x[0] === "term_open"), null, { timeout: 30000 });
    await p.context().close();
  },

  // Túneles: puerto automático, camino, borrar con «Deshacer» y todos a la vez.
  async tuneles() {
    const p = await open("tuneles", `if (c === "tunnel_start" && window.__noDest) { const r = await old(c, a); r.health = "dest"; r.error = "El destino no contesta"; return r; }`, { settings: { theme: "light" } });
    await p.getByRole("button", { name: "Menú", exact: true }).click();
    await p.locator(".menu button", { hasText: "Túneles" }).click();
    await p.locator(".tvpage").waitFor();
    await p.shot("vacio");
    const add = async (host, port, name) => {
      await p.getByRole("button", { name: "Nuevo túnel" }).click();
      const d = p.locator(".dialog.tv-new");
      await d.getByLabel("Pasando por").selectOption("c5");
      await d.getByLabel("Equipo de destino").fill(host);
      await d.getByLabel("Puerto de destino").fill(port);
      await d.getByLabel("Nombre").fill(name);
      await p.shot(`nuevo-${port}`);
      await d.getByRole("button", { name: "Guardar y encender" }).click();
      await d.waitFor({ state: "detached" });
    };
    await add("10.40.0.21", "443", "Web de InAttend");
    const row = p.locator(".tv-row", { hasText: "Web de InAttend" });
    await has(p, ".tv-row", /Funciona/);
    await p.evaluate(() => (window.__noDest = true));
    await add("10.40.0.22", "3389", "Escritorio de MiCC");
    await p.locator(".tv-row.bad, .tv-row.dest", { hasText: "Escritorio de MiCC" }).waitFor();
    await p.shot("dos");
    const list = (await p.calls("conn_save")).at(-1).conn.tunnels;
    assert.equal(list.length, 2);
    assert.ok(list.every((t) => t.bindPort > 1024), "el puerto se elige solo");
    assert.notEqual(list[0].bindPort, list[1].bindPort);
    await row.getByRole("button", { name: "Borrar" }).click();
    await row.waitFor({ state: "detached" });
    assert.equal((await p.calls("conn_save")).at(-1).conn.tunnels.length, 1);
    await p.toast("borrado").getByRole("button", { name: "Deshacer" }).click();
    await row.waitFor();
    assert.equal((await p.calls("conn_save")).at(-1).conn.tunnels.length, 2);
    await p.getByRole("button", { name: "Apagar todos" }).click();
    await p.getByRole("button", { name: "Encender todos" }).waitFor();
    await p.shot("apagados");
    await p.context().close();
  },

  // El árbol se aparta al conectar, vuelve por el borde y se puede dejar fijo.
  async arbol() {
    const p = await open("arbol", "", { settings: { treeAuto: true } });
    const seen = () => p.evaluate(() => { const r = document.querySelector(".side-main").getBoundingClientRect(); return r.width > 50 && r.right > 60 && getComputedStyle(document.querySelector(".side-main")).visibility !== "hidden"; });
    assert.ok(await seen());
    await p.conn("10.129.10.10").dblclick();
    await p.waitForSelector(".term-host .xterm-rows");
    await p.mouse.move(800, 400);
    await p.waitForFunction(() => document.querySelector(".main").getBoundingClientRect().left < 60);
    await p.mouse.move(3, 400, { steps: 4 });
    await p.locator(".conn-tree .conn-row").first().waitFor();
    assert.ok(await seen());
    await p.waitForTimeout(300);
    await p.shot("asoma");
    await p.locator(".pin-btn").click();
    await p.mouse.move(800, 400);
    await p.waitForFunction(() => document.querySelector(".main").getBoundingClientRect().left > 200);
    await p.context().close();
  },
};
const only = process.env.ONLY?.split(",");
const bad = [];
await Promise.all(Object.entries(tests).filter(([k]) => !only || only.includes(k)).map(async ([k, f]) => {
  try { await f(); } catch (e) { bad.push(`${k}: ${e.message}\n${(e.stack || "").split("\n").filter((l) => l.includes("conexiones.mjs")).slice(0, 2).join("\n")}`); }
}));
await browser.close();
server.close();
if (bad.length || errors.length) {
  console.error([...bad, ...errors].join("\n\n"));
  process.exit(1);
}
console.log("Conexiones: OK");
