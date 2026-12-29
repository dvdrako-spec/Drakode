// 2.3.1: ajustes y Bitwarden cuando algo falla, con el backend simulado
// (mock.js) y dos ventanas que comparten el mismo «disco».
// Uso: node tests/ui/ajustes.mjs [carpeta-capturas]
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createServer } from "vite";

const { chromium } = await import("playwright").catch(() => createRequire(import.meta.url)("playwright"));
const out = process.argv[2] && resolve(process.argv[2]);
if (out) await mkdir(out, { recursive: true });
const vite = await createServer({ server: { port: 5198, host: "127.0.0.1" }, logLevel: "error" });
await vite.listen();
const base = `http://127.0.0.1:${vite.httpServer.address().port}/`;
const mock = await readFile(resolve("tests/ui/mock.js"), "utf8");
const browser = await chromium.launch();
const errors = [];

// Lo que hace store.rs: un solo disco, mezcla con candado y aviso a las ventanas.
const FACTORY = { theme: "dark", welcomeDone: true, restoreTabs: "never", lastVersion: "9.9.9", autoUpdate: false, bigFont: true, fontSize: 18 };
const disk = { settings: { ...FACTORY }, fail: "", read: "", rev: 0, access: null };
const pages = [];
const wire = (v) => JSON.parse(JSON.stringify(v ?? null));
async function call(from, cmd, a) {
  if (cmd === "load") return disk.read ? { error: { code: disk.read, message: "Sin permiso para «settings.json»" } } : { ok: disk.settings };
  if (disk.fail) return { error: { code: "io", message: disk.fail } };
  if (cmd === "access") return (disk.access = a), { ok: null };
  disk.settings = { ...(disk.settings || a.base), ...a.patch };
  const payload = { from, rev: ++disk.rev, patch: a.patch };
  for (const p of pages) p.evaluate((x) => window.__DRAKODE_MOCK__.emit("settings-changed", x), payload).catch(() => {});
  return { ok: { rev: payload.rev, value: disk.settings } };
}
async function open(label, { unlocked = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  await ctx.exposeFunction("diskCall", (cmd, a) => call(label, cmd, a).then(wire));
  await ctx.addInitScript(`window.__DRAKODE_UNLOCKED__ = ${unlocked};\n${mock}\n(${(label) => {
    const h = window.__DRAKODE_MOCK__.handlers;
    window.__TAURI_INTERNALS__.metadata.currentWindow.label = label;
    const ask = async (cmd, a) => { const r = await window.diskCall(cmd, a); if (r.error) throw r.error; return r.ok; };
    const load = h.load_store;
    h.load_store = (a) => (a.name === "settings" ? ask("load") : load(a));
    h.save_settings = (a) => ask("save", a);
    const save = h.save_store;
    h.save_store = (a) => (a.name === "bw-access" ? ask("access", a.value) : save(a));
  }})(${JSON.stringify(label)});`);
  const p = await ctx.newPage();
  p.on("pageerror", (e) => errors.push(`${label}: ${e.message}`));
  await p.goto(base);
  await p.waitForSelector(".titlebar");
  await p.evaluate(async () => {
    window.S = await import("/src/settings.ts");
    window.app = (await import("/src/app.ts")).app;
  });
  pages.push(p);
  return p;
}
const shot = async (p, n) => out && (await p.waitForTimeout(350), p.screenshot({ path: join(out, `${n}.png`) }));
const get = (p, k) => p.evaluate((k) => window.S.settings[k], k);
const change = (p, patch) => p.evaluate((x) => { window.S.update(x); return window.S.flushSettings(); }, patch);
const toast = (p, t) => p.locator(".toast", { hasText: t }).first();
const seen = (p, k, v) => p.waitForFunction(([k, v]) => window.S.settings[k] === v, [k, v]);

const a = await open("main");
const b = await open("drakode-1");
await a.waitForTimeout(500);

// Dos ventanas a la vez, claves distintas: quedan las dos y cada una ve la otra.
await Promise.all([change(a, { keepAlive: 60 }), change(b, { termFontSize: 20 })]);
assert.equal(disk.settings.keepAlive, 60);
assert.equal(disk.settings.termFontSize, 20);
await seen(a, "termFontSize", 20);
await seen(b, "keepAlive", 60);
// La misma clave a la vez: las dos acaban con lo del disco.
await Promise.all([change(a, { tabSize: 2 }), change(b, { tabSize: 8 })]);
await seen(a, "tabSize", disk.settings.tabSize);
await seen(b, "tabSize", disk.settings.tabSize);
// Lo de cada ventana (barra lateral) no salta a la otra.
await change(b, { sidebar: false });
await a.waitForTimeout(100);
assert.equal(await get(a, "sidebar"), true);
await change(b, { sidebar: true });

// Falla el disco: se avisa, vuelve lo anterior (también el interruptor) y se puede reintentar.
await a.keyboard.press("Control+Comma");
// 2.9: el tema y la letra se eligen viéndolos, y se guardan.
await a.getByRole("radio", { name: "Claro" }).check();
await a.waitForFunction(() => !document.documentElement.classList.contains("dark"));
await a.getByRole("radio", { name: "Oscuro" }).check();
await a.waitForFunction(() => document.documentElement.classList.contains("dark"));
await a.getByRole("radio", { name: "20 px" }).check();
assert.equal(await get(a, "termFontSize"), 20);
await shot(a, "ajustes-elegir");
const mica = a.locator(".srow", { hasText: "Efecto Mica" }).locator("input");
await mica.waitFor();
disk.fail = "Sin permiso para «settings.json»";
assert.equal(await mica.isChecked(), true);
await mica.click();
await toast(a, "No se ha podido guardar").waitFor();
await shot(a, "ajustes-no-guarda");
assert.equal(await get(a, "mica"), true);
assert.equal(await mica.isChecked(), true);
assert.equal(disk.settings.mica, undefined);
disk.fail = "";
await a.locator(".toast .btn", { hasText: "Reintentar" }).first().click();
await a.waitForFunction(() => window.S.settings.mica === false);
await a.evaluate(() => window.S.flushSettings());
assert.equal(disk.settings.mica, false);
assert.equal(await mica.isChecked(), false);

// Lo que Drakode apunta solo no se deshace: queda pendiente y se guarda después.
disk.fail = "Disco lleno";
await change(a, { connLastUsed: { c1: 5 } });
assert.deepEqual(await get(a, "connLastUsed"), { c1: 5 });
disk.fail = "";
await change(a, { keepAlive: 30 });
assert.deepEqual(disk.settings.connLastUsed, { c1: 5 });

// Al cerrar con el disco fallando se pregunta, y no se cierra sin permiso.
disk.fail = "Disco lleno";
await a.evaluate(() => {
  window.destroyed = 0;
  const inner = window.__TAURI_INTERNALS__.invoke;
  window.__TAURI_INTERNALS__.invoke = (cmd, args) => (cmd === "plugin:window|destroy" ? (window.destroyed++, Promise.resolve(null)) : inner(cmd, args));
  window.S.update({ keepAlive: 120 });
  window.__DRAKODE_MOCK__.emit("tauri://close-requested", null);
});
const dialog = a.locator(".dialog", { hasText: "sin guardar" });
await dialog.waitFor();
await shot(a, "ajustes-al-cerrar");
await dialog.locator(".btn", { hasText: "No cerrar" }).click();
await a.waitForTimeout(150);
assert.equal(await a.evaluate(() => window.destroyed), 0);
await a.evaluate(() => { window.S.update({ keepAlive: 120 }); window.__DRAKODE_MOCK__.emit("tauri://close-requested", null); });
await dialog.waitFor();
disk.fail = "";
await dialog.locator(".btn", { hasText: "Reintentar" }).click();
await a.waitForFunction(() => window.destroyed === 1);
assert.equal(disk.settings.keepAlive, 120);

// Reinicio: está lo guardado.
const c = await open("drakode-2");
assert.deepEqual([await get(c, "keepAlive"), await get(c, "termFontSize"), await get(c, "mica")], [120, 20, false]);
// No se pueden leer al arrancar: se dice y no se pisan con los de fábrica.
disk.read = "io";
const d = await open("drakode-3");
await toast(d, "No se han podido leer tus ajustes").waitFor();
disk.read = "";
await d.evaluate(() => window.S.flushSettings());
assert.equal(disk.settings.fontSize, 18);
await change(d, { wrap: true });
assert.equal(disk.settings.fontSize, 18);
await seen(d, "fontSize", 18);
disk.read = "json";
const e = await open("drakode-4");
await toast(e, "estaba dañado").waitFor();
disk.read = "";

// ---------- Bitwarden ----------
const f = await open("drakode-5", { unlocked: true });
await f.evaluate(() => {
  const h = window.__DRAKODE_MOCK__.handlers;
  const m = (window.bw = { mode: "none", allowed: 0, reads: 0 });
  const entries = h.bw_entries();
  const gate = (v) => () => {
    if (m.mode === "error") throw { code: "bw_collections", message: "No se han podido ver las colecciones de Bitwarden (sin red). No se ha leído ninguna entrada." };
    if (m.mode === "none" && !m.allowed) throw { code: "bw_no_collection", message: "Tu cuenta de Bitwarden no tiene la colección CLIENTES." };
    m.reads++;
    return v;
  };
  h.bw_entries = gate(entries);
  h.bw_allow_whole_vault = () => { m.allowed++; return null; };
  h.bw_import_plan = gate({ conns: [{ itemId: "e1", itemName: entries[0].name, name: "MX-ONE", group: "Cliente Ejemplo", host: "10.129.10.10", port: 22, user: "admin", protocol: "ssh", kind: "mxone", url: "", notes: "" }], skipped: [], guides: [], access: [{ client: "Nuevo", text: "", entries: [] }], merged: [], collection: "", ignored: 2 });
  h.bw_import_apply = () => 1;
  import("/src/bwkey.ts").then((k) => k.refresh());
});
const bw = () => f.evaluate(() => ({ ...window.bw }));
await f.waitForTimeout(200);
// Elegir entrada: el permiso se pide ahí mismo; cerrar no lee nada.
const pick = () => f.evaluate(() => { import("/src/connedit.ts").then((m) => m.pickEntry("")).then((x) => (window.picked = x)); });
await pick();
await f.locator(".vault-ask", { hasText: "CLIENTES" }).waitFor();
await shot(f, "bitwarden-permiso-elegir");
await f.locator(".dialog input").fill("mx");
assert.equal(await f.locator(".vault-ask").count(), 1);
await f.locator(".dialog .btn", { hasText: "Cancelar" }).click();
assert.deepEqual(await bw(), { mode: "none", allowed: 0, reads: 0 });
// Si falla el listado no hay permiso que valga: solo reintentar.
await f.evaluate(() => (window.bw.mode = "error"));
await pick();
await f.locator(".vault-ask", { hasText: "sin red" }).waitFor();
assert.equal(await f.locator(".vault-ask .btn", { hasText: "entera" }).count(), 0);
await f.evaluate(() => (window.bw.mode = "none"));
await f.locator(".vault-ask .btn", { hasText: "Reintentar" }).click();
await f.locator(".vault-ask .btn", { hasText: "entera" }).click();
await f.locator(".pick-entry").first().waitFor();
assert.deepEqual(await bw(), { mode: "none", allowed: 1, reads: 1 });
await f.locator(".dialog .btn", { hasText: "Cancelar" }).click();

// Cargar conexiones: mismo permiso, y si los accesos no se guardan se dice.
await f.evaluate(async () => { window.bw.allowed = 0; });
await f.keyboard.press("Control+Comma");
await f.locator(".s-nav", { hasText: "Bitwarden" }).click();
await f.locator(".btn", { hasText: "Cargar conexiones" }).click();
await f.locator(".bw-tree .vault-ask").waitFor();
await f.locator(".bw-tree .vault-ask").scrollIntoViewIfNeeded();
await shot(f, "bitwarden-permiso-cargar");
await f.locator(".bw-tree .btn", { hasText: "entera" }).click();
await f.locator(".bw-tree", { hasText: "con tu permiso" }).waitFor();
disk.fail = "Disco lleno";
await f.locator(".bw-tree .btn", { hasText: "Añadir y actualizar" }).click();
await f.locator(".bw-tree .err", { hasText: "siguen los de antes" }).waitFor();
assert.equal(disk.access, null);
assert.deepEqual(await f.evaluate(async () => { const k = await import("/src/bwkey.ts"); return [k.accessCached("Nuevo"), !!k.accessCached("Cliente Ejemplo")]; }), [null, true]);
disk.fail = "";
await f.locator(".bw-tree .btn", { hasText: "Reintentar" }).click();
await f.locator(".bw-tree .ok", { hasText: "Accesos guardados" }).waitFor();
assert.equal(disk.access[0].client, "Nuevo");

await browser.close();
await vite.close();
assert.deepEqual(errors, []);
console.log("Ajustes y Bitwarden con fallos: OK");
