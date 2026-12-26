// Trazas, vista avanzada: la captura trama a trama, con filtro, desglose, bytes
// y la gráfica de cada audio. La lista vive en Rust (tramas.rs) y aquí se piden
// solo las filas que se ven. Todo lo que viene de la captura se pinta como texto.
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api, Finding, FlowPoint, TraceFlow, TraceFrame, TraceNode, TraceRow, TraceView } from "./api";
import { writeClip } from "./clip";
import { contextMenu, toast } from "./ui";
import { clear, errCode, errMsg, h } from "./util";

const ROW = 27;
const PAGE = 200;
/** Capas que empiezan plegadas; lo que se abra o cierre se recuerda al cambiar de trama. */
const FOLDED = ["Trama", "Ethernet", "Cabecera", "IP", "UDP", "TCP"];
const KINDS = [["sip", "SIP"], ["rtp", "Audio"], ["other", "Otros"]] as const;

const num = (n: number, d: number) => n.toFixed(d).replace(".", ",");
const total = (n: number) => n.toLocaleString("es-ES");

export interface FramesHost {
  trace: number;
  /** La llamada abierta, si hay alguna, y cómo se llama. */
  call: number | null;
  name: string;
  finding: Finding | null;
  job: () => number;
  close: () => void;
  external: () => void;
  /** Abre el audio de una llamada en un momento suyo. */
  listen: (call: number, at: number) => void;
}

export class FramesPane {
  el = h("section.tf", { "aria-label": "Trama a trama" });
  private whole: boolean;
  private kinds = { sip: true, rtp: true, other: true };
  private filter = h("input.input", { type: "search", spellcheck: false, placeholder: "Filtrar: sip, rtp, ip == 10.0.0.1, puerto == 5060…", "aria-label": "Filtro de tramas" }) as HTMLInputElement;
  private problem = h("p.tf-bad", { role: "alert", hidden: true });
  private list = h("div.tf-list", { tabindex: "0", role: "listbox", "aria-label": "Tramas" });
  private space = h("div.tf-space");
  private note = h("p.tf-empty.meta", { hidden: true });
  private foot = h("div.tf-foot");
  private count = h("span", { role: "status" });
  private low = h("div.tf-low");
  private view: TraceView = { view: 0, shown: 0, total: 0, limited: false };
  private pages = new Map<number, TraceRow[] | null>();
  private at = -1;
  /** Trama elegida: se conserva al cambiar el filtro. */
  private n = 0;
  private frame: TraceFrame | null = null;
  private flow: TraceFlow | null = null;
  private chart = true;
  private field = -1;
  private folds = new Map<string, boolean>();
  private marks = new Set<number>();
  private zero: TraceRow | null = null;
  private seq = 0;
  private asked = 0;
  private job = 0;
  private timer: number | undefined;
  private closed = false;
  private resize = new ResizeObserver(() => { this.rows(); this.draw(); });

  constructor(private host: FramesHost) {
    this.whole = host.call === null;
    const pressed = (b: HTMLElement, on: boolean) => b.setAttribute("aria-pressed", String(on));
    const scope = h("div.segmented", { role: "group", "aria-label": "Qué tramas se ven" });
    for (const [text, whole] of [["Esta llamada", false], ["Toda la captura", true]] as const) {
      const b = h("button", { type: "button", "aria-pressed": String(this.whole === whole), disabled: !whole && host.call === null, onclick: () => {
        this.whole = whole;
        scope.querySelectorAll("button").forEach((x) => pressed(x as HTMLElement, x === b));
        this.load();
      } }, text);
      scope.append(b);
    }
    const kinds = h("div.tf-kinds", { role: "group", "aria-label": "Tipos de trama" }, ...KINDS.map(([k, text]) => {
      const b = h("button.btn.small", { type: "button", "aria-pressed": "true", title: `Ver u ocultar: ${text}`, onclick: () => {
        this.kinds[k] = !this.kinds[k];
        pressed(b, this.kinds[k]);
        this.load();
      } }, text);
      return b;
    }));
    this.filter.addEventListener("input", () => { clearTimeout(this.timer); this.timer = window.setTimeout(() => this.load(), 300); });
    this.filter.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { clearTimeout(this.timer); this.load(); }
      else if (e.key === "ArrowDown") { e.preventDefault(); this.list.focus(); }
    });
    this.list.append(this.space, this.note);
    this.list.addEventListener("scroll", () => this.rows());
    this.list.addEventListener("keydown", (e) => this.key(e));
    const grip = h("div.tf-grip", { role: "separator", "aria-orientation": "horizontal", title: "Arrastra para repartir el espacio" });
    grip.addEventListener("pointerdown", (e) => { e.preventDefault(); grip.setPointerCapture(e.pointerId); });
    grip.addEventListener("pointermove", (e) => {
      if (!grip.hasPointerCapture(e.pointerId)) return;
      const a = this.list.getBoundingClientRect().top, b = this.low.getBoundingClientRect().bottom;
      this.el.style.setProperty("--tf-top", `${Math.min(Math.max(((e.clientY - a) / (b - a)) * 100, 15), 85)}%`);
    });
    this.foot.append(this.count, h("span", null, "↑ ↓ cambiar de trama"), h("span", null, "M marcar"), h("span", null, "T contar desde aquí"), h("span", null, "Ctrl+F filtrar"));
    this.el.append(
      h("div.tf-bar", null, h("button.btn.small", { type: "button", onclick: host.close }, "‹ Diagnóstico"), scope, this.filter, kinds,
        h("button.btn.small", { type: "button", onclick: () => this.save() }, "Guardar estas tramas…")),
      this.problem,
      ...this.proof(),
      h("div.tf-r.tf-head", { "aria-hidden": "true" }, ...["", "Nº", "Hora", "Δ ms", "Origen", "Destino", "Protocolo", "Bytes", "Información"].map((t) => h("span", null, t))),
      h("div.tf-split", null, this.list, grip, this.low), this.foot);
    this.resize.observe(this.list);
    this.resize.observe(this.low);
    this.n = host.finding?.frames[0] ?? 0;
    this.load();
  }

  dispose() {
    this.closed = true;
    clearTimeout(this.timer);
    this.resize.disconnect();
    if (this.job) api.traceCancel(this.job).catch(() => {});
    this.el.remove();
  }

  focusFilter() {
    this.filter.focus();
    this.filter.select();
  }

  // ---------- hallazgo ----------

  private proof(): HTMLElement[] {
    const f = this.host.finding;
    if (!f?.frames.length) return [];
    const go = (by: number) => {
      const all = [...f.frames].sort((a, b) => a - b);
      const next = by > 0 ? all.find((x) => x > this.n) ?? all[0] : [...all].reverse().find((x) => x < this.n) ?? all[all.length - 1];
      this.jump(next);
    };
    return [h("div.tf-proof", { class: f.level }, h("b", null, f.title), h("span.meta.grow", null, f.frames.length === 1 ? "1 trama lo prueba" : `${f.frames.length} tramas lo prueban`),
      h("button.btn.small", { type: "button", onclick: () => go(-1) }, "‹ Anterior"),
      h("button.btn.small", { type: "button", onclick: () => go(1) }, "Siguiente ›"))];
  }

  // ---------- lista ----------

  private async load() {
    const seq = ++this.seq;
    if (this.job) api.traceCancel(this.job).catch(() => {});
    const job = (this.job = this.host.job());
    try {
      const v = await api.traceFrames(this.host.trace, job, { call: this.whole ? null : this.host.call, ...this.kinds, filter: this.filter.value });
      if (seq !== this.seq || this.closed) return;
      this.view = v;
      this.pages.clear();
      this.problem.hidden = true;
      this.filter.removeAttribute("aria-invalid");
      this.space.style.height = `${v.shown * ROW}px`;
      this.count.textContent = `${total(v.shown)} de ${total(v.total)} tramas${v.limited ? " (la captura tiene más: solo se enseñan las primeras)" : ""}`;
      this.note.hidden = v.shown > 0;
      this.note.textContent = "Ninguna trama coincide.";
      this.at = -1;
      const [i] = this.n ? (await api.traceFind(this.host.trace, this.n)) ?? [0] : [0];
      if (seq !== this.seq || this.closed) return;
      if (v.shown) this.pick(Math.min(i, v.shown - 1), true);
      else {
        this.rows();
        this.inside(null);
      }
    } catch (e) {
      if (seq !== this.seq || this.closed || errCode(e) === "cancelled") return;
      // Un filtro a medias no borra lo que se está viendo.
      this.problem.textContent = errMsg(e);
      this.problem.hidden = false;
      if (errCode(e) === "trace_filter") this.filter.setAttribute("aria-invalid", "true");
    } finally {
      if (this.job === job) this.job = 0;
    }
  }

  private async need(page: number) {
    if (this.pages.has(page)) return;
    const v = this.view.view;
    this.pages.set(page, null);
    try {
      const r = await api.traceRows(this.host.trace, v, page * PAGE, PAGE);
      if (this.closed || v !== this.view.view) return;
      this.pages.set(page, r);
      this.rows();
    } catch (e) {
      this.pages.delete(page);
      if (!this.closed && v === this.view.view) toast(errMsg(e), "error");
    }
  }

  private row = (i: number) => this.pages.get(Math.floor(i / PAGE))?.[i % PAGE];

  private rows() {
    const top = Math.max(Math.floor(this.list.scrollTop / ROW) - 4, 0);
    const end = Math.min(top + Math.ceil(this.list.clientHeight / ROW) + 9, this.view.shown);
    const out: HTMLElement[] = [];
    const proof = new Set(this.host.finding?.frames);
    for (let i = top; i < end; i++) {
      const r = this.row(i);
      if (!r) {
        this.need(Math.floor(i / PAGE));
        continue;
      }
      const t = this.zero ? r.at - this.zero.at : r.at;
      const cell = (cls: string, text: string) => h(`span${cls}`, null, text);
      const hint = proof.has(r.n) ? "Prueba el fallo" : this.marks.has(r.n) ? "Marcada" : "";
      out.push(h("div.tf-r", {
        id: `tf-${this.host.trace}-${i}`, role: "option", "aria-selected": String(i === this.at), style: { top: `${i * ROW}px` },
        class: [r.warn ? "warn" : "", `p-${KINDS.some((k) => k[0] === r.proto.toLowerCase()) ? r.proto.toLowerCase() : "other"}`, this.zero?.n === r.n ? "zero" : ""].filter(Boolean).join(" "),
        onmousedown: () => this.pick(i),
        oncontextmenu: (e: MouseEvent) => { e.preventDefault(); this.pick(i); this.menu(e, r); },
      }, h(`span${proof.has(r.n) ? ".tf-dot" : this.marks.has(r.n) ? ".tf-flag" : ""}`, hint ? { role: "img", "aria-label": hint, title: hint } : null), cell(".n", String(r.n)), cell("", num(t, 3)), cell("", num(r.gap, 1)), cell("", r.src), cell("", r.dst), cell(".p", r.proto), cell("", String(r.bytes)), cell(".i", r.info)));
    }
    this.space.replaceChildren(...out);
    this.list.setAttribute("aria-activedescendant", this.at >= 0 ? `tf-${this.host.trace}-${this.at}` : "");
  }

  private async pick(i: number, center = false) {
    if (i < 0 || i >= this.view.shown || (i === this.at && this.frame)) return;
    this.at = i;
    const y = i * ROW, tall = this.list.clientHeight;
    if (center) this.list.scrollTop = y - tall / 2;
    else if (y < this.list.scrollTop) this.list.scrollTop = y;
    else if (y + ROW > this.list.scrollTop + tall) this.list.scrollTop = y + ROW - tall;
    this.rows();
    const v = this.view.view;
    const asked = ++this.asked;
    const mine = () => !this.closed && asked === this.asked && v === this.view.view;
    try {
      const r = this.row(i) ?? (await api.traceRows(this.host.trace, v, i, 1))[0];
      if (!mine() || !r) return;
      this.n = r.n;
      const f = await api.traceFrame(this.host.trace, r.n);
      if (!mine()) return;
      const known = f.audio && this.flow?.points.some((p) => p.n === f.n);
      const flow = !f.audio ? null : known ? this.flow : await api.traceFlow(this.host.trace, r.n);
      if (!mine()) return;
      this.flow = flow;
      this.inside(f);
    } catch (e) {
      if (mine()) toast(errMsg(e), "error");
    }
  }

  /** Va a una trama; si el filtro la esconde, lo dice. */
  private async jump(n: number) {
    const v = this.view.view;
    const [i, here] = (await api.traceFind(this.host.trace, n)) ?? [0, false];
    if (this.closed || v !== this.view.view) return;
    if (here) this.pick(i, true);
    else {
      this.n = n;
      toast(`La trama ${n} no está entre las que se ven`, "info", 5000, ["Quitar filtros", () => this.reset()]);
    }
  }

  private reset() {
    this.filter.value = "";
    this.kinds = { sip: true, rtp: true, other: true };
    this.el.querySelectorAll(".tf-kinds button").forEach((b) => b.setAttribute("aria-pressed", "true"));
    this.load();
  }

  private key(e: KeyboardEvent) {
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    const page = Math.max(Math.floor(this.list.clientHeight / ROW) - 1, 1);
    const to: Record<string, number> = { ArrowDown: this.at + 1, ArrowUp: this.at - 1, PageDown: this.at + page, PageUp: this.at - page, Home: 0, End: this.view.shown - 1 };
    const r = this.row(this.at);
    if (e.key in to) this.pick(Math.min(Math.max(to[e.key], 0), this.view.shown - 1));
    else if (e.key.toLowerCase() === "m" && r) this.mark(r);
    else if (e.key.toLowerCase() === "t" && r) this.since(r);
    else return;
    e.preventDefault();
  }

  private mark(r: TraceRow) {
    if (!this.marks.delete(r.n)) this.marks.add(r.n);
    this.rows();
  }

  private since(r: TraceRow) {
    this.zero = this.zero?.n === r.n ? null : r;
    this.rows();
  }

  private narrow(text: string) {
    const old = this.filter.value.trim();
    this.filter.value = old ? `${old.includes("||") ? `(${old})` : old} && ${text}` : text;
    this.load();
  }

  private menu(e: MouseEvent, r: TraceRow) {
    const ports = r.srcPort || r.dstPort ? ` && puerto == ${r.srcPort} && puerto == ${r.dstPort}` : "";
    const known = !["Otro", "IP"].includes(r.proto);
    contextMenu(e.clientX, e.clientY, [
      ...[...new Set([r.src, r.dst])].filter(Boolean).map((ip) => ({ label: `Ver solo ${ip}`, action: () => this.narrow(`ip == ${ip}`) })),
      { label: "Ver solo esta conversación", disabled: !r.src || !r.dst, action: () => this.narrow(`ip == ${r.src} && ip == ${r.dst}${ports}`) },
      { label: `Quitar las de ${r.proto}`, disabled: !known, action: () => this.narrow(`!${r.proto.toLowerCase()}`) },
      { separator: true, label: "" },
      { label: this.marks.has(r.n) ? "Quitar la marca" : "Marcar la trama", key: "M", action: () => this.mark(r) },
      { label: this.zero?.n === r.n ? "Contar desde el principio" : "Contar el tiempo desde aquí", key: "T", action: () => this.since(r) },
      { separator: true, label: "" },
      { label: "Copiar la trama como texto", action: () => this.copy(r) },
      { label: "Copiar filtro de Wireshark", action: async () => { if (await writeClip(`frame.number == ${r.n}`)) toast("Filtro copiado"); } },
      { label: "Abrir la captura con su programa", action: () => this.host.external() },
    ]);
  }

  private async copy(r: TraceRow) {
    try {
      const f = await api.traceFrame(this.host.trace, r.n);
      if (await writeClip(f.nodes.map((n) => `${"  ".repeat(n.depth)}${n.text}${n.note ? ` (${n.note})` : ""}`).join("\n"))) toast("Trama copiada");
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  private async save() {
    if (!this.view.shown) return toast("No hay ninguna trama que guardar");
    const path = await saveDialog({ title: "Guardar las tramas que se ven", defaultPath: "tramas.pcapng", filters: [{ name: "Captura de red", extensions: ["pcapng"] }] });
    if (!path) return;
    try {
      toast(`Guardadas ${total(await api.traceFramesSave(this.host.trace, path))} tramas`);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  // ---------- la trama por dentro ----------

  private inside(f: TraceFrame | null) {
    this.frame = f;
    this.field = -1;
    const old = this.low.querySelector(".tf-tree")?.scrollTop ?? 0;
    clear(this.low);
    if (!f) return;
    if (this.flow) {
      const tab = (text: string, chart: boolean) => h("button", { type: "button", "aria-pressed": String(this.chart === chart), onclick: () => { this.chart = chart; this.inside(this.frame); } }, text);
      this.low.append(h("div.tf-tabs", null, h("div.segmented", { role: "group", "aria-label": "Qué se ve de la trama" }, tab("Gráfica del audio", true), tab("Desglose y bytes", false))));
      if (this.chart) return this.graph(this.flow);
    }
    const tree = h("div.tf-tree", { "aria-label": "Desglose de la trama" });
    const hex = h("div.tf-hex", { "aria-label": "Bytes de la trama" });
    this.low.append(h("div.tf-in", null, tree, hex));
    this.tree(f, tree);
    this.hex(f, hex);
    tree.scrollTop = old;
  }

  private static key = (n: TraceNode) => `${n.depth} ${n.text.split(/[ ·:(]/)[0]}`;

  private open(nodes: TraceNode[], i: number): boolean {
    const k = FramesPane.key(nodes[i]);
    const said = this.folds.get(k);
    if (said !== undefined) return said;
    // Lo que tiene algo raro dentro se abre solo.
    for (let j = i + 1; j < nodes.length && nodes[j].depth > nodes[i].depth; j++) if (nodes[j].warn) return true;
    return !FOLDED.includes(k.slice(2));
  }

  private tree(f: TraceFrame, box: HTMLElement) {
    clear(box);
    let hidden = 99;
    f.nodes.forEach((n, i) => {
      if (n.depth > hidden) return;
      hidden = 99;
      const kids = (f.nodes[i + 1]?.depth ?? 0) > n.depth;
      const open = kids && this.open(f.nodes, i);
      if (kids && !open) hidden = n.depth;
      const line = h("button.tf-t", { type: "button", "data-i": String(i), style: { paddingLeft: `${10 + n.depth * 18}px` }, "aria-expanded": kids ? String(open) : undefined, "aria-current": i === this.field ? "true" : undefined, class: n.depth ? "" : "top", onclick: (e: MouseEvent) => {
        // La flecha pliega; el texto señala los bytes, y otra vez pliega.
        if (kids && ((e.target as HTMLElement).tagName === "I" || this.field === i || e.detail === 0)) this.folds.set(FramesPane.key(n), !open);
        this.select(f, i);
      } }, h("i", { "aria-hidden": "true" }, kids ? (open ? "▾" : "▸") : ""), h("span", null, n.text), n.note ? h(`small${n.warn ? ".warn" : ""}`, null, n.note) : null);
      box.append(line);
    });
  }

  private select(f: TraceFrame, i: number) {
    this.field = i;
    const box = this.low.querySelector<HTMLElement>(".tf-tree");
    const hex = this.low.querySelector<HTMLElement>(".tf-hex");
    if (!box || !hex) return;
    this.tree(f, box);
    box.querySelector<HTMLElement>(`[data-i="${i}"]`)?.focus({ preventScroll: true });
    const { from, to } = f.nodes[i];
    hex.querySelectorAll<HTMLElement>("[data-b]").forEach((s) => { const b = Number(s.dataset.b); s.classList.toggle("on", b >= from && b < to); });
    hex.querySelector(".on")?.scrollIntoView({ block: "nearest" });
  }

  private hex(f: TraceFrame, box: HTMLElement) {
    const show = Math.min(f.bytes.length, 4096);
    for (let at = 0; at < show; at += 16) {
      const part = f.bytes.slice(at, Math.min(at + 16, show));
      const cells = (text: (b: number) => string) => part.map((b, i) => h("span", { "data-b": String(at + i) }, text(b)));
      box.append(h("div", null, h("em", null, at.toString(16).padStart(4, "0")), h("span.tf-x", null, ...cells((b) => b.toString(16).padStart(2, "0"))), h("span.tf-c", null, ...cells((b) => (b > 31 && b < 127 ? String.fromCharCode(b) : "·")))));
    }
    if (f.size > show) box.append(h("p.meta", null, `Se enseñan los primeros ${total(show)} bytes de ${total(f.size)}.`));
    box.addEventListener("click", (e) => {
      const b = (e.target as HTMLElement).dataset.b;
      if (b === undefined) return;
      // El campo más pequeño que lleva ese byte.
      let best = -1;
      f.nodes.forEach((n, i) => { if (Number(b) >= n.from && Number(b) < n.to && (best < 0 || n.to - n.from <= f.nodes[best].to - f.nodes[best].from)) best = i; });
      if (best < 0) return;
      for (let j = best, d = f.nodes[best].depth; j >= 0; j--) if (f.nodes[j].depth < d) { d = f.nodes[j].depth; this.folds.set(FramesPane.key(f.nodes[j]), true); }
      this.select(f, best);
      this.low.querySelector(`[data-i="${best}"]`)?.scrollIntoView({ block: "nearest" });
    });
  }

  // ---------- gráfica del audio ----------

  private graph(w: TraceFlow) {
    const s = w.stream;
    const worst = w.points.reduce((a, b) => (b.gap > a.gap ? b : a), w.points[0]);
    const lost = w.points.reduce((n, p) => n + p.lost, 0);
    const canvas = h("canvas", { role: "img", "aria-label": `Separación entre tramas de audio. La mayor, ${num(worst.gap, 0)} ms.` }) as HTMLCanvasElement;
    canvas.addEventListener("click", (e) => {
      const p = this.near(e.offsetX, e.offsetY, canvas);
      if (p) this.jump(p.n);
    });
    canvas.addEventListener("mousemove", (e) => {
      const p = this.near(e.offsetX, e.offsetY, canvas);
      canvas.title = p ? `Trama ${p.n}: ${num(p.gap, 1)} ms${p.lost ? `, faltan ${p.lost} antes` : ""}` : "";
    });
    const line = (a: string, b: string) => h("div", null, h("span", null, a), h("b", null, b));
    const now = w.points.find((p) => p.n === this.n) ?? w.points[0];
    this.low.append(h("div.tf-graph", null,
      h("div.tf-plot", null, h("b", null, "Separación entre tramas (ms)"), h("small", null, "Lo normal es una línea recta, casi siempre en 20 ms. En rojo, donde faltan tramas. Pulsa un punto para ir a él."), canvas),
      h("div.tf-stats", null, h("b", null, `${s?.sender ? `Audio del ${s.sender}` : "Audio sin llamada"}${s ? ` · ${s.codec}` : ""}`),
        line("Tramas", total(w.points.length)), line("Faltan", s ? `${total(lost)} (${num(s.loss, 1)} %)` : total(lost)),
        s && s.jitterMean !== null ? line("Jitter medio", `${num(s.jitterMean, 1)} ms`) : null, s && s.jitterMax !== null ? line("Jitter máximo", `${num(s.jitterMax, 1)} ms`) : null,
        line("Mayor separación", `${num(worst.gap, 0)} ms, a los ${num(worst.at, 1)} s`),
        h("div.tf-acts", null, s?.playable && w.call !== null ? h("button.btn.small", { type: "button", onclick: () => this.host.listen(w.call!, w.start + now.at) }, "Escuchar desde aquí") : null,
          h("button.btn.small", { type: "button", onclick: () => this.csv(w) }, "Exportar a CSV")))));
    this.draw();
  }

  /** Margen, y de punto a píxel. */
  private scale(cv: HTMLCanvasElement) {
    const p = this.flow!.points;
    // Un silencio largo aplastaría lo demás: a partir de un segundo se queda arriba.
    const top = Math.min(p.reduce((a, x) => Math.max(a, x.gap), 40) * 1.1, 1000);
    const w = cv.clientWidth, tall = cv.clientHeight, end = p[p.length - 1].at || 1;
    return { top, end, x: (t: number) => 40 + (t / end) * (w - 50), y: (g: number) => tall - 20 - (Math.min(g, top) / top) * (tall - 28) };
  }

  private near(x: number, y: number, cv: HTMLCanvasElement): FlowPoint | null {
    const s = this.scale(cv);
    let best: FlowPoint | null = null, d = 200;
    for (const p of this.flow!.points) {
      const k = (s.x(p.at) - x) ** 2 + (s.y(p.gap) - y) ** 2;
      if (k < d) [best, d] = [p, k];
    }
    return best;
  }

  private draw() {
    const cv = this.low.querySelector("canvas");
    const g = cv?.getContext("2d");
    if (!cv || !g || !this.flow?.points.length || !cv.clientWidth) return;
    const s = this.scale(cv), r = devicePixelRatio, css = getComputedStyle(this.el);
    const ink = (v: string) => css.getPropertyValue(v).trim();
    cv.width = Math.round(cv.clientWidth * r);
    cv.height = Math.round(cv.clientHeight * r);
    g.scale(r, r);
    g.font = `11px ${ink("--font-ui") || "sans-serif"}`;
    g.lineWidth = 1;
    const nice = (v: number) => [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000].find((x) => v / x <= 6) ?? 5000;
    g.textAlign = "right";
    for (let v = 0, k = nice(s.top); v <= s.top; v += k) {
      g.fillStyle = ink("--line2");
      g.fillRect(40, Math.round(s.y(v)), cv.clientWidth - 50, 1);
      g.fillStyle = ink("--muted");
      g.fillText(String(v), 33, s.y(v) + 4);
    }
    g.textAlign = "center";
    for (let t = 0, k = nice(s.end); t <= s.end; t += k) g.fillText(`${t} s`, Math.max(s.x(t), 48), cv.clientHeight - 4);
    const dot = (p: FlowPoint, size: number) => { g.beginPath(); g.arc(s.x(p.at), s.y(p.gap), size, 0, 7); g.fill(); };
    const small = this.flow.points.length > 5000 ? 1 : 2;
    g.fillStyle = ink("--ok");
    this.flow.points.forEach((p, i) => { if (i && !p.lost) dot(p, small); });
    g.fillStyle = ink("--danger");
    this.flow.points.forEach((p) => { if (p.lost) dot(p, small + 1); });
    const now = this.flow.points.find((p) => p.n === this.n);
    if (now) {
      g.fillStyle = ink(now.lost ? "--danger" : "--ok");
      dot(now, 5);
      g.strokeStyle = ink("--text");
      g.lineWidth = 2;
      g.stroke();
    }
  }

  private async csv(w: TraceFlow) {
    const path = await saveDialog({ title: "Exportar el audio trama a trama", defaultPath: "audio.csv", filters: [{ name: "CSV", extensions: ["csv"] }] });
    if (!path) return;
    try {
      const rows = w.points.map((p) => [p.n, num(p.at, 6), num(p.gap, 3), p.lost].join(";"));
      await api.writeText(path, `trama;segundos;separacion_ms;faltan_antes\n${rows.join("\n")}\n`, "utf-8", "CRLF");
      toast("CSV guardado");
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }
}
