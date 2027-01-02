// Una ronda por el Drakode de verdad (el programa compilado): lo maneja como una
// persona y comprueba lo que pasa al otro lado, no lo que dice la pantalla.
// Uso: npx tauri build --debug --no-bundle && node tests/real/ronda.mjs [carpeta-capturas]
// - Linux: con el servidor de .github/scripts/sshd-prueba.sh y sus variables
//   DRAKODE_TEST_*. Con DRAKODE_TEST_RDP=1, también el xrdp de este equipo.
// - Windows: PowerShell, arrastrar pestañas y webs, con el WebView2 de verdad.
// En Windows solo corre en la CI (o con DRAKODE_RONDA=1): si hay otro Drakode
// abierto, manejaría ese, con sus conexiones de verdad.
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { launch, sleep } from "./driver.mjs";

const WIN = process.platform === "win32";
if (WIN && !process.env.CI && !process.env.DRAKODE_RONDA) {
  console.error("Con otro Drakode abierto se manejaría ese: ciérralo y pon DRAKODE_RONDA=1.");
  process.exit(2);
}
const E = process.env;
const out = process.argv[2] && resolve(process.argv[2]);
if (out) await mkdir(out, { recursive: true });
const home = mkdtempSync(join(tmpdir(), "drakode-ronda-"));
const d = await launch(home, { port: Number(E.DRAKODE_RONDA_PORT) || 4455 });

const wait = async (what, fn, ms = 15000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) {
    const r = await fn();
    if (r) return r;
  }
  assert.fail(`No llega: ${what}`);
};
/** Un archivo que tiene que aparecer con ese texto (lo escribe el otro lado). */
const file = (p, text) => wait(`${p} con «${text}»`, () => existsSync(p) && readFileSync(p, "utf8").includes(text));
const tabs = () => d.eval(() => [...document.querySelectorAll(".tab")].map((e) => e.getAttribute("aria-label")));
const box = (sel, text) => d.see(sel, text);
const quick = async (spec, down = 0) => {
  await d.key("Control+Shift+k");
  await d.see(".palette input, .quick input, [role=listbox], [role=option]");
  await d.type(spec);
  await d.see("[role=option]", spec);
  for (let i = 0; i < down; i++) await d.key("ArrowDown");
  await d.key("Enter");
};
const inTerm = () => d.until("el teclado en la terminal", () => document.activeElement?.classList.contains("xterm-helper-textarea"));
const free = () => d.eval(() => !document.body.matches(".tab-drag, .tab-over, .dnd-active"));

const common = {
  async "primera vez"() {
    await d.see(".dialog", "Primeros pasos");
    await d.click(".dialog button", "No volver a enseñar");
    await d.gone(".dialog");
  },
  // El simulador acepta cualquier almacén; el programa, solo los de su lista.
  async "se guarda «La última vez»"() {
    const value = { prueba: { dir: "/var/log", at: 1 } };
    const w = await d.evalAsync("save_store", { name: "ultima-vez", value });
    assert.ok(!w.err, JSON.stringify(w.err));
    assert.deepEqual((await d.evalAsync("load_store", { name: "ultima-vez" })).ok, value);
  },
  async "consola de este equipo"() {
    await d.key("Control+Alt+t");
    await inTerm();
    await sleep(WIN ? 4000 : 1000);
    const f = join(home, "consola.txt");
    await d.type(`echo hola > "${f}"\n`);
    // PowerShell 5 escribe en UTF-16.
    await wait("la orden en la consola", () => existsSync(f) && readFileSync(f).toString("latin1").replace(/\0/g, "").includes("hola"));
  },
  // Cada tecla es una llamada a Rust: si se adelantan, «largo» llega como «lagro».
  async "escribir muy rápido no cambia las letras de orden"() {
    const f = join(home, "orden.txt");
    const line = "abcdefghijklmnopqrstuvwxyz0123456789".repeat(2);
    for (let i = 0; i < 20; i++) await d.type(`echo ${line} >> "${f}"\n`);
    const read = () => (existsSync(f) ? readFileSync(f).toString("latin1").replace(/[^a-z0-9\n]/g, "").split("\n").filter(Boolean) : []);
    await wait("las 20 líneas", () => read().length >= 20);
    assert.deepEqual(read().filter((l) => l !== line), []);
  },
  // Lo que se escribe tiene que llegar a la sesión después de tocar la ventana.
  async "el teclado vuelve a la sesión"() {
    await d.click(".tab.active");
    await inTerm();
    await d.click(".winbtns button", "Maximizar");
    await sleep(600);
    await inTerm();
    await d.key("F11");
    await d.until("la pantalla completa", () => document.body.classList.contains("term-full"));
    await d.key("F11");
    await d.until("volver de la pantalla completa", () => !document.body.classList.contains("term-full"));
    await inTerm();
  },
};

const linux = {
  async "SSH con huella y contraseña"() {
    await quick(`drakode@127.0.0.1:${E.DRAKODE_TEST_PORT}`);
    await d.see("input[type=password], .dialog button");
    if (await d.has(".dialog")) await d.click(".dialog .btn.primary, .dialog button", "Aceptar");
    await d.see("input[type=password]");
    await d.type(`${E.DRAKODE_TEST_PASS}\n`);
    // Hasta que conecta sigue delante la consola, y la terminal nueva tiene el
    // teclado antes de abrirse: lo que se escriba entonces no llega.
    await d.until("la sesión abierta", () => !!document.querySelector('.tab.active[aria-label*="127.0.0.1"] .tlive.on'), [], 30000);
    await inTerm();
    await sleep(800);
    await d.type("echo ssh-ok > /tmp/ronda-ssh.txt\n");
    await file("/tmp/ronda-ssh.txt", "ssh-ok");
  },
  async "vuelve sola tras un corte"() {
    execSync("sudo pkill -f '^sshd(-session)?: drakode' || true");
    await sleep(500);
    await wait("la sesión otra vez", async () => {
      await d.type("echo de-vuelta > /tmp/ronda-corte.txt\n");
      await sleep(700);
      return existsSync("/tmp/ronda-corte.txt");
    }, 30000);
  },
  async "escritorio remoto: se escribe sin hacer clic"() {
    if (!E.DRAKODE_TEST_RDP) return "saltada: sin xrdp";
    await quick("drakode@127.0.0.1", 1);
    await d.see("input[type=password]");
    await d.type(`${E.DRAKODE_TEST_PASS}\n`);
    await d.click(".dialog button", "Aceptar y recordar");
    await d.until("el teclado en el escritorio", () => document.activeElement?.classList.contains("rdp-canvas"), [], 30000);
    await wait("la orden en el escritorio", async () => {
      await d.type("touch /tmp/ronda-rdp\n");
      await sleep(1000);
      return existsSync("/tmp/ronda-rdp");
    }, 30000);
    const x = await d.eval(() => document.querySelector(".rdp-canvas").getBoundingClientRect().x * devicePixelRatio);
    assert.equal(x, Math.round(x), "a medio píxel se ve borroso");
  },
};

const windows = {
  // Con WebView2 el arrastre lo hace Drakode (src/dndfix.ts): en Linux no se usa.
  async "dividir arrastrando una pestaña"() {
    await d.key("Control+Alt+t");
    await wait("dos pestañas", async () => (await tabs()).length === 2);
    await sleep(1500);
    const t = await box(".tab.active");
    const g = await d.eval(() => { const r = document.querySelector(".groups").getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; });
    await d.drag(t.x - 10, t.y, Math.round(g[0] + g[2] - 40), Math.round(g[1] + g[3] / 2), 25);
    await d.until("dos paneles", () => document.querySelectorAll(".group").length === 2);
    await sleep(500);
    assert.ok(await free(), "Drakode cree que se sigue arrastrando");
    await d.key("F11");
    await d.until("que funcionen los atajos", () => document.body.classList.contains("term-full"));
    await d.key("F11");
  },
  async "web en una pestaña"() {
    await quick("http://127.0.0.1:8088");
    // Va en su propio WebView2: aquí se ve el título, que solo llega si ha cargado.
    await d.see(".tab", "Entrada", 30000);
    // Lo de abajo no puede quedar debajo de la web: con un menú abierto se esconde.
    // Las pestañas están en la sesión: si el árbol se acaba de mover, ellas también.
    await sleep(600);
    await d.menu(".tab.active");
    await d.see(".menu button");
    await d.key("Escape");
  },
};

if (!WIN) execSync("sudo rm -f /tmp/ronda-*");
let failed = 0;
for (const [name, run] of Object.entries({ ...common, ...(WIN ? windows : linux) })) {
  const t = Date.now();
  try {
    const note = await run();
    console.log(`✔ ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)${note ? `: ${note}` : ""}`);
  } catch (e) {
    failed++;
    console.error(`✘ ${name}: ${e.stack}`);
    // Cada paso parte de lo que dejó el anterior.
    break;
  } finally {
    if (out) await d.shot(join(out, `real-${name.replace(/[^\p{L}\d]+/gu, "-")}.png`)).catch(() => {});
  }
}
if (failed && out) writeFileSync(join(out, "real-fallo.txt"), await d.eval(() => document.body.innerText).catch(() => ""));
await d.close();
process.exit(failed ? 1 : 0);
