// 2.3 (prototipo v9): modo Presentar (F9) para reuniones y formaciones. Letra
// grande, sin árbol, avisos callados y datos ficticios, con una barra de foco,
// lupa, lápiz, teclas en pantalla, tema para proyector y telón. Nada de lo que
// cambia se guarda: al terminar (o si Drakode se cierra) todo sigue como estaba.
import type { Conn } from "./api";
import { app } from "./app";
import { refreshChrome } from "./chrome";
import { I } from "./icons";
import { logoSvg } from "./logo";
import { P } from "./presentstate";
import { endTemporary, isDark, settings, setTemporary } from "./settings";
import type { TerminalTab } from "./terminal";
import { noticesPanel, toast } from "./ui";
import { clear, h, svg } from "./util";
import { CustomTab } from "./workspace";

type Tool = "" | "spot" | "lens" | "pen";

let tool: Tool = "";
let keysOn = false;
let demoWas = false;
let t0 = 0;
let tick = 0;
let bar: HTMLElement | null = null;
let layer: HTMLElement | null = null;
let keysEl: HTMLElement | null = null;
let curtain: HTMLElement | null = null;
let busy = false;
let mx = innerWidth / 2;
let my = innerHeight / 2;
let radius = 170;

const terms = () => app.ws.allTabs().filter((t) => t instanceof CustomTab && t.type === "terminal") as unknown as TerminalTab[];
const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

export async function togglePresent() {
  if (busy) return;
  busy = true;
  try {
    await (P.on ? stop() : start());
  } finally {
    busy = false;
  }
}

async function start() {
  const cfg = settings.present;
  demoWas = !!settings.demoMode;
  // Primero los datos ficticios: lo real no llega a verse en grande.
  if (cfg.demo && !demoWas) await setDemo(true);
  P.on = true;
  P.quiet = cfg.quiet;
  P.muted = 0;
  keysOn = cfg.keys;
  t0 = Date.now();
  document.documentElement.classList.add("pres");
  document.body.classList.add("pres");
  document.body.classList.toggle("pres-notree", cfg.hideTree);
  if (cfg.light && isDark()) setTemporary({ theme: "light" }, { theme: settings.theme });
  setZoom(cfg.zoom);
  keysEl = h("div.pres-keys", { "aria-hidden": "true" });
  bar = h("div.pres-bar", { role: "toolbar", "aria-label": "Presentar" });
  document.body.append(keysEl, bar);
  renderBar();
  tick = window.setInterval(clock, 1000);
  clock();
  document.addEventListener("pointermove", onMove, true);
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("wheel", onWheel, { capture: true, passive: false });
  wake();
  refreshChrome();
}

async function stop() {
  setTool("");
  dropCurtain(false);
  P.on = P.quiet = false;
  clearInterval(tick);
  clearTimeout(idle);
  document.removeEventListener("pointermove", onMove, true);
  window.removeEventListener("keydown", onKey, true);
  window.removeEventListener("wheel", onWheel, { capture: true });
  bar?.remove();
  keysEl?.remove();
  bar = keysEl = null;
  typed = "";
  chips = [];
  document.documentElement.classList.remove("pres");
  document.body.classList.remove("pres", "pres-notree", "pres-web");
  const demoNow = !!settings.demoMode;
  endTemporary();
  if (demoNow !== !!settings.demoMode) await applyDemo();
  setZoom(1);
  clock();
  refreshChrome();
  if (P.muted) {
    const n = P.muted;
    P.muted = 0;
    toast(n === 1 ? "Llegó 1 aviso mientras presentabas" : `Llegaron ${n} avisos mientras presentabas`, "info", 9000, ["Ver", () => {
      const bell = document.querySelector<HTMLElement>(".tb-bell");
      if (bell) noticesPanel(bell);
    }]);
  }
}

// ---------- datos ficticios ----------

async function setDemo(on: boolean) {
  setTemporary({ demoMode: on }, { demoMode: !!settings.demoMode });
  await applyDemo();
}

/** Cambia también las pestañas que ya estaban abiertas y lo que tienen en pantalla. */
async function applyDemo() {
  const on = !!settings.demoMode;
  const anon = await import("./anon");
  document.body.classList.toggle("demo", on);
  await app.remote.reloadConns();
  const swap = (c: Conn): Conn => {
    const real = anon.realConn(c);
    if (!on) return app.remote.conns.find((x) => x.id === c.id) || real;
    return app.remote.conns.find((x) => x.id === c.id) || anon.demoConn(real);
  };
  await Promise.all(app.ws.allTabs().map(async (t) => {
    const x = t as unknown as { type?: string; conn?: Conn; client?: string; render?: () => void };
    if (x.type === "terminal") return (t as unknown as TerminalTab).showDemo(on, x.conn?.id ? swap(x.conn) : null);
    if (x.conn && typeof x.conn === "object" && "group" in x.conn) x.conn = swap(x.conn);
    if (typeof x.client === "string" && typeof x.render === "function") {
      x.client = on ? anon.fakeClient(x.client) : anon.realClient(x.client);
      x.render();
    }
  }));
  app.ws.groups.forEach((g) => g.renderTabs());
  app.sidebar.connsChanged();
  if (app.ws.isEmpty()) import("./inicio").then((m) => m.renderClosed());
}

/** En estas pestañas lo que se ve es lo del equipo: no se puede cambiar. */
function showsReal(): boolean {
  const t = app.ws.active as { type?: string; client?: string } | null;
  return !!t && t.type !== "terminal" && t.type !== "settings" && !t.client;
}

// ---------- letra ----------

function setZoom(z: number) {
  P.zoom = z;
  document.documentElement.style.setProperty("--pz", String(z > 1 ? Math.min(1.35, 1 + (z - 1) * 0.45) : 1));
  document.documentElement.style.setProperty("--editor-size", `${Math.round(settings.fontSize * (z > 1 ? 1 + (z - 1) * 0.8 : 1))}px`);
  terms().forEach((t) => t.applyFont());
  app.ws.groups.forEach((g) => g.view?.requestMeasure());
}

export function zoomPresent(d: number) {
  setZoom(d ? Math.max(1, Math.min(2.6, Math.round((P.zoom + d * 0.15) * 100) / 100)) : settings.present.zoom);
}

// ---------- barra ----------

let idle = 0;
/** La barra se va sola a los 4 s y vuelve al mover el ratón. */
function wake() {
  if (!bar) return;
  bar.classList.remove("idle");
  clearTimeout(idle);
  idle = window.setTimeout(() => {
    if (bar && !bar.matches(":hover, :focus-within") && !document.body.classList.contains("pres-web")) bar.classList.add("idle");
  }, 4000);
}

let barKey = "";
function renderBar() {
  if (!bar) return;
  barKey = "";
  const real = showsReal();
  clear(bar);
  const b = (icon: string, label: string, on: boolean | null, fn: () => void, tip = "") =>
    // Sin quitar el cursor de la terminal al pulsar.
    h("button", { type: "button", "aria-pressed": on === null ? undefined : String(on), title: tip || undefined, onmousedown: (e: MouseEvent) => e.preventDefault(), onclick: () => { fn(); renderBar(); wake(); } }, svg(icon), h("span", null, label));
  const letter = (px: number) => `<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><text x="12" y="19" text-anchor="middle" font-size="${px}" font-weight="700" fill="currentColor">A</text></svg>`;
  bar.append(
    b(I.spot, "Foco", tool === "spot", () => setTool(tool === "spot" ? "" : "spot"), "La rueda del ratón cambia el tamaño"),
    b(I.lens, "Lupa", tool === "lens", () => setTool(tool === "lens" ? "" : "lens"), "La rueda del ratón cambia el tamaño"),
    b(I.pen, "Lápiz", tool === "pen", () => setTool(tool === "pen" ? "" : "pen"), "Doble clic borra todo; clic derecho, el último trazo"),
    b(I.keys, "Teclas", keysOn, () => { keysOn = !keysOn; chips = []; typed = ""; paintKeys(); }, "Nunca enseña contraseñas"),
    h("hr"),
    b(letter(15), "Menos", null, () => zoomPresent(-1), "Ctrl −"),
    b(letter(22), "Más", null, () => zoomPresent(1), "Ctrl +"),
    b(I.sun, "Proyector", !isDark(), () => setTemporary({ theme: isDark() ? "light" : "dark" }, { theme: settings.theme })),
    real
      ? h("span.pres-real", { title: "En webs, escritorios remotos y archivos se ve lo que manda el equipo" }, svg(I.eye), h("span", null, "Datos reales"))
      : b(I.mask, "Ficticios", !!settings.demoMode, () => { setDemo(!settings.demoMode).then(renderBar); }),
    h("hr"),
    b(I.curtain, "Telón", null, raiseOrDrop));
}

function clock() {
  const btn = document.querySelector<HTMLElement>(".tb-present");
  if (btn) {
    btn.classList.toggle("live", P.on);
    btn.setAttribute("aria-label", P.on ? "Terminar la presentación" : "Presentar");
    btn.lastElementChild!.textContent = P.on ? `${mmss((Date.now() - t0) / 1000)}  Terminar` : "Presentar";
  }
  if (!P.on) return;
  // La pestaña activa pudo cambiar: en las webs la barra va debajo (el navegador la taparía).
  const web = (app.ws.active as { type?: string } | null)?.type === "web";
  document.body.classList.toggle("pres-web", web);
  if (web) bar?.classList.remove("idle");
  const key = `${app.ws.active?.id}|${settings.demoMode}|${isDark()}`;
  if (key !== barKey && !bar?.matches(":focus-within")) {
    renderBar();
    barKey = key;
  }
  if (curtain) paintCurtain();
}

// ---------- foco, lupa y lápiz ----------

function cover(on: boolean) {
  if (P.cover === on) return;
  P.cover = on;
  document.dispatchEvent(new Event("drakode-overlay"));
}

let lensTimer = 0;
let strokes: [number, number][][] = [];
let paintPen: (() => void) | null = null;

function setTool(t: Tool) {
  if (tool === "lens") {
    clearInterval(lensTimer);
    terms().forEach((x) => x.setPlain(false));
  }
  tool = t;
  layer?.remove();
  layer = null;
  strokes = [];
  paintPen = null;
  window.removeEventListener("resize", onPenResize);
  cover(!!t || !!curtain);
  if (!t) return;
  layer = h(`div.pres-${t}`);
  if (t === "lens") {
    terms().forEach((x) => x.setPlain(true));
    layer.append(h("div.pres-glass", { inert: true, "aria-hidden": "true" }));
    fillLens();
    lensTimer = window.setInterval(fillLens, 350);
  }
  if (t === "pen") penCanvas(layer);
  document.body.append(layer);
  place();
  bar && document.body.append(bar);
}

/** Copia de la ventana al doble de tamaño (los dibujos de escritorio remoto se copian aparte). */
function fillLens() {
  const glass = layer?.querySelector<HTMLElement>(".pres-glass");
  const src = document.getElementById("app");
  if (!glass || !src) return;
  const copy = src.cloneNode(true) as HTMLElement;
  copy.removeAttribute("id");
  copy.className = "pres-copy";
  const a = src.querySelectorAll("canvas");
  copy.querySelectorAll("canvas").forEach((c, i) => {
    if (!a[i]?.width || !a[i].height) return;
    c.width = a[i].width;
    c.height = a[i].height;
    try {
      c.getContext("2d")?.drawImage(a[i], 0, 0);
    } catch {}
  });
  const from = src.querySelectorAll<HTMLElement>("*");
  const to = copy.querySelectorAll<HTMLElement>("*");
  const scrolled: [HTMLElement, number, number][] = [];
  from.forEach((el, i) => {
    if (el.scrollTop || el.scrollLeft) scrolled.push([to[i], el.scrollTop, el.scrollLeft]);
    if (el instanceof HTMLInputElement && el.type !== "password") (to[i] as HTMLInputElement).value = el.value;
  });
  glass.replaceChildren(copy);
  for (const [el, y, x] of scrolled) {
    el.scrollTop = y;
    el.scrollLeft = x;
  }
}

function onPenResize() {
  paintPen?.();
}

function penCanvas(host: HTMLElement) {
  const cv = document.createElement("canvas");
  host.append(cv);
  const paint = () => {
    const dpr = devicePixelRatio || 1;
    if (cv.width !== Math.round(innerWidth * dpr) || cv.height !== Math.round(innerHeight * dpr)) {
      cv.width = Math.round(innerWidth * dpr);
      cv.height = Math.round(innerHeight * dpr);
    }
    const x = cv.getContext("2d")!;
    x.setTransform(dpr, 0, 0, dpr, 0, 0);
    x.clearRect(0, 0, innerWidth, innerHeight);
    x.lineWidth = 7;
    x.lineCap = x.lineJoin = "round";
    x.strokeStyle = isDark() ? "#ffe14d" : "#d1122b";
    for (const s of strokes) {
      x.beginPath();
      s.forEach(([a, b], i) => (i ? x.lineTo(a, b) : x.moveTo(a, b)));
      if (s.length === 1) x.lineTo(s[0][0] + 0.1, s[0][1]);
      x.stroke();
    }
  };
  paintPen = paint;
  paint();
  window.addEventListener("resize", onPenResize);
  cv.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    cv.setPointerCapture(e.pointerId);
    strokes.push([[e.clientX, e.clientY]]);
    paint();
  });
  cv.addEventListener("pointermove", (e) => {
    if (!(e.buttons & 1) || !strokes.length) return;
    strokes[strokes.length - 1].push([e.clientX, e.clientY]);
    paint();
  });
  cv.addEventListener("dblclick", () => { strokes = []; paint(); });
  cv.addEventListener("contextmenu", (e) => { e.preventDefault(); e.stopPropagation(); strokes.pop(); paint(); });
}

function place() {
  if (!layer) return;
  const s = layer.style;
  s.setProperty("--x", `${mx}px`);
  s.setProperty("--y", `${my}px`);
  s.setProperty("--r", `${radius}px`);
}

function onMove(e: PointerEvent) {
  mx = e.clientX;
  my = e.clientY;
  place();
  if (!curtain) wake();
}

function onWheel(e: WheelEvent) {
  if ((tool !== "spot" && tool !== "lens") || curtain) return;
  e.preventDefault();
  e.stopPropagation();
  radius = Math.max(70, Math.min(480, radius - Math.sign(e.deltaY) * 18));
  place();
}

// ---------- telón ----------

let endAt = 0;
function raiseOrDrop() {
  dropCurtain(!curtain);
}

function dropCurtain(down: boolean) {
  if (!down) {
    const c = curtain;
    curtain = null;
    cover(!!tool);
    if (!c) return;
    c.classList.remove("down");
    setTimeout(() => c.remove(), 750);
    (app.ws.active as { onShow?: () => void } | null)?.onShow?.();
    return;
  }
  endAt = Date.now() + settings.present.breakMin * 60000;
  const up = h("button", { onclick: () => dropCurtain(false) }, "Subir el telón");
  const c = h("div.pres-curtain", { role: "dialog", "aria-modal": "true", "aria-label": "Telón" },
    h("div", null, h("h1", null, "Volvemos enseguida"), h("time"), up, h("button.o", { onclick: () => { endAt = Math.max(endAt, Date.now()) + 5 * 60000; paintCurtain(); } }, "5 min más")),
    svg(logoSvg(620)));
  curtain = c;
  cover(true);
  document.body.append(c);
  paintCurtain();
  requestAnimationFrame(() => requestAnimationFrame(() => c.classList.add("down")));
  up.focus({ preventScroll: true });
}

function paintCurtain() {
  if (!curtain) return;
  const left = Math.max(0, Math.ceil((endAt - Date.now()) / 1000));
  curtain.querySelector("time")!.textContent = mmss(left);
  curtain.querySelector("h1")!.textContent = left ? "Volvemos enseguida" : "Empezamos";
}

// ---------- teclas en pantalla ----------

const NAMES: Record<string, string> = { " ": "Espacio", Enter: "Intro", Backspace: "Borrar", Delete: "Supr", Escape: "Esc", Tab: "Tab", ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→", Home: "Inicio", End: "Fin", PageUp: "RePág", PageDown: "AvPág", Insert: "Insert" };
const SECRET = /(pass(word|phrase|code)?|contrase|clave|secret|\bpin\b|senha|kennwort|token)[^\n]*$/i;
let chips: { text: string; word: boolean }[] = [];
let typed = "";
/** La línea del cursor antes de empezar a escribir y cuántas letras ya se han enseñado. */
let base = "";
let shown = 0;
let echoTimer = 0;
let echoTries = 0;
let keyTimer = 0;

function onKey(e: KeyboardEvent) {
  if (curtain) {
    if (e.key === "Escape") dropCurtain(false);
    // Debajo del telón no se escribe nada por descuido.
    if (!["Tab", "Enter", " ", "F9"].includes(e.key) || !(e.target as HTMLElement).closest?.(".pres-curtain")) e.preventDefault();
    if (e.key !== "F9") e.stopImmediatePropagation();
    if ([" ", "Enter"].includes(e.key) && !(e.target as HTMLElement).closest?.(".pres-curtain")) curtain.querySelector("button")?.focus();
    return;
  }
  if (e.key === "Escape" && tool) {
    e.preventDefault();
    e.stopImmediatePropagation();
    setTool("");
    renderBar();
    return;
  }
  // Al escribir, la barra se quita de encima de la última línea.
  if (!bar?.contains(e.target as Node) && !document.body.classList.contains("pres-web")) bar?.classList.add("idle");
  if (keysOn) showKey(e);
}

function showKey(e: KeyboardEvent) {
  if (["Control", "Shift", "Alt", "AltGraph", "Meta", "Dead", "CapsLock", "Process", "Unidentified", "F9"].includes(e.key)) return;
  const el = e.target as HTMLElement;
  if (el instanceof HTMLInputElement && el.type === "password") return;
  const combo = (e.ctrlKey || e.altKey || e.metaKey) && !e.getModifierState("AltGraph");
  const name = NAMES[e.key] || (e.key.length === 1 && combo ? e.key.toUpperCase() : e.key);
  if (combo) {
    typed = "";
    return push([e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Mayús", name].filter(Boolean).join(" + "), false);
  }
  const t = app.ws.active as unknown as TerminalTab | null;
  const inTerm = !!el.closest?.(".xterm") && (t as { type?: string } | null)?.type === "terminal";
  if (e.key.length > 1) {
    // Con una contraseña a medias, ni siquiera cuántas veces se borra.
    if (inTerm && SECRET.test(t!.beforeCursor()) && e.key !== "Enter") return;
    if (e.key === "Backspace" && (typed || !inTerm)) {
      typed = typed.slice(0, -1);
      shown = Math.min(shown, typed.length);
      const last = chips[chips.length - 1];
      if (last?.word) {
        last.text = last.text.slice(0, -1);
        if (!last.text) chips.pop();
        return paintKeys();
      }
    }
    if (e.key !== "Backspace") typed = "";
    return push(name, false);
  }
  // En un escritorio remoto no se puede saber si es una contraseña.
  if (el.classList?.contains("rdp-canvas")) return;
  if (!inTerm) return pushChar(e.key);
  // En la terminal, solo lo que el equipo repite en pantalla: una contraseña no se repite.
  if (!typed) {
    base = t!.beforeCursor();
    shown = 0;
  }
  if (SECRET.test(base)) return void (typed = "");
  typed += e.key;
  clearTimeout(echoTimer);
  echoTries = 0;
  echo(t!);
}

/** Enseña lo escrito a medida que aparece en la línea; si no aparece, no se enseña. */
function echo(t: TerminalTab) {
  echoTimer = window.setTimeout(() => {
    if (!P.on || !keysOn || !typed) return;
    const now = t.beforeCursor();
    for (let n = typed.length; n > shown; n--) {
      if (now !== base + typed.slice(0, n)) continue;
      for (const c of typed.slice(shown, n)) pushChar(c);
      shown = n;
      break;
    }
    if (shown < typed.length && ++echoTries < 12) echo(t);
    else if (shown < typed.length) typed = "";
  }, 60);
}

function pushChar(c: string) {
  const last = chips[chips.length - 1];
  if (last?.word) last.text = (last.text + c).slice(-40);
  else chips.push({ text: c, word: true });
  paintKeys();
}

function push(text: string, word: boolean) {
  chips.push({ text, word });
  paintKeys();
}

function paintKeys() {
  if (!keysEl) return;
  chips = chips.slice(-5);
  keysEl.replaceChildren(...chips.map((c) => h("kbd", null, c.text.replace(/ /g, "\u00a0"))));
  clearTimeout(keyTimer);
  keyTimer = window.setTimeout(() => {
    chips = [];
    keysEl?.replaceChildren();
  }, 2200);
}
