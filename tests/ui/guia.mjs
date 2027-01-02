// La pestaña «Guía de pruebas»: marcar, notas, copiar el resultado y que se guarde.
// Uso: npm run build && node tests/ui/guia.mjs [carpeta-capturas]
import assert from "node:assert/strict";
import { open, run, wait } from "./comun.mjs";

const p = await open("guia", { hook: `if (c === "save_store" && a.name === "guia-pruebas") window.__saved = a.value; if (c === "load_store" && a.name === "guia-pruebas") return window.__saved || null;` });
const item = (i) => p.locator(".guia-prueba").nth(i);

await run("Guía de pruebas", [
  ["se abre desde el menú del logo", async () => {
    await p.locator(".tb-logo").click();
    await p.locator(".menu button", { hasText: "Herramientas" }).hover();
    await p.locator(".menu button", { hasText: "Guía de pruebas" }).click();
    await p.waitForSelector(".guia h1");
    assert.ok((await p.locator(".guia-prueba").count()) >= 5);
  }],
  ["marcar bien y mal cuenta, y el fallo pide nota", async () => {
    await item(0).getByRole("button", { name: "Bien" }).click();
    await item(1).getByRole("button", { name: "Falla" }).click();
    await item(1).locator("textarea").fill("Se ve <b>cortado</b>");
    assert.match(await p.locator(".guia-cuenta").innerText(), /^2 de \d+ probadas, 1 con fallo$/);
    await p.shot("marcada");
  }],
  ["se guarda y sigue ahí al volver a abrirla", async () => {
    await wait(600);
    const s = await p.evaluate(() => window.__saved);
    assert.deepEqual(Object.values(s).map((m) => m.r).sort(), ["ko", "ok"]);
    await p.keyboard.press("Control+w");
    await p.waitForSelector(".guia", { state: "detached" });
    await p.evaluate(() => document.activeElement?.blur());
    await p.locator(".tb-logo").click();
    await p.locator(".menu button", { hasText: "Herramientas" }).hover();
    await p.locator(".menu button", { hasText: "Guía de pruebas" }).click();
    await p.waitForSelector(".guia h1");
    assert.equal(await item(1).locator("textarea").inputValue(), "Se ve <b>cortado</b>");
    assert.equal(await item(0).getAttribute("data-r"), "ok");
  }],
  ["copiar el resultado pone los fallos primero", async () => {
    await p.getByRole("button", { name: "Copiar el resultado" }).click();
    await wait(200);
    const t = await p.evaluate(() => JSON.stringify(window.__calls.filter((x) => /clip/i.test(x[0])).pop()));
    assert.ok(t.indexOf("Falla:") > 0 && t.indexOf("cortado") < t.indexOf("Sin probar:"), t);
  }],
]);
