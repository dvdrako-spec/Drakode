// 2.3.1: guardar y sincronizar cuando algo falla, con el backend simulado
// (mock.js). Comprueba que la interfaz no da por guardado lo que no lo está,
// que el texto sigue en la pestaña y que se cuenta bien cómo acaba.
// Uso: node tests/ui/guardar.mjs [carpeta-capturas]
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createServer } from "vite";

const { chromium } = await import("playwright").catch(() => createRequire(import.meta.url)("playwright"));
const out = process.argv[2] && resolve(process.argv[2]);
if (out) await mkdir(out, { recursive: true });
const vite = await createServer({ server: { port: 5199, host: "127.0.0.1" }, logLevel: "error" });
await vite.listen();
const base = `http://127.0.0.1:${vite.httpServer.address().port}/`;
const browser = await chromium.launch();
const p = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
await p.addInitScript(await readFile(resolve("tests/ui/mock.js"), "utf8"));
await p.goto(base);
await p.waitForSelector(".titlebar");
await p.waitForTimeout(1500);
const shot = (n) => (out ? p.screenshot({ path: join(out, `${n}.png`) }) : null);
const button = (t) => p.locator(".dialog .btn", { hasText: t }).click();

await p.evaluate(async () => {
  const { app } = await import("/src/app.ts");
  const h = window.__DRAKODE_MOCK__.handlers;
  const calls = (window.calls = []);
  const mode = (window.mode = { write: "ok", check: null, local: "ok" });
  const fail = (code, message) => { throw { code, message }; };
  const doc = (path, text) => ({ path, text, encoding: "utf-8", eol: "LF", binary: false, size: text.length, modified: 5, readonly: false });
  h.sftp_read_text = ({ path }) => doc(path, "original\n");
  h.read_text_file = ({ path }) => doc(path, "original\n");
  h.sftp_stat = () => ({ exists: true, dir: false, size: 9, modified: 5 });
  h.stat_path = () => ({ exists: true, dir: false, size: 9, modified: 5 });
  h.history_add = () => null;
  h.sftp_write_text = () => {
    calls.push("write");
    if (mode.write === "unsafe") fail("unsafe_replace", "«/etc/hosts» no se puede cambiar de forma segura: es de otro usuario o grupo y cambiaría de dueño. El archivo del servidor sigue como estaba.");
    if (mode.write === "lost") fail("unconfirmed", "Resultado sin confirmar");
    return 5;
  };
  h.sftp_overwrite_text = () => { calls.push("over"); return { modified: 5, backup: "C:\\copia\\hosts" }; };
  h.sftp_check_saved = () => { calls.push("check"); return mode.check; };
  h.write_text_file = () => (mode.local === "ok" ? 5 : fail("io", "«C:\\a.txt»: no se ha guardado: el archivo es de solo lectura. El archivo original sigue como estaba"));
  app.remote.ensureConnected = async () => true;
  window.app = app;
  window.edit = (t) => { const v = app.ws.view; v.dispatch({ changes: { from: 0, insert: t } }); };
  window.dirty = () => app.ws.active.isDirty();
  window.save = () => { window.saved = undefined; app.ws.save(app.ws.active).then((r) => (window.saved = r)); };
});
const result = async () => { await p.waitForFunction(() => window.saved !== undefined); return p.evaluate(() => ({ saved: window.saved, dirty: window.dirty(), calls: window.calls.splice(0) })); };
const set = (m) => p.evaluate((m) => Object.assign(window.mode, m), m);

await p.evaluate(() => app.ws.openRemote("c1", "MX-ONE", "/etc/hosts"));
await p.waitForFunction(() => !!window.app.ws.view);
await p.evaluate(() => { edit("x"); });

// No hay reemplazo seguro y se cancela: ni se escribe ni se da por guardado.
await set({ write: "unsafe" });
await p.evaluate(() => save());
await p.waitForSelector(".dialog");
await shot("guardar-no-seguro");
await button("Cancelar");
assert.deepEqual(await result(), { saved: false, dirty: true, calls: ["write"] });
// Se elige escribir encima; la segunda vez ya no pregunta.
await p.evaluate(() => save());
await button("Escribir encima");
assert.deepEqual(await result(), { saved: true, dirty: false, calls: ["write", "over"] });
await p.evaluate(() => { edit("y"); save(); });
assert.deepEqual(await result(), { saved: true, dirty: false, calls: ["over"] });
// Sin confirmar: solo se da por guardado si al mirar está.
await set({ write: "lost", check: null });
await p.evaluate(() => { app.ws.active.overwriteOk = ""; edit("z"); save(); });
assert.deepEqual(await result(), { saved: false, dirty: true, calls: ["write", "check"] });
await set({ check: 5 });
await p.evaluate(() => save());
assert.deepEqual(await result(), { saved: true, dirty: false, calls: ["write", "check"] });

// En este equipo: falla, lo explica y el texto sigue en la pestaña.
await p.evaluate(() => app.ws.openLocal("C:\\a.txt"));
await p.waitForFunction(() => window.app.ws.active?.source?.kind === "local");
await set({ local: "no" });
await p.evaluate(() => { edit("w"); save(); });
await p.waitForSelector(".dialog");
await shot("guardar-local-falla");
await button("Cerrar");
assert.deepEqual(await result(), { saved: false, dirty: true, calls: [] });

// Sincronizar con borrado.
await p.evaluate(async () => {
  const h = window.__DRAKODE_MOCK__.handlers;
  const plan = (id) => ({ id, actions: [{ action: "upload", rel: "nuevo.cfg", size: 10, reason: "new" }, { action: "deleteRemote", rel: "viejo.log", size: 5, reason: "extra" }], localFiles: 3, remoteFiles: 3, same: 2, truncated: false, noDelete: "" });
  let n = 0;
  h.sync_plan = () => plan(`p${++n}`);
  h.sync_apply = ({ planId, chosen }) => {
    calls.push([planId, chosen]);
    if (planId === "p1") throw { code: "stale_plan", message: "«viejo.log» ha cambiado desde la comparación" };
    return prog("copying", { queued: 1, kept: 0 });
  };
  window.prog = (state, x) => ({ id: "p2", state, queued: 0, copied: 0, failed: 0, cancelled: 0, skipped: 0, deleted: 0, kept: 0, errors: [], ...x });
  const { syncDialog } = await import("/src/syncdialog.ts");
  syncDialog({ id: "c1", name: "MX-ONE", host: "10.129.10.10" }, "C:\\conf", "/etc/conf");
});
const go = async () => {
  await p.locator(".dialog .btn.primary", { hasText: "1 borrado" }).click();
  await button("Borrar y sincronizar");
};
await button("Comparar");
await go();
await p.waitForSelector(".dialog .err");
assert.match(await p.locator(".dialog .err").innerText(), /No se ha tocado nada.*comparación nueva/);
await go();
await p.waitForFunction(() => document.querySelector(".dialog")?.innerText.includes("en cola"));
await p.evaluate(() => window.__DRAKODE_MOCK__.emit("sync", prog("stopped", { failed: 1, kept: 1, errors: ["nuevo.cfg: Permission denied", "No se ha borrado nada: no todas las copias han llegado bien. Compara otra vez."] })));
await p.waitForFunction(() => document.querySelector(".dialog")?.innerText.includes("1 sin borrar"));
await shot("sincronizar-parada");
const text = await p.locator(".dialog").innerText();
assert.match(text, /1 fallido · 1 sin borrar/);
assert.deepEqual(await p.evaluate(() => window.calls), [["p1", [0, 1]], ["p2", [0, 1]]]);

await browser.close();
await vite.close();
console.log("Guardar y sincronizar con fallos: OK");
