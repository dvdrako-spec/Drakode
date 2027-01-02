// Lo de arriba de cada panel de la izquierda: el campo de buscar y el «+», en una línea.
import { I } from "./icons";
import { iconButton } from "./ui";
import { h, svg } from "./util";

/** `hint`: un atajo a la derecha del campo. `add` recibe dónde abrir su menú. */
export function sideHead(input: HTMLInputElement, tip: string, add: (x: number, y: number) => void, hint = "", extra: HTMLElement[] = [], name = ""): HTMLElement {
  const plus: HTMLElement = iconButton(I.plus, tip, null, () => {
    const r = plus.getBoundingClientRect();
    add(r.left, r.bottom + 4);
  }, `icon-btn.side-plus${name ? ".named" : ""}`);
  if (name) plus.append(h("span", null, name));
  return h("div.side-bar", null,
    h("div.filter-wrap", null, h("span.lupa", { "aria-hidden": "true" }, svg(I.search)), input, hint ? h("span.kbd-hint", { "aria-hidden": "true" }, hint) : null),
    ...extra, plus);
}

/** Botones de texto debajo del campo. Con el ratón no le quitan el teclado. */
export function chip(label: string, on: boolean, run: () => void, tip = ""): HTMLElement {
  return h("button.side-chip", { type: "button", "aria-pressed": String(on), "data-tip": tip || undefined, onmousedown: (e: MouseEvent) => e.preventDefault(), onclick: run }, label);
}
