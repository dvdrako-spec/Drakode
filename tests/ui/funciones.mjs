// 2.5: administrador, disco, avisos, quién está dentro, reiniciar, contraseña
// caducada, consultas SQL y volver a la versión anterior, con el backend simulado.
// Uso: npm run build && node tests/ui/funciones.mjs [carpeta-capturas]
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
  p.shot = (n) => out && p.screenshot({ path: join(out, `funciones-${name}-${n}.png`) });
  p.calls = (cmd) => p.evaluate((c) => window.__calls.filter((x) => x[0] === c).map((x) => x[1]), cmd);
  p.conn = (ip) => p.locator(".conn-tree .conn-row", { hasText: ip }).first();
  p.toast = (t) => p.locator(".toast", { hasText: t }).first();
  return p;
}
const has = (p, sel, text) => p.locator(sel, { hasText: text }).first().waitFor();
const unlocked = { before: "window.__DRAKODE_UNLOCKED__ = true" };

const say = (p, text, id = 1) => p.evaluate(([i, d]) => window.__DRAKODE_MOCK__.emit("term", { id: i, kind: "data", data: btoa(d) }), [id, text]);
const ssh = async (p) => {
  await p.conn("10.129.10.10").dblclick();
  await p.waitForFunction(() => window.__calls.some((x) => x[0] === "term_open"));
  await p.waitForSelector(".term-host .xterm-rows");
  await say(p, "admin@eq:~$ ");
  await p.waitForTimeout(150);
};
const menu = async (p, item) => {
  await p.locator(".titlebar").getByRole("button", { name: "Menú", exact: true }).click();
  if (item) await p.locator(".menu button", { hasText: item }).first().click();
};
const files = `
  if (c === "sftp_list" && a.path === "/etc/privado" && !a.id.startsWith("admin-")) throw { code: "denied", message: "No tienes permiso" };
  if (c === "sftp_list") return [{ name: "privado", path: "/etc/privado", dir: true, size: 0, modified: 1765000000 }, { name: "rutas.conf", path: a.path + "/rutas.conf", dir: false, size: 40, modified: 1765000000 }];
  if (c === "conn_admin") { window.__admin = true; return { ...(await old("conn_list", {})).find((x) => x.id === a.id), id: "admin-" + a.id, name: "MX-ONE (administrador)", elevated: true, temporary: true }; }
  if (c === "conn_list" && window.__admin) { const l = await old(c, a); const b = l.find((x) => x.id === "c1"); return [...l, { ...b, id: "admin-c1", name: "MX-ONE (administrador)", elevated: true, temporary: true }]; }
  if (c === "sftp_connect" && a.id === "admin-c1" && !window.__sudo) throw { code: "sudo_secret", message: "Hace falta la contraseña" };
  if (c === "sudo_secret") { window.__sudo = a.secret; return null; }`;

const tests = {
  // Filtro del panel remoto: comodines, y parte del nombre como siempre.
  async filtro() {
    const p = await open("filtro", `if (c === "sftp_list") return ["llamada1.pcap", "LLAMADA2.PCAP", "llamada3.pcapng", "messages.log"].map((name) => ({ name, path: a.path + "/" + name, dir: false, size: 40, modified: 1765000000 }));`);
    await p.conn("10.129.10.10").click({ button: "right" });
    await p.locator(".menu button", { hasText: /SFTP|Archivos/ }).first().click();
    const row = p.locator(".frow[data-path]", { hasText: "messages.log" });
    await row.waitFor();
    const pane = p.locator("section.pane[aria-label=Servidor]");
    const names = () => pane.locator(".frow[data-path] .fn > span:last-child").allTextContents();
    const box = pane.locator("input.pfilter");
    await box.fill("*.pcap");
    assert.deepEqual((await names()).sort(), ["LLAMADA2.PCAP", "llamada1.pcap"]);
    await p.shot("comodin");
    await box.fill("pcap");
    assert.equal((await names()).length, 3);
    await box.fill("*.zip");
    await has(p, ".side-note", "Nada coincide con «*.zip»");
    await box.press("Escape");
    assert.equal((await names()).length, 4);
    // 2.9: la barra compara los tamaños, y la vista previa solo ocupa sitio con un archivo elegido.
    const bars = await pane.locator(".fbar i").evaluateAll((l) => l.map((e) => parseFloat(e.style.width)));
    assert.equal(Math.max(...bars), 100, `barras: ${bars}`);
    const prev = p.locator(".fpreview");
    assert.equal(await prev.isVisible(), false);
    await row.click();
    await prev.locator(".pv-name", { hasText: "messages.log" }).waitFor();
    await p.shot("vista-previa");
    // 2.9: la ruta va por partes; cada una lleva a su carpeta y en el hueco se escribe como siempre.
    const path = pane.locator(".ppath");
    await path.fill("/var/log");
    await path.press("Enter");
    await pane.locator(".migas button[aria-current]", { hasText: "log" }).waitFor();
    await pane.locator(".migas button", { hasText: "var" }).click();
    await p.waitForFunction(() => window.__calls.some((x) => x[0] === "sftp_list" && x[1].path === "/var"));
    await pane.locator(".migas button[aria-current]", { hasText: "var" }).waitFor();
    const gap = await pane.locator(".ppbox").boundingBox();
    await p.mouse.click(gap.x + gap.width - 12, gap.y + gap.height / 2);
    assert.equal(await path.evaluate((e) => document.activeElement === e && getComputedStyle(e).opacity), "1");
    assert.equal(await path.inputValue(), "/var");
    await p.context().close();
  },
  // Sin permiso: se ofrece entrar como administrador, se pide la de sudo y no ensucia el árbol.
  async administrador() {
    const p = await open("administrador", files);
    const n = await p.locator(".conn-tree .conn-row").count();
    await ssh(p);
    await menu(p, "Abrir SFTP");
    const row = p.locator(".frow", { hasText: "privado" }).last();
    await row.dblclick();
    await p.toast("No tienes permiso").getByRole("button", { name: "Abrir como administrador" }).click();
    await p.locator(".dialog input[type=password]").fill("s3");
    await p.keyboard.press("Enter");
    await p.waitForFunction(() => window.__calls.some((x) => x[0] === "sftp_list" && x[1].id === "admin-c1" && x[1].path === "/etc/privado"));
    assert.equal(await p.evaluate(() => window.__sudo), "s3");
    assert.equal(await p.locator(".conn-tree .conn-row").count(), n, "la de administrador no sale en el árbol");
    await p.shot("dentro");
    await p.context().close();
  },

  async disco() {
    const p = await open("disco", `
      if (c === "disk_volumes") return [{ mount: "/", total: 1e11, used: 9.3e10, free: 7e9 }, { mount: "/var", total: 5e10, used: 1e10, free: 4e10 }];
      if (c === "disk_usage") return { total: 9e10, partial: true, items: a.path === "/" ? [{ path: "/var", dir: true, size: 6e10 }, { path: "/usr", dir: true, size: 2e10 }] : [{ path: "/var/log", dir: true, size: 5e10 }] };
      if (c === "disk_biggest") return [{ path: "/var/log/viejo.log", dir: false, size: 3e10 }];`);
    await p.conn("10.129.10.10").click({ button: "right" });
    await p.locator(".menu button", { hasText: /^Abrir$|Abrir…/ }).first().hover().catch(() => {});
    await p.locator(".menu button", { hasText: "Qué llena el disco" }).click();
    await has(p, ".dk-vol.bad", "93 %");
    await p.locator(".dk-row", { hasText: "var" }).first().click();
    await has(p, ".dk-row", "log");
    await p.shot("carpetas");
    await p.getByRole("button", { name: "Archivos más grandes de aquí" }).click();
    await has(p, ".dk-row", "log/viejo.log");
    assert.equal((await p.calls("disk_biggest"))[0].path, "/var");
    await p.context().close();
  },

  // Avisa al terminar (y no antes) y cuando sale un texto, aunque venga partido.
  async avisame() {
    const p = await open("avisame", `if (c === "term_write") { window.__DRAKODE_MOCK__.emit("term", { id: 1, kind: "data", data: btoa(a.data === "\\r" ? "\\r\\n" : a.data) }); return null; }`);
    await ssh(p);
    await menu(p, "Avísame cuando termine");
    await p.toast("próximo comando").waitFor();
    await has(p, ".tab", "AVISO");
    await p.keyboard.type("sleep 9");
    await p.keyboard.press("Enter");
    await say(p, "trabajando\r\n");
    await p.waitForTimeout(1000);
    assert.equal(await p.locator(".toast", { hasText: "Ha terminado" }).count(), 0);
    await say(p, "admin@eq:~$ ");
    await p.toast("Ha terminado en").waitFor();
    await menu(p, "Avísame cuando salga");
    await p.locator(".dialog input").fill("SINCRONIZACIÓN lista");
    await p.keyboard.press("Enter");
    // Sin tener la ventana delante: aviso de Windows.
    await p.evaluate(() => { document.hasFocus = () => false; });
    await say(p, "10:01 \x1b[32msincroniza");
    await say(p, "cion\x1b[0m lista\r\n");
    await p.waitForFunction(() => window.__calls.some((x) => x[0] === "notify"));
    assert.match((await p.calls("notify"))[0].body, /10:01 sincronizacion lista/);
    await p.context().close();
  },

  async dentro() {
    const p = await open("dentro", `if (c === "ssh_who") return [{ user: "ana", from: "10.0.0.5", idle: "5m", tty: "pts/1" }]`);
    await ssh(p);
    await has(p, ".term-banner", "También está dentro ana desde 10.0.0.5");
    await p.shot("aviso");
    await p.context().close();
    const q = await open("dentro-no", `if (c === "ssh_who") throw new Error("no")`, { settings: { whoInside: false } });
    await ssh(q);
    assert.equal((await q.calls("ssh_who")).length, 0);
    await q.context().close();
  },

  // Caducada: se detecta al entrar, se contesta a passwd y se guarda en Bitwarden.
  async caducada() {
    const p = await open("caducada", `
      if (c === "term_type_secret") { window.__step = "old"; setTimeout(() => window.__say("\\r\\nNew password: "), 50); return null; }
      if (c === "term_write") {
        const n = (window.__news ||= []); n.push(a.data);
        setTimeout(() => window.__say(n.length === 1 ? "\\r\\nRetype new password: " : "\\r\\npasswd: password updated successfully\\r\\n"), 50);
        return null;
      }`, { before: `window.__DRAKODE_UNLOCKED__ = true; window.__say = (t) => window.__DRAKODE_MOCK__.emit("term", { id: 1, kind: "data", data: btoa(t) })` });
    await p.conn("10.129.10.10").dblclick();
    await p.waitForFunction(() => window.__calls.some((x) => x[0] === "term_open"));
    await p.waitForSelector(".term-host .xterm-rows");
    await say(p, "WARNING: Your password has expired.\r\nYou must change your password now and login again!\r\nChanging password for admin.\r\nCurrent password: ");
    await p.locator(".term-banner button", { hasText: "Cambiarla y guardarla" }).click();
    const v = await p.getByLabel("Contraseña nueva").inputValue();
    assert.ok(v.length === 18 && /[a-z]/.test(v) && /[A-Z]/.test(v) && /\d/.test(v) && /[-_.+=]/.test(v));
    await p.shot("dialogo");
    await p.locator(".dialog").getByRole("button", { name: "Cambiarla" }).click();
    await has(p, ".dialog", "Guardada en tu Bitwarden personal");
    assert.deepEqual(await p.evaluate(() => window.__news), [v + "\r", v + "\r"]);
    const [b] = await p.calls("bw_save");
    assert.equal(b.password, v);
    await p.context().close();
  },

  // El servidor la rechaza: se dice por qué y no se guarda nada.
  async rechazada() {
    const p = await open("rechazada", `
      if (c === "term_type_secret") { setTimeout(() => window.__say("\\r\\nNew password: "), 50); return null; }
      if (c === "term_write") {
        if (a.data === "passwd\\r") setTimeout(() => window.__say("passwd\\r\\nCurrent password: "), 50);
        else if (a.data !== "\\x03") setTimeout(() => window.__say("\\r\\nBAD PASSWORD: it is based on a dictionary word\\r\\nNew password: "), 50);
        return null;
      }`, { before: `window.__DRAKODE_UNLOCKED__ = true; window.__say = (t) => window.__DRAKODE_MOCK__.emit("term", { id: 1, kind: "data", data: btoa(t) })` });
    await ssh(p);
    await menu(p, "Cambiar la contraseña…");
    await p.locator(".dialog").getByRole("button", { name: "Cambiarla" }).click();
    await has(p, ".dialog", "BAD PASSWORD: it is based on a dictionary word");
    assert.equal((await p.calls("bw_save")).length, 0);
    await p.context().close();
  },

  // Reinicia, espera a que se apague y vuelve a entrar en la misma pestaña.
  async reiniciar() {
    const p = await open("reiniciar", `
      if (c === "ssh_reboot") { window.__off = Date.now(); setTimeout(() => window.__DRAKODE_MOCK__.emit("term", { id: 1, kind: "closed", dropped: true }), 300); return null; }
      const off = window.__off && Date.now() - window.__off < 9000;
      if (c === "test_probe" && a.host === "10.129.10.10") return { ok: !off, ms: 5, error: "" };
      if (c === "sftp_connect" && off) throw { code: "connect", message: "Sin respuesta" };`, { settings: { autoReconnect: false } });
    await ssh(p);
    await menu(p, "Reiniciar y volver a entrar…");
    await p.locator(".dialog").getByRole("button", { name: "Reiniciar" }).click();
    await p.locator(".toast", { hasText: "ha vuelto" }).waitFor({ timeout: 40000 });
    await p.waitForFunction(() => window.__calls.filter((x) => x[0] === "term_open").length === 2);
    assert.equal(await p.locator(".titlebar .tab").count(), 1);
    await p.context().close();
  },

  async version() {
    const p = await open("version", `if (c === "previous_version") return { version: "2.4.0", copy: "C:\\\\copia" }; if (c === "app_version") return "2.5.0"`);
    await p.waitForFunction(() => window.__calls.some((x) => x[0] === "global_key_set" && x[1].key === "Ctrl+Alt+K"));
    await p.getByRole("button", { name: "Entendido" }).click();
    await p.keyboard.press("Control+Comma");
    await p.locator(".s-nav", { hasText: "Aspecto" }).or(p.locator(".s-nav", { hasText: "General" })).first().click();
    const k = p.getByLabel("Atajo para traer Drakode");
    await k.click();
    await p.keyboard.press("Control+Shift+KeyD");
    await p.waitForFunction(() => window.__calls.some((x) => x[0] === "global_key_set" && x[1].key === "Ctrl+Shift+D"));
    await p.locator(".s-nav", { hasText: "Acerca" }).click();
    await p.getByRole("button", { name: "Volver a la versión anterior…" }).click();
    await p.locator(".dialog").getByRole("button", { name: "Volver a la 2.4.0" }).click();
    await p.waitForFunction(() => window.__calls.some((x) => x[0] === "install_previous"));
    await p.context().close();
  },

  // PC-Regen: sin scripts los pide, los recuerda, sigue tras un corte y baja el zip.
  async pcregen() {
    const p = await open("pcregen", `
      const w = window, k = (state, o = {}) => ({ state, secs: 42, files: 118, empty: 0, zip: 0, errors: 0, tail: "", version: "MX-ONE 7.2 SP1", ...o });
      w.__sets ||= [];
      if (c === "plugin:dialog|open") return "C:\\\\regen\\\\source";
      if (c === "pcregen_sets") return w.__sets;
      if (c === "pcregen_add") { const s = { name: a.name, files: ["data_gen.batch"] }; w.__sets.push(s); return s; }
      if (c === "pcregen_start") { w.__run = 1; return null; }
      if (c === "pcregen_stop") { w.__run = 0; return null; }
      if (c === "pcregen_look") { if (w.__down) { w.__down = false; throw { code: "not_connected", message: "La conexión no está abierta" }; } return k(["none", "running", "done"][w.__run || 0], w.__run === 2 ? { zip: 240000 } : {}); }
      if (c === "pcregen_fetch") { w.__run = 0; return { dir: "C:\\\\copias\\\\PC-Regen", path: "C:\\\\copias\\\\PC-Regen\\\\pcregenSource.zip", bytes: 240000, cleaned: true }; }`);
    await ssh(p);
    const go = async () => { await p.locator(".term-host").first().hover(); await p.getByRole("button", { name: /^PC-Regen/ }).first().click(); };
    // Recogida, la isla no enseña el detalle: se abre.
    const panel = async () => {
      await p.waitForTimeout(3500);
      await p.locator(".isl .isl-r").first().click();
      await p.locator(".isl-pan").waitFor();
    };
    await go();
    await has(p, ".dialog", "Faltan los scripts");
    await p.getByRole("button", { name: "Elegir carpeta…" }).click();
    const name = p.locator(".dialog input");
    await name.waitFor();
    assert.equal(await name.inputValue(), "7.2");
    await p.getByRole("button", { name: "Guardar", exact: true }).click();
    await has(p, ".dialog.pcregen", "MX-ONE 7.2 SP1");
    await p.waitForTimeout(500);
    await p.shot("elegir");
    await p.getByRole("button", { name: "Recoger", exact: true }).click();
    await p.waitForFunction(() => window.__calls.filter((x) => x[0] === "pcregen_look").length > 1);
    await has(p, "body", "118 archivos de datos");
    await p.waitForTimeout(400);
    await p.shot("en-marcha");
    await panel();
    await p.evaluate(() => { window.__down = true; });
    await has(p, ".isl-pan", "Sigue en la centralita");
    await p.keyboard.press("Escape");
    await p.evaluate(() => { window.__run = 2; });
    await p.toast("PC-Regen de").filter({ hasText: "listo" }).waitFor();
    await p.shot("listo");
    assert.deepEqual((await p.calls("pcregen_start")).map((x) => x.set), ["7.2"]);
    const f = (await p.calls("pcregen_fetch"))[0];
    assert.equal(f.client, "Cliente Ejemplo");
    // La segunda vez no pregunta nada, y se puede parar.
    await go();
    await p.waitForFunction(() => window.__calls.filter((x) => x[0] === "pcregen_start").length === 2);
    await has(p, "body", "118 archivos de datos");
    assert.equal(await p.locator(".dialog").count(), 0);
    await panel();
    await p.locator(".isl-pan button", { hasText: "Cancelar" }).click();
    await p.locator(".dialog").getByRole("button", { name: "Parar" }).click();
    await p.waitForFunction(() => window.__calls.some((x) => x[0] === "pcregen_stop"));
    await p.context().close();
  },

  // Un fallo de PC-Regen dice en qué paso, se copia sin IP y se repite como administrador.
  async pcregenfallo() {
    const p = await open("pcregenfallo", `
      if (c === "app_version") return "9.9.9";
      if (c === "clip_write") { window.__clip = a.text; return null; }
      if (c === "pcregen_sets") return [{ name: "7.2", files: ["data_gen.batch"] }];
      if (c === "pcregen_look") { if (window.__raro) throw { code: "error", message: "10.129.10.10 no contesta como una MX-ONE" }; return { state: window.__run ? "done" : "none", secs: 5, files: 0, empty: 0, zip: window.__run ? 900 : 0, errors: 1, tail: window.__run ? "mdsh: Permission denied" : "", version: "" }; }
      if (c === "pcregen_start") { window.__run = true; return null; }
      if (c === "pcregen_fetch") { window.__run = false; return { dir: "C:/copias", path: "C:/copias/pcregenSource.zip", bytes: 900, cleaned: true }; }${files}`, { before: "window.__sudo = 1" });
    await ssh(p);
    const go = async () => { await p.locator(".term-host").first().hover(); await p.getByRole("button", { name: /^PC-Regen/ }).first().click(); };
    await p.evaluate(() => { window.__raro = true; });
    await go();
    await has(p, ".dialog", "no se ha podido mirar cómo está la centralita");
    await p.getByRole("button", { name: "Copiar detalles" }).click();
    await p.waitForFunction(() => window.__clip);
    const clip = await p.evaluate(() => window.__clip);
    assert.match(clip, /Drakode 9\.9\.9\nPaso: mirar cómo está la centralita\nMotivo: <equipo> no contesta/);
    assert.ok(!clip.includes("10.129.10.10"));
    await p.evaluate(() => { window.__raro = false; });
    await go();
    await p.getByRole("button", { name: "Recoger", exact: true }).click();
    await has(p, ".dialog", "no han dejado ningún dato");
    await has(p, ".dialog", "Permission denied");
    await p.waitForTimeout(400);
    await p.shot("permisos");
    await p.evaluate(() => { window.__clip = ""; });
    await p.getByRole("button", { name: "Copiar detalles" }).click();
    await p.waitForFunction(() => window.__clip);
    assert.ok(!/admin|ejemplo|copias/i.test((await p.evaluate(() => window.__clip)).replace("Como administrador", "")));
    await go();
    await p.getByRole("button", { name: "Repetir como administrador" }).click();
    await p.waitForFunction(() => window.__calls.some((x) => x[0] === "pcregen_look" && x[1].id === "admin-c1"));
    await p.context().close();
  },

  async sql() {
    const p = await open("sql", `
      if (c === "sql_open") return { id: 3, server: "MICC", database: "CCMData", version: "SQL Server 2019", user: "sa", databases: ["CCMData", "master"] };
      if (c === "sql_tables") return [{ schema: "dbo", name: "Llamadas", view: false, rows: 2 }];
      if (c === "sql_query") { if (/delete/i.test(a.sql)) throw { code: "sql_write", message: "Solo lectura: DELETE no se puede" }; return { columns: [{ name: "id", num: true }, { name: "agente", num: false }], rows: [["1", "ana"], ["2", null]], more: false, ms: 12 }; }`, unlocked);
    await p.conn("10.129.10.20").click({ button: "right" });
    await p.locator(".menu button", { hasText: /^Abrir$|Abrir…/ }).first().hover().catch(() => {});
    await p.locator(".menu button", { hasText: "Consultas SQL" }).click();
    await p.waitForFunction(() => window.__calls.some((x) => x[0] === "sql_open"));
    await has(p, ".sql-tab, [class^=sql]", "Llamadas");
    await p.locator(".sql-table").first().click();
    await has(p, ".sql-tab td", "ana");
    await p.shot("tablas");
    await p.locator(".sql-tab textarea").fill("DELETE FROM Llamadas");
    await p.keyboard.press("F5");
    await has(p, ".sql-tab", "Solo lectura: DELETE no se puede");
    await p.context().close();
  },
};
const only = process.env.ONLY?.split(",");
const bad = [];
await Promise.all(Object.entries(tests).filter(([k]) => !only || only.includes(k)).map(async ([k, f]) => {
  try { await f(); } catch (e) { if (out) await pages[k]?.screenshot({ path: join(out, `fallo-${k}.png`) }).catch(() => {}); bad.push(`${k}: ${e.message}\n${(e.stack || "").split("\n").filter((l) => l.includes("funciones.mjs")).slice(0, 2).join("\n")}`); }
}));
await browser.close();
server.close();
if (bad.length || errors.length) {
  console.error([...bad, ...errors].join("\n\n"));
  process.exit(1);
}
console.log("Funciones: OK");
