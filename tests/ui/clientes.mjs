// Dos clientes abiertos a la vez: qué se ve de cada uno, qué no se puede mezclar
// y adónde se vuelve. Uso: node tests/ui/clientes.mjs [carpeta para capturas]
import assert from "node:assert/strict";
import { open, run, wait } from "./comun.mjs";

const p = await open("clientes", {
  hook: `if (c === "conn_list" && !window.__more) { window.__more = 1; const l = window.__DRAKODE_MOCK__.conns; const b = l.find((x) => x.id === "c1"); l.push({ ...b, id: "w1", protocol: "web", url: "https://" + b.host + "/", user: "" }); }
  if (c === "stat_path") return { exists: true, dir: false, size: 1, modified: 1 };
  if (c === "plugin:dialog|open") return ["C:\\\\pruebas\\\\notas.txt"];
  if (c === "read_text_file") return { path: a.path, text: "hola", encoding: "utf-8", eol: "LF", binary: false, size: 4, modified: 1 };`,
});
await p.setViewportSize({ width: 1440, height: 860 });
const cli = (name) => p.locator(".cli", { hasText: name });
const activo = (name) => p.locator(".cli.activo", { hasText: name }).waitFor();
const tabs = () => p.locator(".tabbar .tab .tname").allInnerTexts();
const estado = () => p.locator("#app > div > .statusbar").innerText();
const abre = async (id) => {
  const n = await p.evaluate(() => window.__calls.filter((x) => x[0] === "term_open").length);
  await p.locator(`.conn-row[data-ids~=${id}] .acc-b[data-acceso=ssh]`).click();
  await p.waitForFunction((k) => window.__calls.filter((x) => x[0] === "term_open").length > k, n);
  await wait(300);
};
const cerradas = () => p.evaluate(() => window.__calls.filter((x) => x[0] === "term_close").length);

await run("Clientes", [
  ["cada cliente en su sitio, en el orden en que se abren", async () => {
    await abre("c1");
    await abre("c3");
    await abre("c5");
    assert.deepEqual(await p.locator(".cli-nombre").allInnerTexts(), ["Cliente Ejemplo", "Hospital Norte"]);
    assert.deepEqual(await p.locator(".cli-num").allInnerTexts(), ["2", "1"]);
    await activo("Hospital Norte");
    assert.deepEqual(await tabs(), ["MX-ONE"]);
    assert.equal(await p.locator(".conn-row.here").getAttribute("data-id"), "c5");
    assert.match(await estado(), /^Hospital Norte\s*›\s*Torre\s*›\s*MX-ONE/);
    await p.shot("dos");
  }],
  ["cambiar de cliente no corta nada y vuelve a la última que se vio", async () => {
    await cli("Cliente Ejemplo").click();
    await activo("Cliente Ejemplo");
    assert.match(await p.locator(".tab.active").innerText(), /OAS1/);
    assert.match(await estado(), /OAS1/);
    await p.locator(".tab", { hasText: "MX-ONE" }).click();
    await cli("Hospital Norte").click();
    await activo("Hospital Norte");
    await cli("Cliente Ejemplo").click();
    await p.locator(".tab.active", { hasText: "MX-ONE" }).waitFor();
    assert.equal(await cerradas(), 0);
    assert.match(await estado(), /10\.129\.10\.10/);
    assert.doesNotMatch(await estado(), /10\.40\.0\.10/);
  }],
  ["los otros accesos del mismo equipo están a un clic", async () => {
    assert.deepEqual(await p.locator(".salto").allInnerTexts(), ["SSH", "Web"]);
    assert.equal(await p.locator(".salto[data-acceso=ssh]").getAttribute("aria-pressed"), "true");
    await p.locator(".salto[data-acceso=web]").click();
    await p.locator(".salto[data-acceso=web][aria-pressed=true]").waitFor();
    assert.equal(await p.locator(".cli-num").first().innerText(), "3");
    await p.locator(".salto[data-acceso=ssh]").click();
    await p.locator(".salto[data-acceso=ssh][aria-pressed=true]").waitFor();
    assert.equal(await p.locator(".cli-num").first().innerText(), "3", "va a la que ya estaba");
  }],
  ["lo que pasa en un cliente que no se ve se nota en la cabecera", async () => {
    await p.evaluate(() => window.__DRAKODE_MOCK__.emit("term", { id: 3, kind: "data", data: btoa("linea nueva\r\n") }));
    await cli("Hospital Norte").locator(".punto").waitFor();
    await p.shot("novedad");
    await cli("Hospital Norte").click();
    await p.waitForFunction(() => !document.querySelector(".cli .punto"));
  }],
  ["lo de este PC tiene su sitio, y Ajustes no marca a nadie", async () => {
    // Derecha a la página: con el foco en la terminal, Ctrl+O es del equipo.
    await p.evaluate(() => { document.activeElement?.blur(); document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "o", code: "KeyO", ctrlKey: true, bubbles: true, cancelable: true })); });
    await activo("Este PC");
    assert.match(await estado(), /notas\.txt/);
    await p.locator('.act[aria-label="Ajustes"]').click();
    await p.waitForFunction(() => !document.querySelector(".cli.activo"));
    assert.equal((await estado()).trim(), "");
    assert.equal(await p.locator(".conn-row.here").count(), 0);
    await p.locator(".volver", { hasText: "Volver a notas.txt · Este PC" }).click();
    await activo("Este PC");
  }],
  ["la página de un cliente es suya, pero sin ningún equipo delante", async () => {
    await cli("Hospital Norte").click({ button: "right" });
    await p.locator(".menu button", { hasText: "Abrir la página del cliente" }).click();
    await activo("Hospital Norte");
    const s = await estado();
    assert.match(s, /Hospital Norte/);
    assert.doesNotMatch(s, /10\.40|Conectado/);
    assert.equal(await p.locator(".conn-row.here").count(), 0);
    assert.equal(await p.locator(".acciones .con-texto").count(), 0, "sin Archivos ni Contraseña de un equipo tapado");
  }],
  ["Inicio se abre sin cerrar nada y se vuelve al mismo sitio", async () => {
    await cli("Cliente Ejemplo").click();
    await p.locator(".tb-home").click();
    await p.locator(".welcome").waitFor();
    assert.equal(await p.locator(".cli.activo").count(), 0);
    assert.equal((await estado()).trim(), "");
    assert.equal(await cerradas(), 0);
    await cli("Cliente Ejemplo").click();
    await p.locator(".tab.active", { hasText: "MX-ONE" }).waitFor();
    assert.ok(await p.locator(".term-host").first().isVisible());
  }],
  ["solo la sesión: se sigue viendo de quién es", async () => {
    await p.keyboard.press("F11");
    await p.locator(".de-quien", { hasText: "Cliente Ejemplo" }).waitFor();
    assert.equal(await p.locator(".titlebar").isVisible(), false);
    await p.shot("solo");
    await p.keyboard.press("F11");
    await p.locator(".titlebar").waitFor();
  }],
  ["clic central en un cliente cierra lo suyo, preguntando", async () => {
    await cli("Hospital Norte").click({ button: "middle" });
    await p.locator(".scrim", { hasText: "¿Cerrar la terminal?" }).locator("button.primary").click();
    await p.waitForFunction(() => ![...document.querySelectorAll(".cli")].some((e) => e.textContent.includes("Hospital")));
    await activo("Cliente Ejemplo");
    assert.equal(await cerradas(), 1);
  }],
]);
