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
    await d.getByLabel("IP de la máquina").fill("192.168.1.60");
    await d.getByLabel("La contraseña que inventaste").fill("mal");
    await d.getByRole("button", { name: "Probar" }).click();
    await has(p, ".dialog.bridge .br-say.err", /contraseña/i);
    await d.getByLabel("La contraseña que inventaste").fill("clave-larga");
    await d.getByRole("button", { name: "Probar" }).click();
    await p.waitForFunction(() => document.querySelector(".br-say")?.textContent && !document.querySelector(".br-say.err"));
    await p.shot("probado");
    await d.getByRole("button", { name: "Guardar" }).click();
    await d.waitFor({ state: "detached" });
    const saved = await p.evaluate(() => window.__DRAKODE_MOCK__.handlers.conn_list().find((c) => c.host === "192.168.1.60"));
    assert.equal(saved.host, "192.168.1.60");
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

  // 2.5: la VPN corta la red con la máquina. Se dice, y se abre allí por la carpeta.
  async cortada() {
    const p = await open("cortada", `if (c === "route_check") throw { code: "hop_down", message: "no llega" }; if (c === "rdp_connect") return 7;
      if (c === "write_text_file" && a.path.endsWith("drakode-mv-peticion.json") && !window.__mute) { const r = JSON.parse(a.text); window.__DRAKODE_MOCK__.files["C:\\\\comun\\\\drakode-mv-respuesta.json"] = JSON.stringify({ v: 1, n: r.n, equipo: "MV-PRUEBAS", estado: r.tipo === "hola" ? "hola" : "abierta" }); }`,
      { settings: { syncDir: "C:\\comun" }, before: `window.__DRAKODE_ROUTES__ = { clients: { "hospital norte": "c8" }, bridges: ["c8"], here: false }` });
    await p.conn("10.40.0.21").dblclick();
    await has(p, ".main", "la VPN corta la red entre los dos");
    await p.shot("aviso");
    assert.deepEqual((await p.calls("route_vpn")).at(-1), { client: "Hospital Norte", how: "corta" });
    await p.locator(".main").getByRole("button", { name: "Abrir en mi MV" }).first().click();
    await p.toast("se ha abierto en MV-PRUEBAS").waitFor();
    // Lo que se deja en la carpeta: qué conexión y nada más.
    const last = JSON.parse((await p.calls("write_text_file")).filter((x) => x.path.endsWith("peticion.json")).at(-1).text);
    assert.deepEqual(Object.keys(last).sort(), ["de", "id", "n", "tipo", "v"]);
    assert.equal(last.id, "c6");
    // «Sí, siempre»: la próxima va sola a la máquina.
    await p.toast("¿Abro siempre").getByRole("button", { name: "Sí, siempre" }).click();
    await p.waitForFunction(() => window.__DRAKODE_MOCK__.routes.vpn["hospital norte"] === "mv");
    const n = (await p.calls("rdp_connect")).length;
    await p.conn("10.40.0.10").dblclick();
    await p.waitForFunction(() => window.__calls.some((x) => x[0] === "write_text_file" && x[1].text.includes('"c5"')));
    assert.equal((await p.calls("sftp_connect")).filter((x) => x.id === "c5" || x.connId === "c5").length, 0, "en el PC no se intenta");
    assert.equal((await p.calls("rdp_connect")).length, n);
    // Si la máquina no contesta, se dice.
    await p.evaluate(() => (window.__mute = true));
    await p.conn("10.40.0.10").dblclick();
    await p.locator(".toast", { hasText: "La máquina virtual no contesta" }).waitFor({ timeout: 20000 });
    await p.context().close();
  },

  // 2.5: el otro lado: la máquina abre solo lo que ya tiene guardado.
  async maquina() {
    const p = await open("maquina", "", { settings: { syncDir: "C:\\comun" }, before: `window.__DRAKODE_ROUTES__ = { here: true, bridges: ["c8"] }` });
    const file = (n) => `C:\\comun\\drakode-mv-${n}.json`;
    const ask = async (o) => {
      await p.evaluate(([f, t]) => (window.__DRAKODE_MOCK__.files[f] = t), [file("peticion"), typeof o === "string" ? o : JSON.stringify(o)]);
      await p.waitForTimeout(3300);
      return p.evaluate((f) => JSON.parse(window.__DRAKODE_MOCK__.files[f] || "null"), file("respuesta"));
    };
    const opened = async () => (await p.calls("term_open")).length + (await p.calls("rdp_connect")).length;
    await p.waitForTimeout(3300);
    assert.equal((await ask("{ a medias")), null, "un archivo a medias no hace nada");
    assert.equal((await ask({ v: 1, n: "a1", de: "PC", tipo: "hola", id: "" })).estado, "hola");
    // Con datos de más (dirección, orden) solo cuenta el id, y ese no existe.
    assert.equal((await ask({ v: 1, n: "a2", de: "PC", tipo: "abrir", id: "inventada", host: "10.6.6.6", commands: ["reboot"] })).estado, "no-esta");
    assert.equal((await ask({ v: 1, n: "a3", de: "PC", tipo: "ejecutar", id: "c1" })).estado, "no");
    assert.equal((await ask({ v: 1, n: "a4", de: "PC", tipo: "abrir", id: "c8" })).estado, "no", "la propia máquina no");
    assert.equal(await opened(), 0);
    assert.equal((await ask({ v: 1, n: "a5", de: "PC-DANY", tipo: "abrir", id: "c5" })).estado, "abierta");
    await p.toast("pedida desde PC-DANY").waitFor();
    await p.waitForSelector(".term-host .xterm-rows");
    assert.equal(await opened(), 1);
    await p.waitForTimeout(2000);
    assert.equal(await opened(), 1, "la misma petición no se abre dos veces");
    await p.shot("abierta");
    await p.context().close();
  },

  // 2.5: esta vez por la máquina, sin cambiar lo guardado.
  async esta_vez() {
    const p = await open("esta-vez", "", { before: `window.__DRAKODE_ROUTES__ = { bridges: ["c8"], here: false }` });
    await p.conn("10.40.0.10").click({ button: "right" });
    await p.locator(".menu button", { hasText: /^Abrir$/ }).hover();
    await p.shot("menu");
    await p.locator(".menu button", { hasText: "Esta vez por" }).click();
    await p.waitForSelector(".term-host .xterm-rows");
    assert.deepEqual((await p.calls("route_once"))[0], { id: "c5", via: "c8" });
    for (const c of ["conn_save", "route_client", "route_learn"]) assert.equal((await p.calls(c)).filter((x) => x.via !== null).length, 0, `${c}: no se guarda nada`);
    await p.context().close();
  },

  // 2.5: la bóveda de la empresa en «Equipo», a la vez que la personal.
  async equipo() {
    const p = await open("equipo", "", { ...unlocked, settings: { clientView: "cards" } });
    await p.keyboard.press("Control+Comma");
    await p.locator(".s-nav", { hasText: "Bitwarden" }).click();
    const row = p.locator(".bw-account", { hasText: "Sin configurar" });
    await row.scrollIntoViewIfNeeded();
    await row.getByRole("button", { name: "Conectar…" }).click();
    const d = p.locator(".dialog");
    await d.getByLabel("Servidor").fill("https://vw.empresa.example");
    await d.getByLabel("Correo").fill("tecnico@empresa.example");
    await p.shot("cuenta");
    await d.getByRole("button", { name: "Seguir" }).click();
    await p.locator(".dialog input[type=password]").fill("maestra");
    await p.locator(".dialog").getByRole("button", { name: "Desbloquear" }).click();
    await has(p, ".bw-tree", "3 conexiones de 2 clientes");
    const [u] = await p.calls("bw_unlock");
    assert.deepEqual([u.team, u.email, u.server], [true, "tecnico@empresa.example", "https://vw.empresa.example"]);
    assert.equal((await p.calls("bw_logout")).length, 0, "la personal sigue abierta");
    await p.locator(".bw-tree", { hasText: "3 conexiones de 2" }).scrollIntoViewIfNeeded();
    await p.shot("cargada");
    // La que ya estaba en Personal, desde esa misma entrada.
    await p.getByRole("button", { name: "Quitarlas de mi árbol…" }).click();
    await p.locator(".dialog").getByRole("button", { name: "Quitarlas", exact: true }).click();
    await has(p, ".bw-tree", "Quitadas de tu árbol");
    assert.deepEqual((await p.calls("conn_delete_many"))[0], { ids: ["c1"] });
    assert.ok(!JSON.stringify(await p.evaluate(() => window.__calls.filter((x) => /^save_/.test(x[0])))).includes("maestra"));
    // En el árbol, aparte de lo suyo, y con su contraseña de la otra bóveda.
    await has(p, ".conn-section", "Equipo");
    await has(p, ".conn-section", "Personal");
    const folder = p.locator(".conn-tree .conn-folder", { hasText: "Clínica Prueba" }).first();
    await folder.waitFor();
    if (!(await p.conn("10.50.0.12").isVisible())) await folder.locator(".chev").click();
    if (!(await p.conn("10.50.0.12").isVisible())) await p.locator(".conn-tree .conn-folder", { hasText: "Sede" }).first().locator(".chev").click();
    await p.shot("arbol");
    // Bloqueada: se pide desbloquear la de la empresa, no la personal.
    await p.evaluate(() => window.__DRAKODE_MOCK__.handlers.bw_lock({ team: true }));
    await p.locator(".conn-tree .conn-folder", { hasText: "Clínica Prueba" }).first().locator(".label").click();
    await has(p, ".cpage", "OAS2");
    await p.locator("[data-bw]").first().click();
    await has(p, ".menu", "Empresa");
    await p.shot("llave");
    await p.keyboard.press("Escape");
    await p.context().close();
  },

  // 2.5: todas las sesiones a la vista, y el material del cliente.
  async vista() {
    const p = await open("vista", `if (c === "rdp_connect") return 7`);
    await p.keyboard.press("Control+Shift+A");
    await p.toast("No hay ninguna sesión abierta").waitFor();
    for (const ip of ["10.129.10.10", "10.40.0.10", "10.129.10.31"]) {
      await p.conn(ip).dblclick();
      await p.waitForTimeout(500);
    }
    await p.evaluate(() => [1, 2, 3].forEach((id) => window.__DRAKODE_MOCK__.emit("term", { id, kind: "data", data: btoa("admin@equipo:~$ uptime\r\n 10:02 up 41 days, load average: 0.12\r\nadmin@equipo:~$ ") })));
    await p.waitForTimeout(400);
    await p.keyboard.press("Control+Shift+A");
    const ov = p.locator(".ov");
    await ov.waitFor();
    assert.equal(await ov.locator("section").count(), 2, "agrupadas por cliente");
    for (const b of await ov.locator(".ov-card").all()) assert.ok((await b.boundingBox()).height > 150, "todas las tarjetas se ven enteras");
    await p.waitForTimeout(500);
    await p.shot("todas");
    await ov.getByLabel("Filtrar por equipo o cliente").fill("hospital");
    assert.equal(await ov.locator("section").count(), 1);
    await p.keyboard.press("Escape");
    await ov.waitFor({ state: "detached" });
    await p.keyboard.press("Control+Shift+A");
    await ov.locator("section", { hasText: "Hospital Norte" }).getByRole("button").first().click();
    await ov.waitFor({ state: "detached" });
    await p.waitForFunction(() => document.querySelector(".tb-crumbs .here")?.textContent.includes("MX-ONE"));
    await p.locator(".conn-tree .conn-folder", { hasText: "Cliente Ejemplo" }).first().locator(".label").click();
    // Pase de acceso: los datos de la VPN, con su botón de copiar.
    const pass = p.locator(".pass");
    await pass.getByText("vpn.cliente.example").waitFor();
    assert.match(await pass.textContent(), /10443.*ANA.*FortiToken/s);
    await pass.getByRole("button", { name: "Copiar puerto" }).click();
    await p.toast("Puerto en el portapapeles").waitFor();
    await p.shot("pase");
    // Material: lo último en la página, y todo por días en su pestaña.
    await p.locator(".cp-material .mat-item").last().scrollIntoViewIfNeeded();
    await p.locator(".cp-material .mat-item .th img").first().waitFor();
    assert.equal(await p.locator(".cp-material .mat-item").count(), 3);
    await p.shot("material");
    await p.getByRole("button", { name: "Ver todo (6)" }).click();
    const mat = p.locator(".mat-page");
    await mat.getByText("Grabación, 4 min").waitFor();
    assert.equal(await mat.locator(".mat-item").count(), 6);
    assert.equal(await mat.locator("h2").count(), 6, "un título por día");
    await p.waitForTimeout(300);
    await p.shot("material-todo");
    await mat.getByRole("button", { name: "Capturas" }).click();
    assert.equal(await mat.locator(".mat-item").count(), 2);
    await p.context().close();
  },

  // 2.5: la ruta en el título, Ctrl+Tab con miniaturas y la franja del corte.
  async ruta() {
    const p = await open("ruta", `if (c === "rdp_connect") return 7; if (c === "sftp_connect" && window.__hold) await window.__hold;
      if (c === "sftp_connect" && window.__off) throw { code: "timeout", message: "sin respuesta" }`);
    assert.equal(await p.locator(".tb-crumbs button").count(), 0, "sin nada abierto no hay ruta");
    // Los pasos, sobre una línea.
    await p.evaluate(() => { window.__hold = new Promise((r) => { window.__go = r; }); });
    await p.conn("10.40.0.10").dblclick();
    await has(p, ".cs-step.run b", "MX-ONE");
    await p.waitForTimeout(250);
    await p.shot("pasos");
    const tops = await p.locator(".cs-step").evaluateAll((l) => l.map((e) => e.getBoundingClientRect().top));
    assert.equal(new Set(tops).size, 1, "todos en la misma línea");
    await p.evaluate(() => { window.__hold = null; window.__go(); });
    await p.waitForSelector(".cs-wrap", { state: "detached" });
    const here = p.locator(".tb-crumbs .here");
    assert.match(await p.locator(".tb-crumbs").textContent(), /Hospital Norte.*MX-ONE/);
    assert.equal(await p.locator(".tb-tabs").isVisible(), false);
    for (const ip of ["10.129.10.10", "10.129.10.31"]) {
      await p.conn(ip).dblclick();
      await p.waitForTimeout(400);
    }
    await p.evaluate(() => [1, 2, 3].forEach((id) => window.__DRAKODE_MOCK__.emit("term", { id, kind: "data", data: btoa("admin@equipo:/var/log$ uptime\r\n 10:02 up 41 days, load average: 0.12\r\nadmin@equipo:/var/log$ ") })));
    await here.click();
    const far = p.locator(".menu button", { hasText: "Abiertas en otros clientes" });
    assert.match(await far.textContent(), /1/);
    assert.equal(await p.locator(".menu button.current").count(), 1);
    await p.shot("menu");
    await far.hover();
    await p.locator(".menu button", { hasText: "MX-ONE · Hospital Norte" }).click();
    await has(p, ".tb-crumbs", "Hospital Norte");
    await p.locator(".tb-crumbs button").first().click();
    await p.shot("clientes");
    await p.locator(".menu button", { hasText: "Cliente Ejemplo" }).click();
    await has(p, ".tb-crumbs", "Cliente Ejemplo");

    // Un toque rápido cambia sin enseñar nada; manteniendo Ctrl se ven y se entra al soltar.
    const now = () => here.textContent();
    const a = await now();
    await p.keyboard.press("Control+Tab");
    const b = await now();
    assert.notEqual(a, b);
    assert.equal(await p.locator(".sw").count(), 0);
    await p.keyboard.down("Control");
    await p.keyboard.press("Tab");
    await p.locator(".sw .sw-card.on").waitFor();
    assert.equal(await now(), b, "no se cambia hasta soltar");
    await p.waitForTimeout(150);
    await p.shot("ctrl-tab");
    await p.keyboard.press("ArrowDown");
    await has(p, ".sw p", "Hospital Norte");
    await p.keyboard.up("Control");
    await p.waitForSelector(".sw", { state: "detached" });
    await has(p, ".tb-crumbs", "Hospital Norte");

    // Se corta: franja con cuenta atrás, sin tapar la sesión ni avisar en la esquina.
    const strip = p.locator(".cut-strip");
    await p.evaluate(() => { window.__off = true; window.__DRAKODE_MOCK__.emit("term", { id: 1, kind: "closed", dropped: true }); });
    await strip.getByText(/MX-ONE se ha cortado a las \d\d:\d\d/).waitFor();
    assert.match(await strip.textContent(), /Se vuelve a probar en \d+ s, en la misma carpeta/);
    await p.waitForTimeout(300);
    await p.shot("corte");
    assert.equal(await p.locator(".toast").count(), 0);
    await strip.getByRole("button", { name: "Probar ahora" }).click();
    await strip.getByText(/Se vuelve a probar en ([5-9]|\d\d) s/).waitFor();
    assert.equal(await p.locator(".cs-wrap").count(), 0, "al reintentar no se tapa la sesión");
    await p.keyboard.press("Control+Shift+A");
    await p.locator(".ov-card.cut", { hasText: "Cortada a las" }).waitFor();
    await p.shot("vista-cortada");
    await p.keyboard.press("Escape");
    await p.evaluate(() => { window.__off = false; });
    await strip.getByRole("button", { name: "Probar ahora" }).click();
    await has(p, ".term-banner", "Conexión recuperada");
    assert.equal(await strip.count(), 0);
    // Y otra vez: ahora se cierra la pestaña desde la franja.
    await p.evaluate(() => window.__DRAKODE_MOCK__.emit("term", { id: 4, kind: "closed", dropped: true }));
    await strip.getByRole("button", { name: "Cerrar" }).click();
    await strip.waitFor({ state: "detached" });
    // El que quiera las pestañas las tiene en Ajustes.
    await p.context().close();
    const q = await open("pestanas", "", { settings: { tabsBar: "tabs" } });
    await q.conn("10.129.10.10").dblclick();
    await q.locator(".tb-tabs .tab.active").waitFor();
    assert.equal(await q.locator(".tb-crumbs").isVisible(), false);
    await q.context().close();
  },

  // 2.5: si no llega, la línea se para en ese paso; y el escritorio remoto cortado, con la misma franja.
  async parada() {
    const p = await open("parada", `if (c === "rdp_connect") { window.__rdp = (window.__rdp || 6) + 1; return window.__rdp; }
      if (c === "sftp_connect") throw { code: "timeout", message: "Sin respuesta de 10.40.0.10:22 (tiempo de espera agotado)" }; if (c === "test_probe") return { ok: false, ms: 0, error: "no" }`);
    await p.conn("10.40.0.10").dblclick();
    await has(p, ".cs-step.fail b", "MX-ONE");
    await has(p, ".cs-why", "Sin respuesta");
    await p.getByRole("button", { name: "Conectar cuando responda" }).waitFor();
    await p.waitForTimeout(300);
    await p.shot("ssh");
    await p.conn("10.40.0.21").dblclick();
    await p.waitForFunction(() => window.__rdp === 7);
    const ev = (e) => p.evaluate((x) => window.__DRAKODE_MOCK__.emit("rdp", x), e);
    await p.waitForTimeout(200);
    await ev({ id: 7, kind: "connected", width: 1280, height: 720, text: "" });
    await p.waitForSelector(".rdp-overlay", { state: "hidden" });
    await ev({ id: 7, kind: "closed", dropped: true, text: "se perdió la red" });
    await p.locator(".cut-strip", { hasText: "InAttend se ha cortado a las" }).waitFor();
    await p.shot("rdp");
    await p.getByRole("button", { name: "Probar ahora" }).click();
    await p.waitForFunction(() => window.__rdp === 8);
    await p.waitForTimeout(200);
    await ev({ id: 8, kind: "connected", width: 1280, height: 720, text: "" });
    await p.locator(".cut-strip").waitFor({ state: "detached" });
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
