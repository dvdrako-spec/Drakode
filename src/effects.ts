// 2.3.1: efectos animados (maqueta v10): el logo vuela a su pestaña al conectar,
// el color del cliente recorre el marco, el arranque sale del logo, la llave de
// Bitwarden abre los clientes, la subida acaba en ✓ y el logo se deshace si se
// corta. Nada espera a que terminen: van por encima de lo que ya funciona.
//
// En automático no salen en máquinas virtuales, equipos sin tarjeta gráfica o
// justos de procesador o memoria, ni si Windows tiene quitadas las animaciones;
// y si dos seguidos van a tirones, se apagan solos una semana.
import { api } from "./api";
import { I } from "./icons";
import { logoDraw } from "./logo";
import { settings } from "./settings";
import { h, svg } from "./util";

const OUT = "cubic-bezier(.2,.8,.2,1)";
const POP = "cubic-bezier(.3,1.7,.5,1)";
const SLOW_KEY = "drakode-fx-lento";
const WEEK = 7 * 24 * 3600 * 1000;

// ---------- ¿se pueden usar? ----------

let gpuOk = false;
const gpuKnown = api.gpuInfo().then((g) => { gpuOk = !g.basic; }).catch(() => {});

function capable(): boolean {
  const nav = navigator as Navigator & { deviceMemory?: number };
  if (!gpuOk || (nav.hardwareConcurrency || 8) < 4 || (nav.deviceMemory ?? 8) < 4) return false;
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return false;
  try {
    return Date.now() - Number(localStorage.getItem(SLOW_KEY) || 0) > WEEK;
  } catch {
    return true;
  }
}

export function fxOn(): boolean {
  const mode = settings.effects || "auto";
  if (mode === "off" || document.hidden) return false;
  return mode === "on" || capable();
}

/** Al arrancar aún no se sabe qué tarjeta hay: se espera un instante, nunca más. */
export async function fxReady(): Promise<boolean> {
  await Promise.race([gpuKnown, sleep(80)]);
  return fxOn();
}

let slowRuns = 0;
/** Cuenta los fotogramas mientras dura un efecto: a menos de unos 25 por segundo, va a tirones. */
function watchFrames(ms: number) {
  const t0 = performance.now();
  let n = 0;
  const tick = (t: number) => {
    n++;
    if (t - t0 < ms) return void requestAnimationFrame(tick);
    if (document.hidden) return;
    slowRuns = (t - t0) / n > 40 ? slowRuns + 1 : 0;
    if (slowRuns < 2 || (settings.effects || "auto") !== "auto") return;
    try {
      localStorage.setItem(SLOW_KEY, String(Date.now()));
    } catch {}
    api.diagLog("efectos: van a tirones en este equipo, se apagan una semana").catch(() => {});
  };
  requestAnimationFrame(tick);
}

// ---------- piezas ----------

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Anima y espera a que acabe (con un tope: una ventana tapada no avisa). */
function run(el: Element, kf: Keyframe[], ms: number, easing = OUT, delay = 0): Promise<unknown> {
  const a = el.animate(kf, { duration: ms, delay, easing, fill: "both" });
  return Promise.race([a.finished.catch(() => {}), sleep(ms + delay + 300)]);
}

/** Aparece desde un sitio; al acabar no deja nada puesto en el elemento. */
function enter(el: Element, from: string, delay: number, ms = 300) {
  el.animate([{ opacity: 0, transform: from }, { opacity: 1, transform: "none" }], { duration: ms, delay, easing: OUT, fill: "backwards" });
}

function layer(): HTMLElement {
  let el = document.querySelector<HTMLElement>("body > .fx-layer");
  if (!el) document.body.appendChild(el = h("div.fx-layer", { "aria-hidden": "true" }));
  return el;
}

interface Box { x: number; y: number; w: number; h: number }
/** Dónde está en la ventana; null si no se ve. */
function box(el: Element | null | undefined): Box | null {
  if (!el?.isConnected) return null;
  const r = el.getBoundingClientRect();
  return r.width && r.height && r.bottom > 0 && r.right > 0 && r.left < innerWidth && r.top < innerHeight ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
}

/** Vuela en curva de un sitio a otro, cambiando de tamaño. `turn`: grados al salir. */
async function fly(what: Element, a: Box, b: Box, ms: number, turn = 0) {
  const el = h("div.fx-fly", { style: { width: `${a.w}px`, height: `${a.h}px` } }, what);
  layer().appendChild(el);
  const kf: Keyframe[] = [];
  for (let i = 0; i <= 16; i++) {
    const u = i / 16;
    const t = u < 0.5 ? 4 * u ** 3 : 1 - (-2 * u + 2) ** 3 / 2;
    const x = a.x + (b.x - a.x) * (t * t + t) * 0.5;
    const y = a.y + (b.y - a.y) * (1 - (1 - t) ** 3);
    kf.push({ transform: `translate(${x}px, ${y}px) scale(${1 + (b.w / a.w - 1) * t}) rotate(${turn * (1 - t)}deg)` });
  }
  await run(el, kf, ms, "linear");
  el.remove();
}

function ring(b: Box, color: string) {
  const el = h("div.fx-ring", { style: { left: `${b.x + b.w / 2}px`, top: `${b.y + b.h / 2}px`, borderColor: color } });
  layer().appendChild(el);
  run(el, [{ transform: "scale(.4)", opacity: 1 }, { transform: "scale(1.5)", opacity: 0 }], 450).then(() => el.remove());
}

const tabOf = (id: number) => document.querySelector<HTMLElement>(`.tab[data-tab="${id}"]`);
const tileOf = (id: number) => tabOf(id)?.querySelector<HTMLElement>(".ktile, .ticon") || null;
const cssVar = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** El logo entero, ya dibujado, con los colores de ahora. */
function fullLogo(color = ""): Element {
  const s = svg(logoDraw()) as SVGElement;
  s.classList.add("full", "still");
  s.style.setProperty("--p", "1");
  if (color) s.style.setProperty("--c", color);
  return s;
}

// ---------- 1. el logo vuela a su pestaña ----------

/** Pestañas cuyo icono espera a que llegue el logo (group.ts lo mira al pintarlas). */
export const landing = new Set<number>();

/** `from`: el logo que hay en la pantalla. Devuelve false si no se puede (y no hace nada). */
export function flyToTab(from: Element | null, tab: number): boolean {
  const a = box(from);
  const b = box(tileOf(tab));
  if (!fxOn() || !a || !b) return false;
  const color = cssVar("--c");
  landing.add(tab);
  tabOf(tab)?.classList.add("fx-landing");
  watchFrames(600);
  fly(fullLogo(), a, b, 600).finally(() => {
    landing.delete(tab);
    tabOf(tab)?.classList.remove("fx-landing");
    const tile = tileOf(tab);
    const at = box(tile);
    if (!tile || !at) return;
    ring(at, color);
    tile.animate([{ transform: "scale(1.5)" }, { transform: "none" }], { duration: 350, easing: POP });
  });
  return true;
}

// ---------- 2. el color recorre el marco ----------

let sweepEl: HTMLElement | null = null;

/** `from`: el color que tenía el marco. El nuevo ya está puesto en --frame. */
export function sweepFrame(from: string, color: string) {
  const root = document.documentElement;
  sweepEl?.remove();
  sweepEl = null;
  if (!fxOn() || document.body.classList.contains("term-full") || document.querySelector("body > .fx-boot")) {
    root.classList.remove("fx-sweep");
    return;
  }
  const b = box(document.querySelector(".group.focused .tab.active") || document.querySelector(".tab.active")) || { x: innerWidth / 2, y: 0, w: 0, h: 0 };
  const angle = Math.atan2(b.x + b.w / 2 - innerWidth / 2, innerHeight / 2 - b.y - b.h / 2) * 180 / Math.PI;
  const wave = h("div.fx-wave", { style: { "--from": from, "--at": `${angle}deg`, "--glow": color || "var(--border-strong)" } });
  const el = h("div.fx-frame", { "aria-hidden": "true" }, wave);
  sweepEl = el;
  root.classList.add("fx-sweep");
  document.body.prepend(el);
  watchFrames(600);
  (async () => {
    await run(wave, [{ "--fx-a": "0deg" }, { "--fx-a": "180deg" }] as Keyframe[], 600, "cubic-bezier(.65,0,.35,1)");
    await run(wave, [{ opacity: 1 }, { opacity: 0 }], 220);
    if (sweepEl !== el) return;
    // El marco vuelve a pintarse él solo, sin la transición de siempre.
    root.classList.add("fx-still");
    root.classList.remove("fx-sweep");
    el.remove();
    sweepEl = null;
    setTimeout(() => root.classList.remove("fx-still"), 80);
  })();
}

// ---------- 3. arranque desde el logo ----------

/** Tapa la ventana con el logo sin dibujar. play() lo dibuja y enseña la ventana desde él. */
export function bootScene(empty: () => boolean): { play: () => Promise<void> } {
  const mark = svg(logoDraw()) as SVGElement;
  const el = h("div.fx-boot", { "aria-hidden": "true" }, h("div.fx-boot-logo", null, mark));
  document.body.appendChild(el);
  let gone = false;
  const skip = () => {
    gone = true;
    el.remove();
    window.removeEventListener("keydown", skip, true);
    window.removeEventListener("pointerdown", skip, true);
  };
  window.addEventListener("keydown", skip, true);
  window.addEventListener("pointerdown", skip, true);
  // Pase lo que pase, la ventana no se queda tapada.
  setTimeout(skip, 4000);
  return {
    async play() {
      if (gone) return;
      mark.getBoundingClientRect();
      mark.style.setProperty("--p", "1");
      setTimeout(() => mark.classList.add("full"), 330);
      await sleep(500);
      if (gone) return;
      const home = empty();
      const logo = home ? document.querySelector<SVGElement>(".hm-hero .logo") : document.querySelector<SVGElement>(".tb-logo svg");
      const a = box(mark);
      const b = box(logo);
      mark.style.visibility = "hidden";
      run(el, [{ opacity: 1 }, { opacity: 0 }], 220).then(skip);
      if (!a || !b || !logo) return;
      const all = (sel: string) => [...document.querySelectorAll(sel)].filter((x) => box(x));
      all(".titlebar").forEach((x) => x.animate([{ opacity: 0 }, { opacity: 1 }], 250));
      all(".side-main").forEach((x) => enter(x, `translate(${b.x - box(x)!.x}px, ${b.y}px) scale(.8)`, 60, 360));
      if (home) {
        all(".hm-hero .wsearch").forEach((x) => {
          (x as HTMLElement).style.transformOrigin = "0 50%";
          enter(x, "scaleX(.05)", 120, 360);
        });
        all(".hm-card, .hm-client, .home .wactions").slice(0, 16).forEach((x, i) => enter(x, `translate(-20px, ${-30 - 6 * i}px) scale(.8)`, 140 + i * 35, 360));
      }
      logo.style.visibility = "hidden";
      await fly(fullLogo("#3D6BFF"), a, b, 420).finally(() => (logo.style.visibility = ""));
    },
  };
}

// ---------- 4. la llave abre los clientes ----------

const TURN = [
  { transform: "rotate(0)", color: "#f0616d" },
  { transform: "rotate(-14deg)", color: "#f0616d", offset: 0.2 },
  { transform: "rotate(90deg)", color: "#5fbf6b" },
];

export async function keyUnlocked(key: HTMLElement | null) {
  if (!fxOn()) return;
  const b = box(key?.querySelector("svg"));
  const inHome = [...document.querySelectorAll(".hm-client")].filter((x) => box(x));
  const rows = [...document.querySelectorAll(".conn-tree .node")].filter((x) => box(x));
  // La cascada entera dura lo mismo con 5 filas que con 50.
  const step = (n: number) => Math.min(45, 500 / Math.max(1, n));
  rows.forEach((x, i) => enter(x, "translateY(-12px)", 380 + i * step(rows.length), 260));
  inHome.forEach((x, i) => enter(x, "translateY(-12px)", 420 + i * step(inHome.length), 260));
  if (!b || !key) return;
  const icon = key.querySelector<SVGElement>("svg")!;
  if (inHome.length) {
    // En el inicio, la llave grande gira donde van a salir los clientes y sube a su sitio.
    const c = box(inHome[0].parentElement)!;
    const size = 84;
    const a = { x: c.x + c.w / 2 - size / 2, y: Math.min(c.y + c.h / 2, innerHeight - size) - size / 2, w: size, h: size };
    const big = h("div.fx-key", { style: { left: `${a.x}px`, top: `${a.y}px` } }, svg(I.key));
    layer().appendChild(big);
    icon.style.visibility = "hidden";
    await run(big, TURN, 380, "ease-in-out");
    big.remove();
    const flying = h("div.fx-key.open", null, svg(I.key));
    await fly(flying, a, b, 420, 90).finally(() => (icon.style.visibility = ""));
  } else await run(icon, TURN, 380, "ease-in-out");
  icon.getAnimations().forEach((x) => x.cancel());
  ring(b, "#5fbf6b");
  icon.animate([{ transform: "scale(1.5)" }, { transform: "none" }], { duration: 300, easing: POP });
}

// ---------- 5. la subida acaba en ✓ ----------

export async function transferDone(tab: number) {
  const el = tabOf(tab);
  const tile = tileOf(tab);
  const T = box(el);
  const I0 = box(tile);
  if (!fxOn() || !el || !tile || !T || !I0) return;
  const color = cssVar("--c");
  const mark = svg('<svg class="fx-check" aria-hidden="true"><circle r="0"/><path fill="none" stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5"/></svg>') as SVGSVGElement;
  const circle = mark.querySelector("circle")!;
  const path = mark.querySelector("path")!;
  const cx = I0.x - T.x + I0.w / 2;
  const cy = I0.y - T.y + I0.h / 2;
  const R = I0.w / 2 + 1;
  const y = T.h - 2;
  const x0 = 6;
  const x1 = T.w - 6;
  const from = [[x0, y], [x0 + (x1 - x0) * 0.35, y], [x1, y]];
  const to = [[cx - R * 0.45, cy + R * 0.03], [cx - R * 0.13, cy + R * 0.36], [cx + R * 0.47, cy - R * 0.36]];
  circle.setAttribute("cx", String(cx));
  circle.setAttribute("cy", String(cy));
  el.querySelector(".fx-check")?.remove();
  el.appendChild(mark);
  await new Promise<void>((done) => {
    const t0 = performance.now();
    const tick = (now: number) => {
      const u = Math.min(1, Math.max(0, (now - t0) / 380));
      const t = u < 0.5 ? 4 * u ** 3 : 1 - (-2 * u + 2) ** 3 / 2;
      path.setAttribute("d", "M" + to.map((p, i) => `${from[i][0] + (p[0] - from[i][0]) * t} ${from[i][1] + (p[1] - from[i][1]) * t}`).join("L"));
      path.setAttribute("stroke", t > 0.75 ? "#fff" : color);
      circle.setAttribute("r", String(R * Math.max(0, t - 0.6) / 0.4));
      tile.style.opacity = String(1 - t);
      if (u < 1 && mark.isConnected) requestAnimationFrame(tick);
      else done();
    };
    requestAnimationFrame(tick);
  });
  mark.style.transformOrigin = `${cx}px ${cy}px`;
  await run(mark, [{ transform: "scale(1)" }, { transform: "scale(1.25)" }, { transform: "scale(1)" }], 240, "ease-out");
  await sleep(1300);
  tile.style.opacity = "";
  await run(mark, [{ opacity: 1 }, { opacity: 0 }], 250);
  mark.remove();
}

// ---------- 6. el logo se deshace si se corta ----------

/** Logo pequeño que se dibuja despacio (conectando) o se deshace en rojo (se ha cortado). */
export function logoMark(kind: "draw" | "undo"): HTMLElement {
  const s = svg(logoDraw()) as SVGElement;
  if (kind === "undo") {
    s.classList.add("full");
    s.style.setProperty("--p", "1");
    setTimeout(() => {
      s.classList.add("fail");
      s.classList.remove("full");
    }, 250);
    setTimeout(() => s.style.setProperty("--p", "0.04"), 450);
  } else {
    s.classList.add("slow");
    setTimeout(() => s.style.setProperty("--p", "0.7"), 30);
  }
  return h("div.fx-mark", { "aria-hidden": "true" }, s);
}

/** Encima de la terminal un momento; después se quita y se puede seguir leyendo. */
export function dropScene(host: HTMLElement, reconnecting: boolean) {
  if (!fxOn() || !box(host)) return;
  host.querySelector(":scope > .fx-drop")?.remove();
  const el = h("div.fx-drop", { "aria-hidden": "true" }, logoMark("undo"), h("b", null, "Se ha cortado la conexión"), reconnecting ? h("span", null, "Reconectando…") : null);
  host.appendChild(el);
  (async () => {
    await run(el, [{ opacity: 0 }, { opacity: 1 }], 180);
    await sleep(1150);
    await run(el, [{ opacity: 1 }, { opacity: 0 }], 280);
    el.remove();
  })();
}
