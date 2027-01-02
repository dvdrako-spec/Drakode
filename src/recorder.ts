// 1.7: grabar una sesión de terminal y reproducirla después.
// Formato asciicast v2 (el de asciinema): una línea de cabecera y luego
// [segundos, "o", texto] por cada trozo de salida. Solo se graba lo que se VE
// (la salida): lo que se teclea no, así una contraseña escrita nunca queda.
// Al guardar se pide el número de incidencia o el proyecto, que va en el
// nombre del archivo: Documentos\Drakode\grabaciones\CLIENTE\INC_equipo_fecha.cast
import { MONO } from "./fuentes";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { api, Conn } from "./api";
import { app } from "./app";
import { I } from "./icons";
import { settings } from "./settings";
import { iconButton, prompt, toast } from "./ui";
import { basename, errMsg, h, joinLocal } from "./util";
import { CustomTab } from "./workspace";

type Ev = [number, "o" | "r", string];

export class Recording {
  private t0 = performance.now();
  events: Ev[] = [];
  started = new Date();
  constructor(public cols: number, public rows: number, public title: string) {}
  private at() {
    return Math.round(performance.now() - this.t0) / 1000;
  }
  output(text: string) {
    if (text) this.events.push([this.at(), "o", text]);
  }
  resize(cols: number, rows: number) {
    this.events.push([this.at(), "r", `${cols}x${rows}`]);
  }
  toCast(): string {
    const head = { version: 2, width: this.cols, height: this.rows, timestamp: Math.floor(this.started.getTime() / 1000), title: this.title, env: { TERM: "xterm-256color" } };
    return [JSON.stringify(head), ...this.events.map((e) => JSON.stringify(e))].join("\n") + "\n";
  }
}

function stamp(d: Date) {
  const p = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

const safe = (s: string) => s.replace(/[\\/:*?"<>|]+/g, "_").trim();

export async function recordingsDir(): Promise<string> {
  return joinLocal(joinLocal(await api.documentsDir(), "Drakode"), "grabaciones");
}

/** Guarda la grabación pidiendo nº de incidencia o proyecto. */
export async function saveRecording(r: Recording, conn: Conn | null, closing: boolean) {
  if (!r.events.length) {
    toast("La grabación estaba vacía: no se guarda");
    return;
  }
  let inc = await prompt("Guardar la grabación", "Número de incidencia o proyecto (va en el nombre del archivo)", "", { okLabel: "Guardar" });
  if (inc === null) {
    if (closing) inc = "sin-incidencia";
    else {
      const again = await prompt("¿Descartar la grabación?", "Si cancelas otra vez, la grabación se pierde. Escribe la incidencia para guardarla.", "", { okLabel: "Guardar" });
      if (again === null) return toast("Grabación descartada");
      inc = again;
    }
  }
  const client = safe((conn?.group || "").split("/")[0] || "Sin cliente");
  const dir = joinLocal(await recordingsDir(), client);
  await api.createDir(dir).catch(() => {});
  const name = `${safe(inc.trim() || "sin-incidencia")}_${safe(r.title)}_${stamp(r.started)}.cast`;
  const path = joinLocal(dir, name);
  try {
    await api.writeText(path, r.toCast(), "utf-8", "LF");
    toast(`Grabación guardada: ${name}`, "info", 6000, ["Reproducir", () => openRecording(path)]);
  } catch (e) {
    toast(errMsg(e), "error");
  }
}

// ---------- reproductor ----------

class PlayerTab extends CustomTab {
  type = "panel" as const;
  /** Una grabación es un archivo de este PC. */
  local = true;
  el: HTMLElement;
  private term: Terminal;
  private fit = new FitAddon();
  private host: HTMLElement;
  private events: Ev[] = [];
  private i = 0;
  private pos = 0;
  private playing = false;
  private speed = 1;
  private timer = 0;
  private last = 0;
  private bar: HTMLInputElement;
  private time: HTMLElement;
  private playBtn: HTMLElement;
  private speedBtn: HTMLElement;
  private duration = 0;

  constructor(public path: string, text: string) {
    super();
    const lines = text.split("\n").filter((l) => l.trim());
    let head: { width?: number; height?: number } = {};
    try {
      head = JSON.parse(lines[0] || "{}");
    } catch {}
    for (const l of lines.slice(1)) {
      try {
        const e = JSON.parse(l);
        if (Array.isArray(e) && typeof e[0] === "number" && (e[1] === "o" || e[1] === "r")) this.events.push(e as Ev);
      } catch {}
    }
    this.duration = this.events.length ? this.events[this.events.length - 1][0] : 0;
    const st = getComputedStyle(document.documentElement);
    const css = (v: string) => st.getPropertyValue(v).trim();
    this.term = new Terminal({
      cols: head.width || 120,
      rows: head.height || 32,
      fontFamily: MONO,
      fontSize: settings.termFontSize || 15,
      lineHeight: 1.2,
      disableStdin: true,
      scrollback: 20000,
      theme: { background: css("--sesion"), foreground: css("--term-texto") },
    });
    this.term.loadAddon(this.fit);
    this.host = h("div.term-host");
    this.bar = h("input.player-bar", { type: "range", min: "0", max: String(Math.max(1, Math.round(this.duration * 10))), value: "0", "aria-label": "Posición" }) as HTMLInputElement;
    this.bar.addEventListener("input", () => this.seek(Number(this.bar.value) / 10));
    this.time = h("span.player-time.mono");
    this.playBtn = iconButton(I.run, "Reproducir / pausa (espacio)", null, () => this.toggle(), "icon-btn");
    this.speedBtn = h("button.btn.small", { onclick: () => this.cycleSpeed(), "data-tip": "Velocidad" }, "1×");
    this.el = h("div.term-tab.player", { tabindex: "0" },
      h("div.term-bar.player-ctl", null,
        this.playBtn,
        iconButton(I.refresh, "Desde el principio", null, () => { this.seek(0); this.play(); }, "icon-btn"),
        this.speedBtn, this.bar, this.time,
        h("span.muted.player-name", null, basename(path))),
      this.host);
    this.el.addEventListener("keydown", (e) => {
      if (e.key === " ") { e.preventDefault(); this.toggle(); }
    });
    this.term.open(this.host);
    this.paintTime();
  }

  title() {
    return `▶ ${basename(this.path).replace(/\.cast$/i, "")}`;
  }
  icon() {
    return I.terminal;
  }
  key() {
    return `cast:${this.path}`;
  }

  onShow() {
    requestAnimationFrame(() => {
      try { this.fit.fit(); } catch {}
      this.el.focus();
      if (!this.playing && this.i === 0) this.play();
    });
  }

  private fmt(s: number) {
    const m = Math.floor(s / 60);
    return `${m}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  }
  private paintTime() {
    this.time.textContent = `${this.fmt(this.pos)} / ${this.fmt(this.duration)}`;
    this.bar.value = String(Math.round(this.pos * 10));
  }

  private cycleSpeed() {
    const list = [1, 2, 4, 8];
    this.speed = list[(list.indexOf(this.speed) + 1) % list.length];
    this.speedBtn.textContent = `${this.speed}×`;
  }

  toggle() {
    this.playing ? this.pause() : this.play();
  }

  play() {
    if (this.i >= this.events.length) this.seek(0);
    this.playing = true;
    this.playBtn.classList.add("on");
    this.last = performance.now();
    clearInterval(this.timer);
    this.timer = window.setInterval(() => this.tick(), 30);
  }

  pause() {
    this.playing = false;
    this.playBtn.classList.remove("on");
    clearInterval(this.timer);
  }

  private apply(e: Ev) {
    if (e[1] === "o") this.term.write(e[2]);
  }

  private tick() {
    const now = performance.now();
    // Las pausas largas (alguien pensando) se acortan a 2 s.
    const step = ((now - this.last) / 1000) * this.speed;
    this.last = now;
    const next = this.events[this.i];
    if (next && next[0] - this.pos > 2) this.pos = next[0] - 2;
    this.pos += step;
    while (this.i < this.events.length && this.events[this.i][0] <= this.pos) this.apply(this.events[this.i++]);
    if (this.i >= this.events.length) {
      this.pos = this.duration;
      this.pause();
    }
    this.paintTime();
  }

  private seek(t: number) {
    this.term.reset();
    this.i = 0;
    this.pos = t;
    let chunk = "";
    while (this.i < this.events.length && this.events[this.i][0] <= t) {
      const e = this.events[this.i++];
      if (e[1] === "o") chunk += e[2];
    }
    this.term.write(chunk);
    this.paintTime();
  }

  dispose() {
    clearInterval(this.timer);
    this.term.dispose();
  }
}

export async function openRecording(path: string) {
  const existing = app.ws.find(`cast:${path}`);
  if (existing) {
    app.ws.activate(existing);
    return existing;
  }
  try {
    const doc = await api.readText(path);
    const t = new PlayerTab(path, doc.text);
    app.ws.addTab(t);
    return t;
  } catch (e) {
    toast(errMsg(e), "error");
    return null;
  }
}

/** Menú ⋯ › Reproducir una grabación… */
export async function pickRecording() {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const dir = await recordingsDir();
  await api.createDir(dir).catch(() => {});
  const p = await open({ title: "Reproducir una grabación", defaultPath: dir, filters: [{ name: "Grabación de terminal", extensions: ["cast"] }] });
  if (typeof p === "string") await openRecording(p);
}
