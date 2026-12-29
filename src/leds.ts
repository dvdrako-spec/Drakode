// Pilotos: un hueco por equipo (hasta 8), los primeros encendidos según los conectados.
import { h } from "./util";

const MAX = 8;

export function ledsText(total: number, on: number): string {
  return `${total} ${total === 1 ? "equipo" : "equipos"}${on ? `, ${on} ${on === 1 ? "conectado" : "conectados"}` : ""}`;
}

/** `count`: el número al lado; «over» lo enseña solo cuando no caben todos los pilotos. */
export function leds(total: number, on: number, count: "always" | "over"): HTMLElement {
  const text = ledsText(total, on);
  return h("span.hm-leds", { role: "img", "aria-label": text, title: text },
    ...Array.from({ length: Math.min(MAX, total) }, (_, i) => h(`i${i < on ? ".on" : ""}`)),
    count === "always" || total > MAX ? h("small", null, String(total)) : null);
}
