// Paneles de la izquierda con dos clientes abiertos: ninguno enseña ni usa nada
// del que no se ve. Uso: node tests/ui/paneles.mjs [carpeta para capturas]
import assert from "node:assert/strict";
import { open, run, wait } from "./comun.mjs";

const p = await open("paneles", {
  before: "window.__DRAKODE_UNLOCKED__ = true",
  after: `const l = window.__DRAKODE_MOCK__.conns; Object.assign(l.find((x) => x.id === "c5"), { secretSource: "bitwarden", secretRef: "e5" });
    Object.assign(l.find((x) => x.id === "c3"), { secretSource: "bitwarden", secretRef: "e3" })`,
  hook: String.raw`
    const f = (path, dir = false) => ({ name: path.split("/").pop(), path, dir, size: 1200, modified: 1765000000, hidden: false });
    if (c === "bw_state" && window.__locked) return { unlocked: false, minutesLeft: 0, lastOk: "", offline: false, error: "", pending: 0 };
    if (c === "bw_lock") { window.__locked = true; return null; }
    if (c === "bw_copy" && a.reveal) { if (window.__slow) await new Promise((r) => setTimeout(r, 500)); return "secreta-de-" + a.connId; }
    if (c === "sftp_list") return [f("/var/log/" + a.id + ".log")];
    if (c === "term_open") { const id = (window.__n = (window.__n || 0) + 1); setTimeout(() => window.__DRAKODE_MOCK__.emit("term", { id, kind: "data", data: btoa("admin@mx:/var/log$ ") }), 60); return { id, log: "" }; }`,
});
await p.setViewportSize({ width: 1440, height: 860 });
const act = (n) => p.locator(".act", { hasText: n }).click();
const cli = (n) => p.locator(".cli", { hasText: n }).click();
const abre = async (id) => {
  await p.locator(`.conn-row[data-ids~=${id}] .acc-b[data-acceso=ssh]`).click();
  await p.locator(".tab.active .tlive.on").waitFor();
  await wait(300);
};
const panel = () => p.locator(".side-pane:visible").innerText();
const html = () => p.evaluate(() => document.documentElement.outerHTML);
const ver = (id) => p.locator(`.tarjeta[data-id=${id}]`).getByRole("button", { name: "Ver", exact: true });

await abre("c1");
await p.locator(".act[aria-pressed=true]", { hasText: "Conexiones" }).waitFor();
await p.locator(`.conn-row[data-ids~=c5] .acc-b[data-acceso=ssh]`).click();
await p.locator(".cli.activo", { hasText: "Hospital Norte" }).waitFor();
await p.locator(".tab.active .tlive.on").waitFor();
await wait(300);

await run("Paneles", [
  ["el árbol se queda al conectar", async () => {
    assert.ok(await p.locator(".conn-tree").isVisible());
  }],
  ["Archivos: los del servidor que se ve, al cambiar de cliente", async () => {
    await p.locator(".acciones button", { hasText: "Archivos" }).click();
    await p.locator(".files-pane .node", { hasText: "c5.log" }).waitFor();
    await p.shot("archivos");
    await cli("Cliente Ejemplo");
    await p.locator(".files-pane .node", { hasText: "c1.log" }).waitFor();
    assert.doesNotMatch(await panel(), /c5\.log/);
  }],
  ["Archivos: sin ningún servidor delante no se ofrece subir a uno", async () => {
    await p.locator(".tb-home").click();
    await wait(300);
    assert.equal(await p.locator(".segmentos button").first().isDisabled(), true);
    assert.equal(await p.locator(".sec-pie button", { hasText: /Subir|Bajar/ }).count(), 0);
    await cli("Cliente Ejemplo");
  }],
  ["Claves: el equipo abierto, los demás de su cliente y nadie más", async () => {
    await p.locator(".acciones button", { hasText: "Contraseña" }).click();
    await p.locator(".tarjeta.esta[data-id=c1]").waitFor();
    const t = await panel();
    assert.match(t, /Los demás de Cliente Ejemplo/);
    assert.doesNotMatch(t, /10\.40\.|Hospital/);
    assert.equal((await p.calls("bw_copy")).length, 0, "no se pide nada hasta pulsar");
    await p.shot("claves");
  }],
  ["Claves: se ve una cada vez y al taparla no queda en la página", async () => {
    await ver("c1").click();
    await p.locator(".clave.vista", { hasText: "secreta-de-c1" }).waitFor();
    await ver("c3").click();
    await p.locator(".clave.vista", { hasText: "secreta-de-c3" }).waitFor();
    assert.doesNotMatch(await html(), /secreta-de-c1/);
    await p.getByRole("button", { name: "Ocultar" }).click();
    assert.doesNotMatch(await html(), /secreta-de/);
  }],
  ["Claves: cambiar de cliente la tapa, también si llega tarde", async () => {
    await ver("c1").click();
    await p.locator(".clave.vista").waitFor();
    await cli("Hospital Norte");
    await p.locator(".tarjeta.esta[data-id=c5]").waitFor();
    assert.doesNotMatch(await html(), /secreta-de/);
    await p.evaluate(() => (window.__slow = true));
    await ver("c5").click();
    await cli("Cliente Ejemplo");
    await wait(900);
    assert.doesNotMatch(await html(), /secreta-de/);
    await p.evaluate(() => (window.__slow = false));
  }],
  ["Claves: cambiar de panel o bloquear la tapa", async () => {
    await ver("c1").click();
    await p.locator(".clave.vista").waitFor();
    await act("Fragmentos");
    await p.locator(".side-pane:visible h2", { hasText: "Fragmentos" }).waitFor();
    await act("Claves");
    assert.doesNotMatch(await html(), /secreta-de/);
    await ver("c1").click();
    await p.locator(".clave.vista").waitFor();
    await p.locator(".boveda button", { hasText: "Bloquear" }).click();
    await p.locator(".boveda", { hasText: "bloqueado" }).waitFor();
    assert.doesNotMatch(await html(), /secreta-de/);
  }],
  ["Fragmentos: en Inicio no se escribe en la terminal tapada", async () => {
    await act("Fragmentos");
    await p.locator(".fragmento").first().waitFor();
    await p.locator(".tb-home").click();
    await p.locator(".welcome").waitFor();
    const n = (await p.calls("term_write")).length;
    await p.locator(".fragmento").first().click();
    await wait(400);
    assert.equal((await p.calls("term_write")).length, n);
  }],
]);
