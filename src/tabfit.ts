// 2.7: las pestañas se encogen para caber todas en la barra. Primero se
// acortan los nombres («MX-ONE - Hospital Norte» → «MX-ONE Hospital») y, si no
// basta, se recortan las más anchas; las cortas y la activa se quedan enteras.

/** Por debajo de esto no se lee nada: se pasa a desplazar la barra, como antes. */
export const TAB_MIN = 76;

/** Un nombre más corto que sigue diciendo qué equipo es y de quién. */
function short(name: string): string {
  const at = /^([^\s@]+)@[^\s@]+$/.exec(name);
  if (at) return at[1];
  const m = /^(.+?)\s+[-–—·]\s+(\S+)/.exec(name);
  return m ? `${m[1]} ${m[2]}` : name;
}

/** Los nombres cortos de una barra. Si dos quedarían iguales, esos van enteros. */
export function shortNames(names: string[]): string[] {
  const out = names.map(short);
  const count = new Map<string, number>();
  for (const s of out) count.set(s, (count.get(s) || 0) + 1);
  return out.map((s, i) => (count.get(s)! > 1 ? names[i] : s));
}

/** Ancho máximo por pestaña para que la suma quepa en `room` (null: ya caben). */
export function capFor(widths: number[], room: number): number | null {
  let left = room;
  const w = [...widths].sort((a, b) => a - b);
  if (w.reduce((a, b) => a + b, 0) <= room) return null;
  for (let i = 0; i < w.length; i++) {
    const each = left / (w.length - i);
    if (w[i] > each) return Math.max(TAB_MIN, Math.floor(each));
    left -= w[i];
  }
  return null;
}

/**
 * Pinta el nombre de una sesión con el equipo delante y el cliente en gris. El
 * separador sigue en el texto (sin sitio), para leerlo y copiarlo entero.
 */
export function paintName(el: HTMLElement, text: string, full = text) {
  const who = /^(.+?)\s+[-–—]\s+\S/.exec(full)?.[1];
  const m = who && text.startsWith(who) ? /^(\s+(?:[-–—·]\s+)?)(.+)$/.exec(text.slice(who.length)) : null;
  if (!who || !m) return void (el.textContent = text);
  const part = (tag: string, t: string) => Object.assign(document.createElement(tag), { textContent: t });
  el.replaceChildren(part("b", who), part("s", m[1]), part("i", m[2]));
}

function naming(bar: HTMLElement, which: "full" | "short") {
  for (const n of bar.querySelectorAll<HTMLElement>(".tname[data-short]")) {
    const text = n.dataset[which]!;
    if (n.textContent !== text) n.classList.contains("two") ? paintName(n, text, n.dataset.full) : (n.textContent = text);
  }
}

const over = (bar: HTMLElement) => bar.scrollWidth - bar.clientWidth;

/**
 * Ajusta una barra a su sitio, midiendo siempre desde los nombres enteros. Si en
 * la de título no caben, lo primero que se quita es «usuario@ip» de la sesión
 * (sigue al pasar el ratón por su pestaña).
 */
export function fitTabs(bar: HTMLElement) {
  if (!bar.isConnected) return;
  const title = bar.closest(".titlebar");
  const bars = title ? [...title.querySelectorAll<HTMLElement>(".tabbar")] : [bar];
  const at = bars.map((b) => b.scrollLeft);
  title?.classList.remove("crowded");
  for (const b of bars) {
    b.classList.remove("tight");
    naming(b, "full");
  }
  if (bars.some((b) => over(b) > 1)) title?.classList.add("crowded");
  for (const b of bars) if (over(b) > 1) naming(b, "short");
  // Primero se miden todas y luego se recortan: comparten el sitio.
  const caps = bars.map((b) => {
    const extra = over(b);
    if (extra <= 1) return null;
    const widths = [...b.querySelectorAll<HTMLElement>(".tab:not(.active)")].map((t) => t.getBoundingClientRect().width);
    return capFor(widths, widths.reduce((x, y) => x + y, 0) - extra);
  });
  bars.forEach((b, i) => {
    if (caps[i] !== null) {
      b.style.setProperty("--tab-cap", `${caps[i]}px`);
      b.classList.add("tight");
    }
    if (b.scrollLeft !== at[i]) b.scrollLeft = at[i];
    // Si ha cambiado el sitio, la activa no se puede quedar fuera.
    const w = String(b.clientWidth);
    if (b.dataset.w !== w) b.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    b.dataset.w = w;
  });
}
