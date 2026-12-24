// 2.5: lo que rodea al escritorio remoto: el sonido, la barra de los archivos
// copiados en el servidor y copiar texto de la pantalla.
import { api } from "./api";
import { writeClip } from "./clip";
import { I } from "./icons";
import { closeX, modal, toast } from "./ui";
import { clear, errMsg, fmtSize, h, svg } from "./util";

/** Toca lo que manda el servidor: trozos de PCM uno detrás de otro. */
export class RdpSound {
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private next = 0;
  muted = false;

  play(buf: ArrayBuffer) {
    if (buf.byteLength <= 8 || this.muted) return;
    const v = new DataView(buf);
    const rate = v.getUint32(0, true), ch = v.getUint32(4, true);
    const n = Math.floor((buf.byteLength - 8) / 2 / ch);
    if (!n) return;
    if (!this.ctx) {
      this.ctx = new AudioContext({ latencyHint: "playback" });
      this.gain = this.ctx.createGain();
      this.gain.connect(this.ctx.destination);
    }
    const ctx = this.ctx;
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    const b = ctx.createBuffer(ch, n, rate);
    for (let c = 0; c < ch; c++) {
      const d = b.getChannelData(c);
      for (let i = 0; i < n; i++) d[i] = v.getInt16(8 + (i * ch + c) * 2, true) / 32768;
    }
    // Un poco de colchón para que un tirón de la red no se oiga; si se acumula
    // más de un segundo, se salta: es mejor perder un trozo que ir con retraso.
    if (this.next < ctx.currentTime) this.next = ctx.currentTime + 0.12;
    if (this.next > ctx.currentTime + 1) return;
    const s = ctx.createBufferSource();
    s.buffer = b;
    s.connect(this.gain!);
    s.start(this.next);
    this.next += b.duration;
  }
  mute(on: boolean) {
    this.muted = on;
    if (this.gain) this.gain.gain.value = on ? 0 : 1;
  }
  stop() {
    this.ctx?.close().catch(() => {});
    this.ctx = this.gain = null;
    this.next = 0;
  }
}

interface Files { count: number; files: number; total: number; names: string[] }
interface Fetched { done?: number; total?: number; name?: string; end?: boolean; stopped?: boolean; error?: string; dir?: string; paths?: string[] }

/** «2 archivos copiados en el servidor · Traer a este PC», abajo y sin tapar. */
export class FilesBar {
  private el = h("div.rdp-files", { role: "status", hidden: true });
  private text = h("span.grow");
  private acts = h("span.rdp-files-acts");
  private line = h("i");
  private timer = 0;
  private busy = false;

  constructor(host: HTMLElement, private get: (stop: boolean) => Promise<void>) {
    this.el.append(svg(I.download), this.text, this.acts, this.line);
    host.append(this.el);
  }
  private show(text: string, part: number, ...acts: HTMLElement[]) {
    clearTimeout(this.timer);
    if (this.text.textContent !== text) this.text.textContent = text;
    clear(this.acts);
    this.acts.append(...acts);
    this.line.style.width = `${Math.round(part * 100)}%`;
    this.el.hidden = false;
  }
  hide() {
    clearTimeout(this.timer);
    this.el.hidden = true;
    this.busy = false;
  }
  private close = () => closeX(() => this.hide(), "Quitar este aviso");
  private btn = (label: string, run: () => void) => h("button.btn.small", { type: "button", onclick: run }, label);

  offered(f: Files) {
    if (this.busy) return;
    if (!f.count) return this.hide();
    const what = f.count === 1 ? `«${f.names[0]}»` : `${f.count} elementos`;
    this.show(`${what} ${f.count === 1 ? "copiado" : "copiados"} en el servidor${f.total ? ` · ${fmtSize(f.total)}` : ""}`, 0,
      this.btn("Traer a este PC", () => {
        this.busy = true;
        this.show("Trayendo…", 0);
        this.get(false).catch((e) => { this.hide(); toast(errMsg(e), "error"); });
      }), this.close());
    this.timer = window.setTimeout(() => this.hide(), 20_000);
  }
  progress(f: Fetched) {
    if (f.end) {
      this.busy = false;
      const paths = f.paths || [];
      this.show(`${paths.length === 1 ? "Traído" : `${paths.length} traídos`}: ya ${paths.length === 1 ? "lo puedes" : "los puedes"} pegar aquí con Ctrl+V`, 0,
        ...(paths[0] ? [this.btn("Ver en su carpeta", () => import("@tauri-apps/plugin-opener").then((o) => o.revealItemInDir(paths[0])).catch((e) => toast(errMsg(e), "error")))] : []), this.close());
      this.timer = window.setTimeout(() => this.hide(), 15_000);
    } else if (f.error !== undefined) {
      this.hide();
      if (f.error) toast(`No se han podido traer los archivos: ${f.error}`, "error", 7000);
    } else {
      this.busy = true;
      this.show(`Trayendo ${f.name} · ${fmtSize(f.done || 0)}${f.total ? ` de ${fmtSize(f.total)}` : ""}`, f.total ? (f.done || 0) / f.total : 0,
        this.btn("Parar", () => this.get(true).catch(() => this.hide())));
    }
  }
}

/** Marca con el ratón un trozo del escritorio y copia el texto que se lee en él. */
export function pickText(host: HTMLElement, canvas: HTMLCanvasElement, done: () => void) {
  const box = h("div.rdp-pick-box", { hidden: true });
  const veil = h("div.rdp-pick", { tabindex: "0", role: "application", "aria-label": "Marca el texto con el ratón. Esc para salir." },
    h("div.rdp-pick-tip", null, "Marca el texto que quieres copiar · Esc para salir"), box);
  let from: { x: number; y: number } | null = null;
  const end = () => { veil.remove(); done(); };
  const at = (e: PointerEvent) => {
    const r = veil.getBoundingClientRect();
    return { x: Math.max(0, Math.min(r.width, e.clientX - r.left)), y: Math.max(0, Math.min(r.height, e.clientY - r.top)) };
  };
  const rect = (a: { x: number; y: number }, b: { x: number; y: number }) => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) });
  veil.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") { e.preventDefault(); end(); }
  });
  veil.addEventListener("pointerdown", (e) => {
    if (e.button) return end();
    veil.setPointerCapture(e.pointerId);
    from = at(e);
    e.preventDefault();
  });
  veil.addEventListener("pointermove", (e) => {
    if (!from) return;
    const r = rect(from, at(e));
    Object.assign(box.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` });
    box.hidden = false;
  });
  veil.addEventListener("pointerup", async (e) => {
    if (!from) return;
    const r = rect(from, at(e));
    from = null;
    if (r.w < 8 || r.h < 6) { box.hidden = true; return; }
    const v = veil.getBoundingClientRect(), c = canvas.getBoundingClientRect();
    const k = canvas.width / c.width;
    const x = Math.max(0, Math.round((v.left + r.x - c.left) * k)), y = Math.max(0, Math.round((v.top + r.y - c.top) * k));
    const w = Math.min(canvas.width - x, Math.round(r.w * k)), hh = Math.min(canvas.height - y, Math.round(r.h * k));
    end();
    if (w > 0 && hh > 0) await readText(canvas, x, y, w, hh);
  });
  host.append(veil);
  veil.focus();
}

async function readText(canvas: HTMLCanvasElement, x: number, y: number, w: number, hh: number) {
  // La letra de pantalla es pequeña para el lector: se le da ampliada y con margen.
  const k = Math.max(1, Math.min(3, 2400 / Math.max(w, hh)));
  const pad = 16;
  const c = document.createElement("canvas");
  c.width = Math.round(w * k) + pad * 2;
  c.height = Math.round(hh * k) + pad * 2;
  const g = c.getContext("2d")!;
  const p = canvas.getContext("2d")!.getImageData(x, y, 1, 1).data;
  g.fillStyle = `rgb(${p[0]},${p[1]},${p[2]})`;
  g.fillRect(0, 0, c.width, c.height);
  g.imageSmoothingQuality = "high";
  g.drawImage(canvas, x, y, w, hh, pad, pad, c.width - pad * 2, c.height - pad * 2);
  let text = "";
  try {
    text = (await api.ocrRead(g.getImageData(0, 0, c.width, c.height))).trim();
  } catch (e) {
    return toast(errMsg(e), "error", 9000);
  }
  if (!text) return toast("No se ha encontrado texto en ese trozo", "info", 4000);
  await writeClip(text);
  const area = h("textarea.field.mono", { rows: String(Math.min(14, Math.max(3, text.split("\n").length + 1))), spellcheck: "false", "aria-label": "Texto leído", style: { width: "100%", resize: "vertical" } }) as HTMLTextAreaElement;
  area.value = text;
  const close = modal(h("div.dialog", null, h("h2", null, "Texto copiado"),
    h("p.meta", null, "Ya está en el portapapeles. Lo lee Windows: repasa los ceros y las oes, sobre todo en contraseñas y números de serie."), area,
    h("div.buttons", null, h("span.grow"),
      h("button.btn", { onclick: async () => { await writeClip(area.value); close(); } }, "Copiar con mis cambios"),
      h("button.btn.primary", { onclick: () => close() }, "Listo"))), () => close());
}
