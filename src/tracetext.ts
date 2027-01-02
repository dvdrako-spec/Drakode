// Lo que comparten las piezas de la pestaña «Trazas»: marcas, horas y cuentas.
import type { Finding, Verdict } from "./api";
import { h } from "./util";

export const VERDICT: Record<Verdict, [string, string, string]> = {
  ok: ["ok", "✓", "Bien"],
  neutro: ["unk", "–", "Sin fallos"],
  aviso: ["warn", "!", "Con avisos"],
  problema: ["bad", "✕", "Con problemas"],
  noConcluyente: ["unk", "?", "No concluyente"],
};
export const OUTCOME = { confirmado: VERDICT.problema, descartado: VERDICT.ok, duda: VERDICT.noConcluyente } as const;
export const SEEN = { ok: ["ok", "✓", "Bien"], bad: ["bad", "✕", "Mal"], unknown: ["unk", "?", "No se sabe"] } as const;

const two = (n: number) => String(n).padStart(2, "0");
export function clock(epoch: number): string {
  const d = new Date(epoch * 1000);
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}
export function span(secs: number): string {
  const s = Math.round(secs);
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}
export const dec = (n: number, d = 1) => n.toFixed(d).replace(".", ",");
export const count = (n: number, one: string, many: string) => `${n.toLocaleString("es-ES")} ${n === 1 ? one : many}`;
export const plain = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
export const mark = ([cls, sign, text]: readonly [string, string, string]) => h(`span.tz-mark.${cls}`, { role: "img", "aria-label": text, title: text }, sign);

/** La marca de un hallazgo: nunca va solo el color. */
export const findMark = (f: Finding): readonly [string, string, string] =>
  !f.conclusive ? VERDICT.noConcluyente : f.level === "problema" ? VERDICT.problema : f.level === "aviso" ? VERDICT.aviso : ["unk", "i", "Información"];
