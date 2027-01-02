// Lo común de los paneles de la izquierda: título con su botón, el campo de
// buscar, los interruptores y lo que se dice cuando no hay nada.
import { I } from "./icons";
import { iconButton } from "./ui";
import { h, svg } from "./util";

/** El «+» con su nombre. `add` recibe dónde abrir su menú. */
function mas(tip: string, name: string, add: (x: number, y: number) => void): HTMLElement {
  const plus: HTMLElement = iconButton(I.plus, tip, null, () => {
    const r = plus.getBoundingClientRect();
    add(r.left, r.bottom + 4);
  }, `icon-btn.side-plus${name ? ".named" : ""}`);
  if (name) plus.append(h("span", null, name));
  return plus;
}
const campo = (input: HTMLInputElement, hint: string) =>
  h("div.filter-wrap", null, h("span.lupa", { "aria-hidden": "true" }, svg(I.search)), input, hint ? h("span.kbd-hint", { "aria-hidden": "true" }, hint) : null);

/** El campo y el «+» en una línea. `hint`: un atajo a la derecha del campo. */
export function sideHead(input: HTMLInputElement, tip: string, add: (x: number, y: number) => void, hint = "", extra: HTMLElement[] = [], name = ""): HTMLElement {
  return h("div.side-bar", null, campo(input, hint), ...extra, mas(tip, name, add));
}

/** Título del panel, con su botón a la derecha. */
export const secCabeza = (titulo: string, accion: HTMLElement | null) => h("div.sec-cabeza", null, h("h2", null, titulo), accion);
export const secMas = mas;
export const secBoton = (icon: string, name: string, tip: string, run: () => void): HTMLElement => {
  const b = iconButton(icon, tip, null, run, "icon-btn.side-plus.named");
  b.setAttribute("aria-label", name);
  b.append(h("span", null, name));
  return b;
};
export const secBusca = (input: HTMLInputElement) => h("div.sec-busca", null, campo(input, ""));
export const nada = (titulo: string, texto: string, ...mas: HTMLElement[]) => h("div.sec-nada", null, h("strong", null, titulo), h("p", null, texto), ...mas);

/** Encendido o apagado. Quien lo usa lo repinta cuando de verdad ha cambiado. */
export function interruptor(label: string, on: boolean, run: () => void, texto = on ? "Encendido" : "Apagado"): HTMLElement {
  return h("button.interruptor", { type: "button", role: "switch", "aria-checked": String(on), "aria-label": label, onclick: run }, h("span", null, texto), h("i", { "aria-hidden": "true" }));
}

/** Botones de texto debajo del campo. Con el ratón no le quitan el teclado. */
export function chip(label: string, on: boolean, run: () => void, tip = ""): HTMLElement {
  return h("button.side-chip", { type: "button", "aria-pressed": String(on), "data-tip": tip || undefined, onmousedown: (e: MouseEvent) => e.preventDefault(), onclick: run }, label);
}
