// Maneja el Drakode de verdad (el programa compilado, con Rust detrás), no la
// interfaz con un backend simulado como tests/ui.
// - Linux: WebKitWebDriver (paquete webkit2gtk-driver).
// - Windows: WebView2 por CDP con Playwright. El puerto lo abre lib.rs con
//   DRAKODE_TEST_CDP, y solo si se compila con --debug; el publicado no.
// Los clics y las teclas entran como los de una persona, no con el.click().
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** DRAKODE_TEST_LOG=1: enseña lo que dicen Drakode y su controlador. */
const E_LOG = process.env.DRAKODE_TEST_LOG ? "inherit" : "ignore";
const WIN = process.platform === "win32";
const KEYS = {
  Control: "\uE009", Shift: "\uE008", Alt: "\uE00A", Enter: "\uE007", Escape: "\uE00C", Tab: "\uE004", Backspace: "\uE003", Delete: "\uE017",
  ArrowUp: "\uE013", ArrowDown: "\uE015", ArrowLeft: "\uE012", ArrowRight: "\uE014", Home: "\uE011", End: "\uE010", PageUp: "\uE00E", PageDown: "\uE00F",
  F1: "\uE031", F2: "\uE032", F3: "\uE033", F5: "\uE035", F9: "\uE039", F10: "\uE03A", F12: "\uE03C", F11: "\uE03B", Space: " ",
};

/** Dónde está en pantalla el primer elemento visible que cumple (y contiene `text`). */
function locate(sel, text) {
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  for (const e of document.querySelectorAll(sel)) {
    if (text != null && !norm(e.textContent).includes(text) && !(e.getAttribute("aria-label") || "").includes(text) && !(e.title || "").includes(text)) continue;
    let r = e.getBoundingClientRect();
    if (!r.width || !r.height || getComputedStyle(e).visibility === "hidden") continue;
    if (r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > innerWidth) {
      e.scrollIntoView({ block: "center", inline: "nearest" });
      r = e.getBoundingClientRect();
    }
    const x = Math.round(Math.max(0, r.left) + (Math.min(innerWidth, r.right) - Math.max(0, r.left)) / 2);
    const y = Math.round(Math.max(0, r.top) + (Math.min(innerHeight, r.bottom) - Math.max(0, r.top)) / 2);
    const top = document.elementFromPoint(x, y);
    const covered = !top || !(e.contains(top) || top.contains(e));
    return { x, y, covered: covered ? (top ? `${top.tagName}.${top.className}` : "fuera de la ventana") : "" };
  }
  return null;
}

class Base {
  /** Espera a que `fn` (en la página) devuelva algo; si no llega, falla diciendo qué se esperaba. */
  async until(what, fn, args = [], ms = 15000) {
    const end = Date.now() + ms;
    let last;
    while (Date.now() < end) {
      try { last = await this.eval(fn, ...args); if (last) return last; } catch (e) { last = e.message; }
      await sleep(100);
    }
    throw new Error(`No llega: ${what} (${ms} ms)${typeof last === "string" ? `: ${last}` : ""}`);
  }
  async see(sel, text, ms) { return this.until(`${sel}${text ? ` «${text}»` : ""}`, locate, [sel, text ?? null], ms); }
  async gone(sel, text, ms) { return this.until(`que se quite ${sel}`, `(s, t) => !(${locate})(s, t)`, [sel, text ?? null], ms); }
  async has(sel, text) { return !!(await this.eval(locate, sel, text ?? null)); }
  /** Clic real; falla si otra cosa lo tapa, que es justo lo que notaría una persona. */
  async click(sel, text, { button = 0, count = 1, ms } = {}) {
    let p = await this.see(sel, text, ms);
    for (let i = 0; p.covered && i < 15; i++) { await sleep(100); p = (await this.eval(locate, sel, text ?? null)) || p; }
    if (p.covered) throw new Error(`${sel}${text ? ` «${text}»` : ""} está tapado por ${p.covered}`);
    await this.mouse(p.x, p.y, { button, count });
  }
  async dbl(sel, text) { return this.click(sel, text, { count: 2 }); }
  async menu(sel, text) { return this.click(sel, text, { button: 2 }); }
  async fill(sel, value, text) {
    await this.click(sel, text);
    await this.key("Control+a");
    await this.type(value);
  }
  /** Lo que se ve en la terminal activa. */
  async term() {
    return this.eval(() => {
      const els = [...document.querySelectorAll(".xterm-rows")].filter((e) => e.getBoundingClientRect().height);
      return els.map((e) => [...e.children].map((r) => r.textContent.replace(/\u00a0/g, " ").trimEnd()).join("\n")).join("\n");
    });
  }
  async invoke(cmd, args = {}) {
    const r = await this.evalAsync(cmd, args);
    if (r.err !== undefined) throw Object.assign(new Error(typeof r.err === "string" ? r.err : JSON.stringify(r.err)), { data: r.err });
    return r.ok;
  }
}

class WebKit extends Base {
  constructor(base, id, stop) { super(); this.base = base; this.id = id; this.stop = stop; }
  async cmd(method, path, body) {
    const r = await fetch(`${this.base}/session/${this.id}${path}`, { method, body: method === "POST" ? JSON.stringify(body ?? {}) : undefined });
    const j = await r.json();
    if (j.value?.error) throw new Error(`${j.value.error}: ${j.value.message}`);
    return j.value;
  }
  eval(fn, ...args) { return this.cmd("POST", "/execute/sync", { script: `return (${fn}).apply(null, arguments)`, args }); }
  evalAsync(cmd, args) {
    return this.cmd("POST", "/execute/async", { script: "const [c, a, done] = arguments; window.__TAURI_INTERNALS__.invoke(c, a).then((ok) => done({ ok: ok ?? null }), (err) => done({ err }))", args: [cmd, args] });
  }
  async mouse(x, y, { button = 0, count = 1 } = {}) {
    const actions = [{ type: "pointerMove", duration: 30, x, y }];
    for (let i = 0; i < count; i++) actions.push({ type: "pointerDown", button }, { type: "pointerUp", button });
    await this.cmd("POST", "/actions", { actions: [{ type: "pointer", id: "m", parameters: { pointerType: "mouse" }, actions }] });
  }
  async drag(x1, y1, x2, y2, steps = 12) {
    const actions = [{ type: "pointerMove", duration: 0, x: x1, y: y1 }, { type: "pointerDown", button: 0 }];
    for (let i = 1; i <= steps; i++) actions.push({ type: "pointerMove", duration: 20, x: Math.round(x1 + ((x2 - x1) * i) / steps), y: Math.round(y1 + ((y2 - y1) * i) / steps) });
    actions.push({ type: "pointerUp", button: 0 });
    await this.cmd("POST", "/actions", { actions: [{ type: "pointer", id: "m", parameters: { pointerType: "mouse" }, actions }] });
  }
  async keys(actions) { await this.cmd("POST", "/actions", { actions: [{ type: "key", id: "k", actions }] }); }
  async key(combo) {
    const ks = combo.split("+").map((k) => KEYS[k] || k);
    await this.keys([...ks.map((value) => ({ type: "keyDown", value })), ...ks.reverse().map((value) => ({ type: "keyUp", value }))]);
  }
  async type(text) {
    for (let i = 0; i < text.length; i += 40) {
      await this.keys([...text.slice(i, i + 40)].flatMap((c) => { const value = c === "\n" ? KEYS.Enter : c; return [{ type: "keyDown", value }, { type: "keyUp", value }]; }));
    }
  }
  async shot(file) { await writeFile(file, Buffer.from(await this.cmd("GET", "/screenshot"), "base64")); }
  async close() { await this.cmd("DELETE", "").catch(() => {}); this.stop(); }
}

class Edge extends Base {
  constructor(browser, page, stop) { super(); this.browser = browser; this.page = page; this.stop = stop; }
  eval(fn, ...args) { return this.page.evaluate(([f, a]) => (0, eval)(`(${f})`)(...a), [String(fn), args]); }
  evalAsync(cmd, args) { return this.page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a).then((ok) => ({ ok: ok ?? null }), (err) => ({ err })), [cmd, args]); }
  async mouse(x, y, { button = 0, count = 1 } = {}) { await this.page.mouse.move(x, y); await this.page.mouse.click(x, y, { button: ["left", "middle", "right"][button], clickCount: count }); }
  async drag(x1, y1, x2, y2, steps = 12) { const m = this.page.mouse; await m.move(x1, y1); await m.down(); await m.move(x2, y2, { steps }); await m.up(); }
  async key(combo) { await this.page.keyboard.press(combo); }
  async type(text) { await this.page.keyboard.type(text); }
  async shot(file) { await this.page.screenshot({ path: file }); }
  async close() { await this.browser.close().catch(() => {}); this.stop(); }
}

export const exe = () => {
  const p = process.env.DRAKODE_EXE || ["debug", "release"].map((d) => `src-tauri/target/${d}/drakode${WIN ? ".exe" : ""}`).find((f) => existsSync(f));
  if (!p) throw new Error("No hay programa compilado: npx tauri build --debug --no-bundle");
  return resolve(p);
};

/** Arranca Drakode con sus datos en `home` (nunca con los del usuario). */
export async function launch(home, { port = 4444 } = {}) {
  await mkdir(home, { recursive: true });
  if (WIN) {
    const { chromium } = await import("playwright").catch(() => createRequire(import.meta.url)("playwright"));
    // Modo portable: los datos van junto al programa y no se tocan los del usuario.
    await copyFile(exe(), join(home, "drakode.exe"));
    await writeFile(join(home, "portable.txt"), "");
    const child = spawn(join(home, "drakode.exe"), [], { env: { ...process.env, DRAKODE_TEST_CDP: String(port) }, stdio: "inherit" });
    const stop = () => child.kill();
    for (let i = 0; i < 100; i++) {
      await sleep(300);
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => null);
      const page = browser?.contexts()[0]?.pages().find((p) => /tauri\.localhost/.test(p.url()));
      if (page) return Object.assign(new Edge(browser, page, stop), { child });
      await browser?.close().catch(() => {});
    }
    const list = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.text(), (e) => String(e.cause || e));
    const alive = child.exitCode === null ? "sigue en marcha" : `terminó con ${child.exitCode}`;
    stop();
    throw new Error(`Drakode no abre su ventana en 30 s: ${alive}; páginas: ${list}`);
  }
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"), XDG_CACHE_HOME: join(home, ".cache"), TAURI_AUTOMATION: "true", TAURI_WEBVIEW_AUTOMATION: "true", LANG: "es_ES.UTF-8" };
  const child = spawn("WebKitWebDriver", [`--port=${port}`], { env, stdio: E_LOG, detached: true });
  const stop = () => { try { process.kill(-child.pid); } catch { /* ya no está */ } };
  child.unref();
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) { if (await fetch(`${base}/status`).then((r) => r.ok, () => false)) break; await sleep(100); }
  const r = await (await fetch(`${base}/session`, { method: "POST", signal: AbortSignal.timeout(60000), body: JSON.stringify({ capabilities: { alwaysMatch: { "webkitgtk:browserOptions": { binary: exe(), args: [] } } } }) })).json();
  if (!r.value?.sessionId) { stop(); throw new Error(`Drakode no arranca: ${JSON.stringify(r.value)}`); }
  return new WebKit(base, r.value.sessionId, stop);
}

/** Vuelve a coger una sesión de Linux ya abierta (para manejarla paso a paso). */
export const attach = (port, id) => new WebKit(`http://127.0.0.1:${port}`, id, () => {});
