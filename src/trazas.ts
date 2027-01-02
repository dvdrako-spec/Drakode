// Trazas: qué falla en las llamadas de una captura SIP/RTP, con qué pruebas y
// qué revisar. El análisis es de Rust (trazas/); aquí solo se enseña. Lo que
// viene de la captura se pinta siempre como texto, nunca como HTML.
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api, CallDetail, Finding, FlowMessage, TraceOpened, TraceProgress } from "./api";
import { app } from "./app";
import { writeClip } from "./clip";
import type { Group } from "./group";
import { I } from "./icons";
import type { Probed } from "./traceprobe";
import { audioBands, flowRows, lead } from "./traceflow";
import type { FramesPane } from "./traceframes";
import { CallList } from "./tracelist";
import type { SoundPanel } from "./tracesound";
import { clock, count, dec, findMark, mark, OUTCOME, SEEN, span, VERDICT } from "./tracetext";
import "./trazas.css";
import { toast } from "./ui";
import { basename, clear, errCode, errMsg, h, isWin, svg } from "./util";
import { CustomTab, StatusItem } from "./workspace";

/** Lo que se pega en la barra de filtros de Wireshark. */
async function copyFilter(text: string) {
  if (await writeClip(text)) toast("Filtro copiado: pégalo en la barra de filtros de Wireshark");
}

let jobs = 0;
const running = new Map<number, (done: number) => void>();
listen<TraceProgress>("trace", (e) => running.get(e.payload.job)?.(e.payload.done));

export class TraceTab extends CustomTab {
  type = "trace" as const;
  el: HTMLElement;
  private info = h("span.meta");
  private cover = h("div.tz-cover");
  private warnings = h("div.tz-warns");
  private calls = new CallList((i) => this.select(i));
  private lead = h("div.tz-lead", { "aria-live": "polite" });
  private flow = h("div.tz-flow", { tabindex: "0", "aria-label": "Flujo SIP" });
  private bands = h("div.tz-bands", { hidden: true });
  private message = h("div.tz-msg", { hidden: true });
  private sound: SoundPanel | null = null;
  private frames: FramesPane | null = null;
  private detail: CallDetail | null = null;
  private more = h("button.btn.small", { type: "button", disabled: true, title: "Ver la captura trama a trama", onclick: () => this.advanced() }, "Avanzado") as HTMLButtonElement;
  /** Pruebas ya hechas, por llamada y hallazgo. */
  private probed = new Map<string, Probed>();
  private side = h("div.tz-side", { "aria-label": "Diagnóstico" });
  private open: TraceOpened | null = null;
  private job = 0;
  private shown = 0;
  private seq = 0;
  private closed = false;

  constructor(public path: string) {
    super();
    this.el = h("div.tz-tab", null,
      h("div.term-bar", null,
        h("span.term-where", { title: path }, path),
        h("span.grow"),
        this.info,
        this.more,
        h("button.btn.small", { type: "button", onclick: () => this.external() }, svg(I.openFile), "Abrir con su programa")),
      this.warnings,
      this.calls.bar,
      h("div.tz-main", null,
        h("div.tz-left", null, ...this.calls.left),
        h("div.tz-mid", null, this.lead, this.flow, this.bands, this.message),
        this.side),
      this.cover);
    this.load();
  }

  title = () => basename(this.path);
  subtitle = () => "Traza SIP";
  color = () => "#2f9c95";
  key = () => traceKey(this.path);
  icon = () => I.timeline;
  status(): StatusItem[] {
    const s = this.open?.summary;
    if (!s) return [{ text: "Traza SIP" }];
    return [{ text: count(s.packets, "paquete", "paquetes") }, { text: count(s.sipMessages, "mensaje SIP", "mensajes SIP") }, { text: span(s.seconds) }];
  }
  dispose() {
    this.closed = true;
    this.hush();
    this.frames?.dispose();
    if (this.job) api.traceCancel(this.job).catch(() => {});
    if (this.open) api.traceClose(this.open.id).catch(() => {});
  }

  private external() {
    import("./sidebar").then((m) => m.openWithSystem(this.path));
  }

  // ---------- lectura ----------

  private async load() {
    const job = (this.job = ++jobs);
    const bar = h("progress", { max: "1", value: "0", "aria-label": "Análisis de la captura" }) as HTMLProgressElement;
    running.set(job, (done) => { bar.value = done; });
    this.say(h("p", null, `Analizando ${basename(this.path)}…`), bar, h("button.btn", { type: "button", onclick: () => api.traceCancel(job) }, "Cancelar"));
    try {
      const r = await api.traceOpen(this.path, job);
      if (this.closed) return void api.traceClose(r.id).catch(() => {});
      this.open = r;
      this.paint(r);
    } catch (e) {
      if (this.closed) return;
      const cancelled = errCode(e) === "cancelled";
      this.say(h("p", { role: "alert" }, errMsg(e)), h("div.tz-acts", null,
        h("button.btn.primary", { type: "button", onclick: () => this.load() }, cancelled ? "Analizar" : "Reintentar"),
        h("button.btn", { type: "button", onclick: () => this.external() }, "Abrir con su programa")));
    } finally {
      running.delete(job);
      if (this.job === job) this.job = 0;
    }
  }

  private say(...what: HTMLElement[]) {
    clear(this.cover);
    this.cover.hidden = false;
    this.cover.append(h("div.tz-say", null, ...what));
  }

  private paint({ summary: s }: TraceOpened) {
    this.info.textContent = `${clock(s.start)} · ${span(s.seconds)} · ${count(s.packets, "paquete", "paquetes")}`;
    clear(this.warnings);
    if (s.warnings.length) {
      this.warnings.append(h("details", { open: !s.calls.length },
        h("summary", null, mark(s.warnings.some((w) => w.level === "problema") ? VERDICT.problema : VERDICT.aviso), h("b", null, "Sobre la captura:"), " ", s.warnings.map((w) => w.title).join(" · ")),
        ...s.warnings.map((w) => h("div.tz-warn", null, h("b", null, w.title), h("p", null, w.explanation), this.steps(w)))));
    }
    if (!s.calls.length) this.say(h("p", null, "No hay ninguna conversación SIP en esta captura."), ...s.warnings.map((w) => h("p.meta", null, `${w.title}. ${w.explanation}`)), h("button.btn", { type: "button", onclick: () => this.external() }, "Abrir con su programa"));
    else this.cover.hidden = true;
    this.more.disabled = !s.packets;
    const first = this.calls.load(s);
    if (first !== null) this.select(first);
    app.ws.renderStatus();
  }

  // ---------- una llamada ----------

  private async select(index: number) {
    if (!this.open) return;
    this.calls.mark(index);
    const seq = ++this.seq;
    this.hideMessage();
    this.hush();
    try {
      const d = await api.traceCall(this.open.id, index);
      if (seq !== this.seq || this.closed) return;
      this.detail = d;
      this.paintFlow(d);
      this.paintSide(d);
      // El diagnóstico principal sale ya señalado en el flujo.
      const main = d.findings[0], card = this.side.querySelector<HTMLElement>(".tz-pick");
      if (main && card && (main.level !== "info" || main.absent)) this.highlight(main, card);
    } catch (e) {
      if (seq === this.seq && !this.closed) toast(errMsg(e), "error");
    }
  }

  // ---------- flujo ----------

  private paintFlow(d: CallDetail) {
    const row = this.open?.summary.calls.find((c) => c.index === d.index);
    clear(this.lead);
    if (row) this.lead.append(...lead(d, row));
    clear(this.flow);
    this.flow.append(...flowRows(d, (m) => this.showMessage(d.index, m)));
    this.flow.scrollTop = 0;
    clear(this.bands);
    this.bands.hidden = !d.bands;
    if (d.bands) this.bands.append(...audioBands(d.bands, d));
  }

  private async showMessage(index: number, m: FlowMessage) {
    if (!this.open) return;
    const seq = this.seq;
    const mine = (this.shown = m.n);
    try {
      const text = await api.traceMessage(this.open.id, index, m.n);
      if (seq !== this.seq || mine !== this.shown || this.closed) return;
      this.flow.querySelectorAll(".tz-m").forEach((b) => b.classList.toggle("open", (b as HTMLElement).dataset.n === String(m.n)));
      clear(this.message);
      this.message.append(
        h("div.tz-msg-head", null, h("b", null, m.label), h("span.meta.grow", null, `Paquete ${m.frame} · ${m.src}:${m.srcPort} → ${m.dst}:${m.dstPort}`),
          h("button.btn.small", { type: "button", onclick: async () => { if (await writeClip(text)) toast("Mensaje copiado"); } }, "Copiar"),
          h("button.btn.small", { type: "button", "aria-label": "Cerrar el mensaje", onclick: () => this.hideMessage() }, "Cerrar")),
        h("pre", { tabindex: "0" }, text));
      this.message.hidden = false;
      this.flow.querySelector(".tz-m.open")?.scrollIntoView({ block: "nearest" });
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  private hideMessage() {
    this.shown = 0;
    this.message.hidden = true;
    this.flow.querySelectorAll(".tz-m.open").forEach((b) => b.classList.remove("open"));
  }

  /** Resalta los mensajes de un hallazgo; al pulsarlo otra vez, los suelta. */
  private highlight(f: Finding, card: HTMLElement) {
    const on = card.getAttribute("aria-pressed") !== "true";
    this.side.querySelectorAll(".tz-pick").forEach((c) => c.setAttribute("aria-pressed", String(on && c === card)));
    const want = new Set(on ? f.messages : []);
    const rows = [...this.flow.querySelectorAll<HTMLElement>(".tz-m")];
    rows.forEach((b) => b.classList.toggle("hl", want.has(Number(b.dataset.n))));
    if (!on) return;
    // Lo que falta es justo el punto del fallo; si no falta nada, su primer mensaje.
    const gap = f.absent && this.flow.querySelector(`.tz-gap[data-after="${f.absent.after}"]`);
    (gap || rows.find((b) => b.classList.contains("hl") && b.offsetParent))?.scrollIntoView({ block: "center" });
  }

  // ---------- audio ----------

  private async listen(index: number, from = 0) {
    if (!this.open) return;
    if (this.sound?.call === index) return this.sound.go(from);
    this.hush();
    const seq = this.seq;
    const { SoundPanel } = await import("./tracesound");
    if (seq !== this.seq || this.closed || this.sound) return;
    this.sound = new SoundPanel(this.open.id, index, ++jobs, () => this.hush(), from);
    if (this.frames) this.frames.el.append(this.sound.el);
    else this.bands.after(this.sound.el);
  }

  private hush() {
    this.sound?.dispose();
    this.sound = null;
  }

  // ---------- trama a trama ----------

  /** Abre la vista avanzada con la llamada que se está viendo y su hallazgo. */
  private async advanced(f?: Finding) {
    if (!this.open || this.frames) return;
    const { FramesPane } = await import("./traceframes");
    if (this.closed || !this.open || this.frames) return;
    const d = this.detail;
    const row = d && this.open.summary.calls.find((c) => c.index === d.index);
    this.hush();
    this.frames = new FramesPane({
      trace: this.open.id, call: d ? d.index : null, name: row ? `${row.from} → ${row.to}` : "", finding: f ?? d?.findings.find((x) => x.frames.length) ?? null,
      job: () => ++jobs, close: () => this.basic(), external: () => this.external(), listen: (call, at) => this.listen(call, at),
    });
    this.el.classList.add("advanced");
    this.el.append(this.frames.el);
  }

  private basic() {
    this.hush();
    this.frames?.dispose();
    this.frames = null;
    this.el.classList.remove("advanced");
    this.more.focus();
  }

  /** Ctrl+F: la búsqueda de lo que se está viendo. */
  focusFilter() {
    if (this.frames) this.frames.focusFilter();
    else this.calls.search.focus();
  }

  // ---------- diagnóstico ----------

  /** Botón «Comprobar» y, cuando se ha hecho, lo que ha salido. */
  private probe(f: Finding, index: number): HTMLElement | null {
    const p = f.probe;
    if (!p) return null;
    const key = `${index} ${f.code} ${p.from} ${p.ip}`;
    const box = h("div.tz-try");
    const paint = () => {
      const done = this.probed.get(key);
      clear(box);
      if (done) {
        const r = done.result;
        box.append(h("div.tz-result", { role: "status" }, h("b", null, mark(OUTCOME[r.outcome]), r.title), h("p", null, r.text),
          h("ul.tz-checks", null, ...r.steps.map((s) => h("li", null, mark(SEEN[s.ok === null ? "unknown" : s.ok ? "ok" : "bad"]), h("span", null, s.label, h("small", null, s.ok === null ? "No se ha podido probar" : s.ok ? s.detail || "Contesta" : "Sin respuesta"))))),
          h("p.meta", null, `Probado desde ${done.name}.${done.other ? ` El mensaje salió de ${p.from}: el camino puede ser otro.` : ""}`)));
      }
      box.append(h("button.btn.small", { type: "button", onclick: async () => {
        const r = await (await import("./traceprobe")).askProbe(p);
        if (!r) return;
        this.probed.set(key, r);
        paint();
      } }, done ? "Repetir la prueba" : "Comprobar por SSH"));
    };
    paint();
    return box;
  }

  private steps(f: Finding): HTMLElement | null {
    return f.check.length ? h("div.tz-steps", null, h("b", null, "Qué revisar"), h("ul", null, ...f.check.map((c) => h("li", null, c)))) : null;
  }

  private finding(f: Finding, children: Finding[], index: number): HTMLElement {
    const seen = f.frames.slice(0, 12).join(", ") + (f.frames.length > 12 ? ` y ${f.frames.length - 12} más` : "");
    const head = h("button.tz-pick", { type: "button", "aria-pressed": "false", disabled: !f.messages.length, title: f.messages.length ? "Resaltar sus mensajes en el flujo" : undefined }, mark(findMark(f)), h("b", null, f.title));
    head.addEventListener("click", () => this.highlight(f, head));
    return h("article.tz-find", { "data-code": f.code }, head, h("p", null, f.explanation), this.steps(f), this.probe(f, index),
      f.escalate ? h("p.tz-esc", null, "Conviene escalarlo con esta captura.") : null,
      seen ? h("p.meta", null, `${f.frames.length === 1 ? "Paquete" : "Paquetes"} ${seen} · `, h("button.tz-link", { type: "button", title: "Para ver solo estos paquetes en Wireshark", onclick: () => copyFilter(f.frames.map((n) => `frame.number == ${n}`).join(" || ")) }, "Copiar filtro"), " · ", h("button.tz-link", { type: "button", title: "Verlos trama a trama", onclick: () => this.advanced(f) }, "Ver tramas")) : null,
      children.length ? h("div.tz-kids", null, h("small", null, "Puede venir de lo anterior"), ...children.map((c) => this.finding(c, [], index))) : null);
  }

  private paintSide(d: CallDetail) {
    const codes = new Set(d.findings.map((f) => f.code));
    const tops = d.findings.filter((f) => !f.parent || !codes.has(f.parent));
    clear(this.side);
    this.side.append(h("h3", null, "Diagnóstico"));
    const mine = this.open?.summary.calls.find((c) => c.index === d.index);
    if (!tops.length && mine) this.side.append(h("p.tz-good", null, mark(VERDICT[mine.verdict]), `${mine.headline}.`));
    this.side.append(...tops.map((f) => this.finding(f, d.findings.filter((c) => c.parent === f.code), d.index)));
    if (d.legs.length) {
      this.side.append(h("h3", null, "La misma llamada, en otro tramo"), ...d.legs.map((l) => h("button.tz-leg", { type: "button", title: "Abrir este tramo", onclick: () => this.select(l.index) },
        h("b", null, `${l.next ? "Sigue en" : "Viene de"} ${l.title}`), h("small", null, l.why))));
    }
    if (d.checks.length) {
      this.side.append(h("h3", null, "Qué se ha comprobado"), h("ul.tz-checks", null, ...d.checks.map((c) => h("li", null, mark(SEEN[c.state]), h("span", null, c.label, h("small", null, c.detail))))));
    }
    const row = this.open?.summary.calls.find((c) => c.index === d.index);
    if (d.streams.length) {
      const ear = d.streams.some((s) => s.playable);
      this.side.append(h("h3", null, "Audio"),
        ear ? h("button.btn.small.tz-ear", { type: "button", onclick: () => this.listen(d.index) }, svg(I.play), "Escuchar la llamada")
          : h("p.meta", null, "No se puede escuchar: está cifrado o en un códec que Drakode no reproduce. Solo suena G.711 (PCMA y PCMU)."), ...d.streams.map((s) => h("div.tz-stream", null,
        h("b", null, s.sender ? `Del ${s.sender}` : "Sin identificar"), h("span.meta", null, `${s.src} → ${s.dst}`),
        h("span", null, [s.codec, count(s.packets, "paquete", "paquetes"), `pérdida ${dec(s.loss)} %`, s.jitterMean === null ? "" : `jitter ${dec(s.jitterMean)} ms de media${s.jitterMax === null ? "" : ` y ${dec(s.jitterMax)} de máxima`}`].filter(Boolean).join(" · ")))));
    }
    else if (row?.call && row.talk !== null) {
      this.side.append(h("h3", null, "Audio"), h("p.meta", null, "La captura no lleva el audio de esta llamada. Para escucharlo hay que capturar también los puertos RTP, no solo el 5060."));
    }
    if (d.holds.length) this.side.append(h("p.meta", null, `En espera: ${d.holds.map(([a, b]) => `del segundo ${dec(a)} al ${dec(b)}`).join("; ")}.`));
    if (row?.callId) this.side.append(h("button.btn.small.tz-wire", { type: "button", onclick: () => copyFilter(`sip.Call-ID == "${row.callId.replace(/["\\]/g, "\\$&")}"`) }, "Copiar filtro de la llamada"));
    this.side.scrollTop = 0;
  }
}

const traceKey = (path: string) => `trace:${isWin ? path.toLowerCase() : path}`;

export function openTrace(path: string, group?: Group): TraceTab {
  const existing = app.ws.find(traceKey(path));
  if (existing) {
    app.ws.activate(existing);
    return existing as unknown as TraceTab;
  }
  const t = new TraceTab(path);
  app.ws.addTab(t, group);
  return t;
}

/** Desde Ctrl+K: elegir la captura. */
export async function pickTrace() {
  const path = await openDialog({ title: "Analizar una traza SIP", filters: [{ name: "Capturas de red", extensions: ["pcap", "pcapng", "cap", "gz"] }] });
  if (typeof path === "string") openTrace(path);
}
