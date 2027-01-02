// Trazas: qué falla en las llamadas de una captura SIP/RTP, con qué pruebas y
// qué revisar. El análisis es de Rust (trazas/); aquí solo se enseña. Lo que
// viene de la captura se pinta siempre como texto, nunca como HTML.
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api, CallDetail, CallRow, Finding, FlowMessage, TraceOpened, TraceProgress, Verdict } from "./api";
import { app } from "./app";
import { writeClip } from "./clip";
import type { Group } from "./group";
import { I } from "./icons";
import type { Probed } from "./traceprobe";
import type { FramesPane } from "./traceframes";
import type { SoundPanel } from "./tracesound";
import "./trazas.css";
import { toast } from "./ui";
import { basename, clear, errCode, errMsg, h, isWin, svg } from "./util";
import { CustomTab, StatusItem } from "./workspace";

/** Llamadas que se pintan de una vez; el resto, con «Ver más». */
const PAINT = 300;
const VERDICT: Record<Verdict, [string, string, string]> = {
  ok: ["ok", "✓", "Bien"],
  neutro: ["unk", "–", "Sin fallos"],
  aviso: ["warn", "!", "Con avisos"],
  problema: ["bad", "✕", "Con problemas"],
  noConcluyente: ["unk", "?", "No concluyente"],
};
const OUTCOME = { confirmado: VERDICT.problema, descartado: VERDICT.ok, duda: VERDICT.noConcluyente } as const;
const SEEN = { ok: ["ok", "✓", "Bien"], bad: ["bad", "✕", "Mal"], unknown: ["unk", "?", "No se sabe"] } as const;

const two = (n: number) => String(n).padStart(2, "0");
function clock(epoch: number): string {
  const d = new Date(epoch * 1000);
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}
function span(secs: number): string {
  const s = Math.round(secs);
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}
const dec = (n: number, d = 1) => n.toFixed(d).replace(".", ",");
const count = (n: number, one: string, many: string) => `${n.toLocaleString("es-ES")} ${n === 1 ? one : many}`;
const plain = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const mark = ([cls, sign, text]: readonly [string, string, string]) => h(`span.tz-mark.${cls}`, { role: "img", "aria-label": text, title: text }, sign);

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
  private search = h("input.input", { type: "search", placeholder: "Buscar número, IP o Call-ID", spellcheck: false, "aria-label": "Buscar llamadas" }) as HTMLInputElement;
  private onlyBad = false;
  private filter = h("div.segmented.full", { role: "group", "aria-label": "Qué llamadas se ven" });
  private list = h("div.tz-calls", { "aria-label": "Llamadas" });
  private flow = h("div.tz-flow", { tabindex: "0", "aria-label": "Flujo SIP" });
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
  private limit = PAINT;
  private selected = -1;
  private shown = 0;
  private seq = 0;
  private closed = false;

  constructor(public path: string) {
    super();
    const pick = (text: string, bad: boolean) => h("button", { type: "button", "aria-pressed": String(bad === this.onlyBad), onclick: (e: Event) => {
      this.onlyBad = bad;
      this.filter.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b === e.currentTarget)));
      this.limit = PAINT;
      this.paintList();
    } }, text);
    this.filter.append(pick("Todas", false), pick("Con fallos", true));
    this.search.addEventListener("input", () => { this.limit = PAINT; this.paintList(); });
    this.list.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      const rows = [...this.list.querySelectorAll<HTMLElement>(".tz-call")];
      rows[rows.indexOf(document.activeElement as HTMLElement) + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
    });
    this.el = h("div.tz-tab", null,
      h("div.term-bar", null,
        h("span.term-where", { title: path }, path),
        h("span.grow"),
        this.info,
        this.more,
        h("button.btn.small", { type: "button", onclick: () => this.external() }, svg(I.openFile), "Abrir con su programa")),
      this.warnings,
      h("div.tz-main", null,
        h("div.tz-left", null, this.search, this.filter, this.list),
        h("div.tz-mid", null, this.flow, this.message),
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
    const calls = s.calls.filter((c) => c.call).length;
    this.info.textContent = `${count(calls, "llamada", "llamadas")} · ${count(s.packets, "paquete", "paquetes")}`;
    clear(this.warnings);
    if (s.warnings.length) {
      this.warnings.append(h("details", { open: !s.calls.length },
        h("summary", null, mark(s.warnings.some((w) => w.level === "problema") ? VERDICT.problema : VERDICT.aviso), h("b", null, "Sobre la captura:"), " ", s.warnings.map((w) => w.title).join(" · ")),
        ...s.warnings.map((w) => h("div.tz-warn", null, h("b", null, w.title), h("p", null, w.explanation), this.steps(w)))));
    }
    if (!s.calls.length) this.say(h("p", null, "No hay ninguna conversación SIP en esta captura."), ...s.warnings.map((w) => h("p.meta", null, `${w.title}. ${w.explanation}`)), h("button.btn", { type: "button", onclick: () => this.external() }, "Abrir con su programa"));
    else this.cover.hidden = true;
    this.more.disabled = !s.packets;
    this.paintList();
    // Se abre la primera llamada con problemas; si no hay, la primera.
    const first = s.calls.find((c) => c.call && c.verdict === "problema") || s.calls.find((c) => c.call) || s.calls[0];
    if (first) this.select(first.index);
    app.ws.renderStatus();
  }

  // ---------- lista ----------

  private paintList() {
    const s = this.open?.summary;
    if (!s) return;
    const words = plain(this.search.value).split(/\s+/).filter(Boolean);
    const hits = s.calls.filter((c) => {
      if (this.onlyBad && c.verdict !== "problema" && c.verdict !== "aviso") return false;
      const text = plain([c.from, c.to, c.callId, c.method, c.state, c.headline, ...c.ips].join(" "));
      return words.every((w) => text.includes(w));
    });
    // Primero las llamadas; los registros y sondeos, aparte.
    const sorted = [...hits.filter((c) => c.call), ...hits.filter((c) => !c.call)];
    clear(this.list);
    if (!sorted.length) this.list.append(h("p.tz-none.meta", null, this.onlyBad && !words.length ? "Ninguna llamada con fallos." : "Nada coincide con la búsqueda."));
    sorted.slice(0, this.limit).forEach((c, i) => {
      if (!c.call && (i === 0 || sorted[i - 1].call)) this.list.append(h("div.tz-sep", null, "Registros y otros"));
      this.list.append(this.row(c));
    });
    const left = sorted.length - this.limit;
    if (left > 0) this.list.append(h("button.btn.small.tz-more", { type: "button", onclick: () => { this.limit += PAINT; this.paintList(); } }, `Ver más (quedan ${left.toLocaleString("es-ES")})`));
  }

  private row(c: CallRow): HTMLElement {
    return h("button.tz-call", { type: "button", "data-index": String(c.index), "aria-current": c.index === this.selected ? "true" : undefined, onclick: () => this.select(c.index) },
      mark(VERDICT[c.verdict]),
      h("span.tz-who", null,
        h("b", null, c.call ? `${c.from || "?"} → ${c.to || "?"}` : `${c.method} ${c.from || c.to}`),
        h("small", null, c.state), c.headline && c.headline !== c.state ? h("small", null, c.headline) : null),
      h("span.tz-when", null, clock(c.start), h("small", null, c.talk === null ? "" : span(c.talk))));
  }

  private async select(index: number) {
    if (!this.open) return;
    this.selected = index;
    this.list.querySelectorAll(".tz-call").forEach((b) => {
      if ((b as HTMLElement).dataset.index === String(index)) b.setAttribute("aria-current", "true");
      else b.removeAttribute("aria-current");
    });
    const seq = ++this.seq;
    this.hideMessage();
    this.hush();
    try {
      const d = await api.traceCall(this.open.id, index);
      if (seq !== this.seq || this.closed) return;
      this.detail = d;
      this.paintFlow(d);
      this.paintSide(d);
    } catch (e) {
      if (seq === this.seq && !this.closed) toast(errMsg(e), "error");
    }
  }

  // ---------- flujo ----------

  private paintFlow(d: CallDetail) {
    const n = Math.max(d.parties.length, 1);
    const at = (ip: string) => ((Math.max(d.parties.findIndex((p) => p.ip === ip), 0) + 0.5) / n) * 100;
    const row = (m: FlowMessage) => {
      const a = at(m.src), b = at(m.dst);
      const self = a === b;
      const box = self ? { left: `calc(${a}% - 70px)`, width: "140px" } : { left: `${Math.min(a, b)}%`, width: `${Math.abs(a - b)}%` };
      const tip = `Paquete ${m.frame} · ${m.src}:${m.srcPort} → ${m.dst}:${m.dstPort}`;
      return h(`button.tz-m.k-${m.kind}`, { type: "button", "data-n": String(m.n), title: tip, class: m.repeated ? "again" : "", onclick: () => this.showMessage(d.index, m) },
        h("span.tz-at", null, `${dec(m.at, 3)} s`),
        h("span.tz-lane", null, h("span.tz-arrow", { style: box, class: self ? "self" : b > a ? "right" : "left" },
          h("span.tz-label", null, m.label, m.repeated ? h("i", null, " repetido") : null),
          m.sdp ? h("span.tz-sdp", null, m.sdp) : null)));
    };
    clear(this.flow);
    this.flow.append(h("div.tz-canvas", { style: { "--n": String(n) } },
      h("div.tz-heads", null, h("span.tz-at"), h("div.tz-lane", null, ...d.parties.map((p) => h("div.tz-party", { title: p.agent || undefined }, h("b", null, p.ip), h("small", null, p.role || p.agent))))),
      h("div.tz-rows", null, h("div.tz-lines", { "aria-hidden": "true" }, ...d.parties.map((p) => h("i", { style: { left: `${at(p.ip)}%` } }))), ...d.messages.map(row)),
      d.more ? h("p.tz-none.meta", null, `Hay ${count(d.more, "mensaje", "mensajes")} más que no se enseñan. Para verlos todos, abre la captura con su programa.`) : null));
    this.flow.scrollTop = 0;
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
    this.flow.classList.toggle("dim", want.size > 0);
    rows.find((b) => b.classList.contains("hl"))?.scrollIntoView({ block: "center" });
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
    else this.flow.after(this.sound.el);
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
    else this.search.focus();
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
    const v = !f.conclusive ? VERDICT.noConcluyente : f.level === "problema" ? VERDICT.problema : f.level === "aviso" ? VERDICT.aviso : (["unk", "i", "Información"] as const);
    const seen = f.frames.slice(0, 12).join(", ") + (f.frames.length > 12 ? ` y ${f.frames.length - 12} más` : "");
    const head = h("button.tz-pick", { type: "button", "aria-pressed": "false", disabled: !f.messages.length, title: f.messages.length ? "Resaltar sus mensajes en el flujo" : undefined }, mark(v), h("b", null, f.title));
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
