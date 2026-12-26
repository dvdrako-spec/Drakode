// Pestaña «Trazas»: abrir, lista, flujo, mensaje, diagnóstico, cancelar y
// fallos. Los datos salen del motor (ver datos_de_la_interfaz en pruebas.rs).
// Uso: npm run build && node tests/ui/trazas.mjs [carpeta-capturas]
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
const trace = await readFile(resolve("tests/ui/trazas.json"), "utf8");
const browser = await chromium.launch();
const errors = [];

/** Abre Drakode y elige la captura con Ctrl+K. `hook` ve cada orden antes que mock.js. */
async function open(name, { theme = "dark", width = 1440, hook = "", data = trace } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height: 860 }, deviceScaleFactor: out ? 2 : 1 });
  await ctx.addInitScript(`window.__DRAKODE_TRACE__ = ${data};window.__DRAKODE_SETTINGS__ = ${JSON.stringify({ theme, termGpu: "off" })};\n${mock}
(() => {
  const old = window.__TAURI_INTERNALS__.invoke;
  window.__calls = [];
  window.__TAURI_INTERNALS__.invoke = async (c, a = {}) => { window.__calls.push([c, a]); if (c === "plugin:dialog|open") return "C:\\\\trazas\\\\ejemplo.pcapng"; ${hook}; return old(c, a); };
})();`);
  const p = await ctx.newPage();
  p.setDefaultTimeout(12000);
  p.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
  await p.goto(`http://127.0.0.1:${server.address().port}/`);
  await p.waitForSelector(".conn-tree .conn-row");
  await p.keyboard.press("Control+k");
  await p.waitForSelector(".qi input");
  await p.keyboard.type("traza");
  await p.locator(".qrow", { hasText: "Analizar una traza SIP" }).click();
  p.shot = (n) => out && p.screenshot({ path: join(out, `trazas-${name}-${n}.png`) });
  p.count = (cmd) => p.evaluate((c) => window.__calls.filter((x) => x[0] === c).length, cmd);
  p.call = (text) => p.locator(".tz-call", { hasText: text }).first();
  return p;
}
const has = (p, sel, text) => p.locator(sel, { hasText: text }).first().waitFor();

for (const theme of ["dark", "light"]) {
  const p = await open(theme === "dark" ? "oscuro" : "claro", { theme });
  // Se abre sola la primera llamada con problemas.
  await has(p, ".tz-call[aria-current]", "Audio en un solo sentido");
  await has(p, ".tz-pick", "Audio en un solo sentido");
  assert.equal(await p.count("trace_call"), 1, "el detalle solo se pide al abrir una llamada");
  await p.call("El 200 OK no recibe su ACK").click();
  await has(p, ".tz-find", "El 200 OK no recibe su ACK");
  await p.shot("1-lista");
  // Las consecuencias van debajo de la causa.
  await p.locator(".tz-left input").fill("ack-perdido");
  assert.equal(await p.locator(".tz-call").count(), 1);
  await p.locator(".tz-call").click();
  await has(p, ".tz-kids", "Cuelga el llamado");
  assert.equal(await p.locator(".tz-side > .tz-find").count(), 1);
  // Al pulsar un hallazgo se resaltan sus mensajes; otra vez, se sueltan.
  const pick = p.locator(".tz-side > .tz-find > .tz-pick");
  await pick.click();
  assert.equal(await p.locator(".tz-m.hl").count(), 7);
  // Al pulsar un mensaje se ve entero.
  await p.locator(".tz-m", { hasText: "INVITE" }).first().click();
  await has(p, ".tz-msg pre", "Call-ID: ack-perdido@ejemplo");
  await p.shot("2-mensaje");
  await pick.click();
  assert.equal(await p.locator(".tz-m.hl").count(), 0);
  // Otra llamada cierra el mensaje de la anterior.
  await p.locator(".tz-left input").fill("");
  await p.call("Servicio no disponible").click();
  await has(p, ".tz-pick", "Servicio no disponible (503)");
  assert.equal(await p.locator(".tz-msg").isVisible(), false);
  // Del tramo que entra se salta al que sale, y se puede volver.
  await p.call("El siguiente equipo no contesta (502)").click();
  await p.locator(".tz-leg", { hasText: "Sigue en 10.20.0.2 → 10.20.9.9" }).click();
  await has(p, ".tz-pick", "10.20.9.9 no contesta al INVITE");
  await p.shot("3-tramo");
  await p.locator(".tz-leg", { hasText: "Viene de" }).click();
  await has(p, ".tz-pick", "El siguiente equipo no contesta (502)");
  await p.getByRole("button", { name: "Con fallos" }).click();
  assert.equal(await p.locator(".tz-call", { hasText: "Sin fallos" }).count(), 0);
  await p.locator(".tz-left input").fill("nada de esto");
  await has(p, ".tz-none", "Nada coincide");
  // Al cerrar la pestaña se suelta la memoria.
  await p.keyboard.press("Control+w");
  await p.waitForFunction(() => window.__calls.some((x) => x[0] === "trace_close"));
  await p.context().close();
}

// Escuchar: onda de cada lado, pausa, salto, callar un lado, guardar y cerrar.
{
  const p = await open("audio", { hook: `if (c === "plugin:dialog|save") return "C:\\\\trazas\\\\llamada.wav";` });
  await p.getByRole("button", { name: "Escuchar la llamada" }).click();
  await has(p, ".tz-mute", "Faltan 50 paquetes");
  const box = p.locator(".tz-sound");
  const now = async () => Number(await box.locator(".tz-track").getAttribute("aria-valuenow"));
  const b = await box.locator(".tz-track").boundingBox();
  await p.mouse.click(b.x + b.width / 2, b.y + 20);
  assert.equal(await now(), 4);
  await box.getByRole("button", { name: "Escuchar" }).click();
  await p.waitForFunction(() => Number(document.querySelector(".tz-track").getAttribute("aria-valuenow")) >= 5);
  await box.getByRole("button", { name: "Pausa" }).click();
  await box.locator(".tz-mute", { hasText: "Llamado" }).click();
  assert.equal(await box.locator(".tz-mute[aria-pressed=false]").count(), 1);
  // Las dos ondas están pintadas.
  assert.deepEqual(await box.locator("canvas").evaluateAll((all) => all.map((c) => c.getContext("2d").getImageData(0, 0, c.width, c.height).data.some((v) => v))), [true, true]);
  await p.shot("1-onda");
  await box.getByRole("button", { name: "Guardar WAV" }).click();
  await p.waitForFunction(() => window.__calls.some((x) => x[0] === "trace_sound_save" && x[1].path.endsWith("llamada.wav")));
  // Otra llamada lo cierra; una sin audio dice por qué.
  await p.call("Servicio no disponible").click();
  await has(p, ".tz-pick", "Servicio no disponible (503)");
  assert.equal(await box.count(), 0);
  await p.context().close();
}

// Comprobar por SSH: pregunta antes, no hace nada si se cancela y enseña el resultado.
{
  const d = JSON.parse(trace);
  const f = d.calls.flatMap((c) => c.detail.findings).filter((x) => x.probe);
  assert.ok(f.length);
  f.forEach((x) => Object.assign(x.probe, { from: "10.40.0.10", bytes: 1461 }));
  const p = await open("comprobar", { data: JSON.stringify(d) });
  await p.call("10.20.9.9 no contesta").click();
  const go = p.getByRole("button", { name: "Comprobar por SSH" });
  await go.click();
  const box = p.locator(".tz-probe");
  await has(p, ".tz-probe", "la mejor prueba");
  await box.locator("summary").click();
  await has(p, ".tz-probe pre", "ping -c 3");
  await p.shot("1-pregunta");
  await box.getByRole("button", { name: "Cancelar" }).click();
  assert.equal(await p.count("trace_probe"), 0);
  await go.click();
  await box.locator("select").selectOption({ label: "MX-ONE - Cliente Ejemplo · 10.129.10.10" });
  await has(p, ".tz-probe", "puede ser distinto");
  await box.getByRole("button", { name: "Comprobar" }).click();
  await has(p, ".tz-result", "Confirmado: los mensajes grandes no llegan");
  await has(p, ".tz-result", "el camino puede ser otro");
  await p.locator(".tz-result").scrollIntoViewIfNeeded();
  await p.shot("2-resultado");
  // El resultado sigue ahí al volver a la llamada.
  await p.call("Servicio no disponible").click();
  await has(p, ".tz-pick", "Servicio no disponible (503)");
  await p.call("10.20.9.9 no contesta").click();
  await has(p, ".tz-result", "Confirmado");
  assert.equal(await p.count("trace_probe"), 1);
  await p.context().close();
}

// Ventana pequeña: las tres zonas siguen a la vista.
{
  const p = await open("pequena", { width: 1000 });
  await has(p, ".tz-pick", "Audio en un solo sentido");
  for (const s of [".tz-left", ".tz-flow", ".tz-side"]) {
    const b = await p.locator(s).boundingBox();
    assert.ok(b.width > 180 && b.height > 180 && b.x + b.width <= 1001, `${s} no cabe: ${JSON.stringify(b)}`);
  }
  await p.shot("1");
  await p.context().close();
}

// Lo que trae la captura se pinta como texto, venga donde venga.
{
  const evil = "<img src=x onerror=window.__pwned=1>";
  const d = JSON.parse(trace);
  const [c, r] = [d.calls[1], d.summary.calls[1]];
  Object.assign(r, { from: evil, to: evil, headline: evil });
  Object.assign(c.detail.messages[0], { label: evil, sdp: evil });
  Object.assign(c.detail.parties[0], { role: evil, agent: evil });
  Object.assign(c.detail.findings[0], { title: evil, explanation: evil, check: [evil] });
  Object.assign(c.detail.checks[0], { label: evil, detail: evil });
  if (c.detail.streams[0]) c.detail.streams[0].codec = evil;
  Object.assign(d.summary.warnings[0], { title: evil, explanation: evil });
  c.texts[0] = evil;
  const p = await open("html", { data: JSON.stringify(d) });
  await p.locator(".tz-m").first().click();
  await has(p, ".tz-msg pre", evil);
  await p.waitForTimeout(200);
  assert.equal(await p.locator(".tz-tab img").count(), 0);
  assert.equal(await p.evaluate(() => window.__pwned), undefined);
  await p.context().close();
}

// Progreso y cancelar; después se puede volver a analizar.
{
  const p = await open("cancelar", { hook: `
    if (c === "trace_open" && !window.__again) { window.__job = a.job; setTimeout(() => window.__DRAKODE_MOCK__.emit("trace", { job: a.job, done: 0.4 }), 50); return new Promise((_, no) => { window.__stop = no; }); }
    if (c === "trace_cancel") { window.__again = true; window.__stop({ code: "cancelled", message: "Análisis cancelado" }); }` });
  await p.waitForFunction(() => document.querySelector(".tz-say progress")?.value === 0.4);
  await p.shot("1-progreso");
  await p.getByRole("button", { name: "Cancelar" }).click();
  await has(p, ".tz-say", "Análisis cancelado");
  await p.locator(".tz-say").getByRole("button", { name: "Analizar" }).click();
  await has(p, ".tz-pick", "Audio en un solo sentido");
  await p.context().close();
}

// Un archivo que no es una captura lo dice y deja abrirlo con su programa.
{
  const p = await open("fallo", { hook: `if (c === "trace_open") throw { code: "trace_format", message: "El archivo no es una captura pcap ni pcapng" };` });
  await has(p, ".tz-say", "no es una captura");
  assert.ok(await p.locator(".tz-say").getByRole("button", { name: "Abrir con su programa" }).isVisible());
  await p.context().close();
}

// Una captura sin SIP explica qué ha visto.
{
  const d = JSON.parse(trace);
  Object.assign(d.summary, { calls: [], warnings: [{ ...d.summary.warnings[0], title: "No hay SIP", explanation: "La captura solo lleva otro tráfico." }] });
  const p = await open("vacia", { data: JSON.stringify(d) });
  await has(p, ".tz-say", "La captura solo lleva otro tráfico.");
  await p.context().close();
}

await browser.close();
server.close();
assert.deepEqual(errors, []);
console.log("Trazas: correcto");
