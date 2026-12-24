// 2.5: «Avísame»: cuando termine lo que está corriendo en una terminal o cuando
// salga un texto. Aviso de Windows si no la tienes delante; si no, dentro.
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { api } from "./api";
import { app } from "./app";
import { toast } from "./ui";
import type { Tab } from "./tabs";

export type Watch = { kind: "end"; busy: boolean; t0: number } | { kind: "text"; text: string };

const ESC = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
/** Salida de la terminal sin colores ni órdenes. */
export const plain = (s: string) => s.replace(ESC, "").replace(/[\x00-\x08\x0b-\x1a]/g, "");
const fold = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/** Busca un texto en lo que va llegando, aunque venga partido en dos trozos. */
export class TextWatch {
  private tail = "";
  private want: string;
  constructor(text: string) {
    this.want = fold(text.trim());
  }
  /** La línea donde ha salido, o "". */
  feed(chunk: string): string {
    const all = this.tail + plain(chunk);
    const lines = all.split(/\r?\n|\r/);
    const hit = lines.find((l) => fold(l).includes(this.want));
    this.tail = lines[lines.length - 1].slice(-2000);
    if (hit !== undefined) this.tail = "";
    return hit?.trim() || "";
  }
}

export const lasted = (ms: number) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
};

/** Avisa: dentro de Drakode siempre y en Windows si no lo estás mirando. */
export async function tell(tab: Tab, title: string, body: string) {
  const seen = tab.group?.active === tab && document.hasFocus() && !document.hidden;
  toast(body ? `${title}\n${body}` : title, "info", 12_000, seen ? undefined : ["Ver", () => app.ws.activate(tab)]);
  if (seen) return;
  getCurrentWindow().requestUserAttention(UserAttentionType.Informational).catch(() => {});
  await api.notify(title, body, tab.key()).catch(() => {});
}

export function initNotify() {
  listen<string>("notify-open", (e) => {
    const t = app.ws.find(e.payload);
    if (t) app.ws.activate(t);
  }).catch(() => {});
}
