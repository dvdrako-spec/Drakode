// Trazas: escuchar una llamada. Rust saca el audio de la captura (audio.rs) y
// aquí se dibuja la onda de cada lado y se toca con el audio de la ventana.
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api, SoundInfo } from "./api";
import { I } from "./icons";
import { toast } from "./ui";
import { clear, errMsg, h, svg } from "./util";

const SIDES = ["Llamante", "Llamado"];
/** Cabecera del WAV que hace audio.rs. */
const HEAD = 44;
const time = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

export class SoundPanel {
  el = h("section.tz-sound", { "aria-label": "Audio de la llamada" });
  private ctx: AudioContext | null = null;
  private buf: AudioBuffer | null = null;
  private src: AudioBufferSourceNode | null = null;
  private gains: GainNode[] = [];
  private on = [true, true];
  private info: SoundInfo | null = null;
  private waves: HTMLCanvasElement[] = [];
  private cursor = h("i.tz-cursor");
  private play = h("button.btn.small.primary", { type: "button", onclick: () => this.toggle() }) as HTMLButtonElement;
  private clock = h("span.tz-clock");
  private track = h("div.tz-track", { role: "slider", tabindex: "0", "aria-label": "Momento de la llamada", "aria-valuemin": "0" });
  private at = 0;
  /** Reloj del audio cuando estaba en el segundo cero. */
  private zero = 0;
  private frame = 0;
  private closed = false;
  private resize = new ResizeObserver(() => this.draw());

  constructor(private trace: number, private index: number, private job: number, private onclose: () => void, private from = 0) {
    this.el.append(h("div.tz-sound-head", null, h("span.meta.grow", { role: "status" }, "Sacando el audio de la captura…"), this.closer()));
    this.track.addEventListener("pointerdown", (e) => {
      this.track.setPointerCapture(e.pointerId);
      this.point(e);
    });
    this.track.addEventListener("pointermove", (e) => { if (this.track.hasPointerCapture(e.pointerId)) this.point(e); });
    this.el.addEventListener("keydown", (e) => {
      const step = e.key === "ArrowRight" ? 5 : e.key === "ArrowLeft" ? -5 : 0;
      if (e.target !== this.track || (!step && e.key !== " ")) return;
      e.preventDefault();
      if (step) this.seek(this.now() + step);
      else this.toggle();
    });
    this.load();
  }

  private closer = () => h("button.btn.small", { type: "button", "aria-label": "Cerrar el audio", onclick: this.onclose }, "Cerrar");

  private async load() {
    try {
      const raw = await api.traceSound(this.trace, this.index, this.job);
      if (this.closed) return;
      const n = new DataView(raw).getUint32(0, true);
      this.info = JSON.parse(new TextDecoder().decode(new Uint8Array(raw, 4, n))) as SoundInfo;
      const pcm = new DataView(raw, 4 + n + HEAD);
      const len = Math.floor(pcm.byteLength / 4);
      if (len) {
        this.ctx = new AudioContext();
        this.buf = this.ctx.createBuffer(2, len, this.info.rate);
        for (const c of [0, 1]) {
          const to = this.buf.getChannelData(c);
          for (let i = 0; i < len; i++) to[i] = pcm.getInt16(i * 4 + c * 2, true) / 32768;
        }
        // Cada lado, con su volumen; los dos suenan en los dos oídos.
        this.gains = SIDES.map(() => {
          const g = this.ctx!.createGain();
          g.connect(this.ctx!.destination);
          return g;
        });
      }
      this.paint();
    } catch (e) {
      if (!this.closed) this.say(errMsg(e));
    }
  }

  private say(text: string) {
    clear(this.el);
    this.el.append(h("div.tz-sound-head", null, h("span.grow", { role: "alert" }, text), this.closer()));
  }

  private paint() {
    const { gaps, missing, limited } = this.info!;
    const other = missing.length ? `Hay audio en ${missing.join(", ")}, que Drakode no puede reproducir.` : "";
    if (!this.buf) return this.say(other || "No hay audio que se pueda escuchar en esta llamada.");
    const lost = [true, false].map((who) => gaps.filter((g) => g.caller === who).reduce((n, g) => n + g.packets, 0));
    const data = [0, 1].map((c) => this.buf!.getChannelData(c));
    const lanes = SIDES.map((name, c) => {
      const cv = h("canvas", { "aria-hidden": "true" }) as HTMLCanvasElement;
      this.waves.push(cv);
      const mute = h("button.tz-mute", { type: "button", "aria-pressed": "true", title: `Oír o callar al ${name.toLowerCase()}`, onclick: () => {
        this.on[c] = !this.on[c];
        mute.setAttribute("aria-pressed", String(this.on[c]));
        this.gains[c].gain.value = this.on[c] ? 1 : 0;
        this.draw();
      } }, h("b", null, name), h("small", null, !data[c].some((v) => Math.abs(v) > 0.003) ? "Sin sonido" : lost[c] ? `Faltan ${lost[c]} paquetes` : "Sin huecos"));
      return { cv, mute };
    });
    this.track.append(...lanes.map((l) => l.cv), this.cursor);
    this.track.setAttribute("aria-valuemax", String(Math.round(this.buf.duration)));
    clear(this.el);
    this.el.append(
      h("div.tz-sound-head", null, this.play, this.clock, h("span.grow"),
        h("button.btn.small", { type: "button", onclick: () => this.save() }, svg(I.download), "Guardar WAV"), this.closer()),
      h("div.tz-lanes", null, h("div.tz-mutes", null, ...lanes.map((l) => l.mute)), this.track),
      ...["Suena lo que pasó por el punto de captura." + (gaps.length ? " En rojo, los trozos que faltan." : ""), other, limited ? "Solo se pueden escuchar los primeros 30 minutos." : ""].filter(Boolean).map((t) => h("p.meta", null, t)));
    this.label();
    this.resize.observe(this.track);
    this.go(this.from);
  }

  private draw() {
    if (!this.buf) return;
    const css = getComputedStyle(this.el);
    const ink = (v: string) => css.getPropertyValue(v).trim();
    this.waves.forEach((cv, c) => {
      const w = Math.round(cv.clientWidth * devicePixelRatio), tall = Math.round(cv.clientHeight * devicePixelRatio);
      const g = cv.getContext("2d");
      if (!w || !tall || !g) return;
      cv.width = w;
      cv.height = tall;
      const total = this.buf!.duration;
      g.fillStyle = ink("--danger");
      g.globalAlpha = 0.3;
      for (const p of this.info!.gaps) if (p.caller === (c === 0)) g.fillRect((p.from / total) * w, 0, Math.max(((p.to - p.from) / total) * w, devicePixelRatio), tall);
      g.globalAlpha = this.on[c] ? 1 : 0.35;
      g.fillStyle = ink(c ? "--ok" : "--accent");
      const d = this.buf!.getChannelData(c);
      for (let x = 0; x < w; x++) {
        let top = 0;
        const end = Math.floor(((x + 1) * d.length) / w);
        for (let i = Math.floor((x * d.length) / w); i < end; i++) top = Math.max(top, Math.abs(d[i]));
        const y = Math.max(top * tall, devicePixelRatio);
        g.fillRect(x, (tall - y) / 2, 1, y);
      }
    });
  }

  private now = () => (this.src && this.ctx ? Math.min(this.ctx.currentTime - this.zero, this.buf!.duration) : this.at);

  private label() {
    clear(this.play);
    this.play.append(svg(this.src ? I.pause : I.play), this.src ? "Pausa" : "Escuchar");
  }

  private move = () => {
    cancelAnimationFrame(this.frame);
    if (!this.buf || this.closed) return;
    const t = this.now();
    this.cursor.style.left = `${(t / this.buf.duration) * 100}%`;
    this.clock.textContent = `${time(t)} / ${time(this.buf.duration)}`;
    this.track.setAttribute("aria-valuenow", String(Math.round(t)));
    this.track.setAttribute("aria-valuetext", time(t));
    if (this.src) this.frame = requestAnimationFrame(this.move);
  };

  private async start() {
    if (!this.ctx || !this.buf) return;
    await this.ctx.resume();
    if (this.closed || this.src) return;
    if (this.at >= this.buf.duration - 0.05) this.at = 0;
    const s = this.ctx.createBufferSource();
    s.buffer = this.buf;
    const split = this.ctx.createChannelSplitter(2);
    s.connect(split);
    this.gains.forEach((g, c) => split.connect(g, c));
    s.onended = () => {
      if (this.src !== s) return;
      this.src = null;
      this.at = 0;
      this.label();
      this.move();
    };
    s.start(0, this.at);
    this.zero = this.ctx.currentTime - this.at;
    this.src = s;
    this.label();
    this.move();
  }

  private stop() {
    const s = this.src;
    if (!s) return;
    this.at = this.now();
    this.src = null;
    s.stop();
    this.label();
  }

  private toggle() {
    if (this.src) this.stop();
    else this.start().catch((e) => toast(`No se puede reproducir: ${errMsg(e)}`, "error"));
  }

  private seek(t: number) {
    if (!this.buf) return;
    const was = !!this.src;
    this.stop();
    this.at = Math.min(Math.max(t, 0), this.buf.duration);
    this.move();
    if (was) this.toggle();
  }

  /** Va a un segundo de la llamada, contado desde su primer mensaje. */
  go(from: number) {
    this.from = from;
    if (this.info) this.seek(from ? from - this.info.start : 0);
  }

  get call() {
    return this.index;
  }

  private point(e: PointerEvent) {
    const r = this.track.getBoundingClientRect();
    if (this.buf && r.width) this.seek(((e.clientX - r.left) / r.width) * this.buf.duration);
  }

  private async save() {
    const path = await saveDialog({ title: "Guardar el audio", defaultPath: "llamada.wav", filters: [{ name: "Audio WAV", extensions: ["wav"] }] });
    if (!path) return;
    try {
      await api.traceSoundSave(this.trace, this.index, path);
      toast("Audio guardado: el llamante, a la izquierda, y el llamado, a la derecha");
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  dispose() {
    this.stop();
    this.closed = true;
    cancelAnimationFrame(this.frame);
    this.resize.disconnect();
    if (!this.info) api.traceCancel(this.job).catch(() => {});
    this.ctx?.close().catch(() => {});
    this.ctx = this.buf = null;
    this.el.remove();
  }
}
