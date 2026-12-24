// 2.5: la sesión se ha cortado. Una franja encima de ella, con la cuenta atrás:
// lo que había en pantalla se sigue viendo, apagado.
import { hhmm } from "./connstate";
import { h } from "./util";

export interface CutActions {
  /** «Probar ahora», «Reconectar»… */
  label?: string;
  onNow: () => void;
  onClose: () => void;
}

export class CutStrip {
  el: HTMLElement;
  private note = h("span.cut-note");
  private bar = h("i");
  private go: HTMLElement;

  constructor(title: string, a: CutActions) {
    this.go = h("button.go", { type: "button", onclick: () => a.onNow() }, a.label || "Probar ahora");
    this.el = h("div.cut-strip", { role: "alert" }, h("b", null, title), this.note,
      h("div.cut-btns", null, this.go, h("button", { type: "button", onclick: () => a.onClose() }, "Cerrar")), this.bar);
  }
  /** `part`: lo que queda de la espera (0 a 1); null: sin cuenta atrás; -1: probando. */
  say(note: string, part: number | null = null, label = "Probar ahora") {
    if (this.note.textContent !== note) this.note.textContent = note;
    if (this.go.textContent !== label) this.go.textContent = label;
    this.go.toggleAttribute("disabled", part === -1);
    this.bar.classList.toggle("busy", part === -1);
    this.bar.style.width = part === null ? "0" : part === -1 ? "" : `${Math.round(part * 1000) / 10}%`;
  }
}

export const cutTitle = (name: string, at: number) => `${name} se ha cortado a las ${hhmm(at)}`;
