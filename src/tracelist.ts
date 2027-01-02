// Trazas: el resumen de arriba, los filtros y la lista de conversaciones.
import type { CallOutcome, CallRow, TraceKind, TraceSummary, Verdict } from "./api";
import { clock, count, mark, plain, span, VERDICT } from "./tracetext";
import { clear, h } from "./util";

/** Filas que se pintan de una vez; el resto, con «Ver más». */
const PAINT = 300;
const KINDS: [TraceKind, string, string][] = [
  ["llamada", "Llamadas", "Ninguna llamada"],
  ["register", "REGISTER", "Ningún REGISTER"],
  ["options", "OPTIONS", "Ningún OPTIONS"],
  ["suscripcion", "SUBSCRIBE y NOTIFY", "Ningún SUBSCRIBE ni NOTIFY"],
  ["otros", "Otros", "Nada"],
];
/** En el orden en que se enseñan: uno y varios. */
const OUTCOMES: [CallOutcome, string, string][] = [
  ["contestada", "contestada", "contestadas"],
  ["noContestada", "no contestada", "no contestadas"],
  ["cancelada", "cancelada", "canceladas"],
  ["ocupada", "ocupada", "ocupadas"],
  ["correcta", "correcta", "correctas"],
  ["pideClave", "sin contraseña válida", "sin contraseña válida"],
  ["rechazada", "rechazada", "rechazadas"],
  ["redirigida", "redirigida", "redirigidas"],
  ["error", "con error", "con error"],
  ["sinRespuesta", "sin respuesta", "sin respuesta"],
  ["cortada", "cortada", "cortadas"],
  ["aMedias", "a medias", "a medias"],
];
/** De peor a mejor: un grupo lleva la marca de lo peor que tiene dentro. */
const VERDICTS: Verdict[] = ["problema", "aviso", "noConcluyente", "neutro", "ok"];
const worst = (rows: CallRow[]) => VERDICTS.find((v) => rows.some((c) => c.verdict === v)) ?? "neutro";

type Group = { key: string; rows: CallRow[] };
type Item = { call: CallRow; inside: boolean } | Group;

export class CallList {
  search = h("input.input", { type: "search", placeholder: "Buscar número, IP o Call-ID", spellcheck: false, "aria-label": "Buscar llamadas" }) as HTMLInputElement;
  bar = h("div.tz-sum", { hidden: true });
  private kinds = h("div.tz-kinds", { role: "group", "aria-label": "Tipo de mensaje" });
  private list = h("div.tz-calls", { "aria-label": "Llamadas" });
  left = [this.search, this.kinds, this.list];
  private data: TraceSummary | null = null;
  private kind: TraceKind = "llamada";
  private outcome: CallOutcome | null = null;
  private verdict: Verdict | null = null;
  /** La avería repetida que se está mirando. */
  private cause = -1;
  private opened = new Set<string>();
  private limit = PAINT;
  private selected = -1;

  constructor(private pick: (index: number) => void) {
    this.search.addEventListener("input", () => this.change());
    this.list.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      const rows = [...this.list.querySelectorAll<HTMLElement>(".tz-call")];
      rows[rows.indexOf(document.activeElement as HTMLElement) + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
    });
  }

  /** Pinta la captura y dice cuál abrir: la primera que peor esté. */
  load(s: TraceSummary): number | null {
    this.data = s;
    this.bar.hidden = !s.calls.length;
    this.kind = KINDS.find(([k]) => s.calls.some((c) => c.kind === k))?.[0] ?? "llamada";
    this.paint();
    const mine = s.calls.filter((c) => c.kind === this.kind);
    const bad = worst(mine);
    return (mine.find((c) => c.verdict === bad) ?? mine[0])?.index ?? null;
  }

  mark(index: number) {
    this.selected = index;
    this.list.querySelectorAll<HTMLElement>(".tz-call").forEach((b) => {
      if (b.dataset.index === String(index)) b.setAttribute("aria-current", "true");
      else b.removeAttribute("aria-current");
    });
  }

  private change(what: { kind?: TraceKind; outcome?: CallOutcome | null; verdict?: Verdict | null; cause?: number } = {}) {
    Object.assign(this, what);
    this.limit = PAINT;
    this.paint();
  }

  private paint() {
    const s = this.data;
    if (!s) return;
    const words = plain(this.search.value).split(/\s+/).filter(Boolean);
    const found = s.calls.filter((c) => {
      const text = plain([c.from, c.to, c.callId, c.method, c.state, c.headline, ...c.ips].join(" "));
      return words.every((w) => text.includes(w));
    });
    const mine = found.filter((c) => c.kind === this.kind);
    this.paintKinds(found);
    this.paintBar(s, mine);
    const only = this.cause < 0 ? null : new Set(s.causes[this.cause]?.calls);
    this.paintList(mine.filter((c) => (!this.outcome || c.outcome === this.outcome) && (!this.verdict || c.verdict === this.verdict) && (!only || only.has(c.index))));
  }

  private paintKinds(found: CallRow[]) {
    clear(this.kinds);
    for (const [k, name] of KINDS) {
      if (k !== "llamada" && !this.data?.calls.some((c) => c.kind === k)) continue;
      const n = found.reduce((all, c) => all + (c.kind === k ? c.times : 0), 0);
      this.kinds.append(h("button.tz-chip", { type: "button", "aria-pressed": String(k === this.kind), onclick: () => this.change({ kind: k, outcome: null, verdict: null, cause: -1 }) },
        name, h("b", null, n.toLocaleString("es-ES"))));
    }
  }

  // ---------- resumen ----------

  private paintBar(s: TraceSummary, mine: CallRow[]) {
    clear(this.bar);
    const chip = (on: boolean, n: number, text: string, sign: HTMLElement | null, go: () => void) =>
      h("button.tz-chip", { type: "button", "aria-pressed": String(on), onclick: go }, sign, h("b", null, n.toLocaleString("es-ES")), text);
    const none = !this.outcome && !this.verdict && this.cause < 0;
    const results = OUTCOMES.map(([o, one, many]) => [o, one, many, mine.filter((c) => c.outcome === o).length] as const).filter(([o, , , n]) => n || o === this.outcome);
    const marks = [...VERDICTS].reverse().map((v) => [v, mine.filter((c) => c.verdict === v).length] as const).filter(([v, n]) => n || v === this.verdict);
    this.bar.append(h("div.tz-sum-row", null,
      h("div.tz-chips", { role: "group", "aria-label": "Qué pasó" },
        chip(none, mine.length, "en total", null, () => this.change({ outcome: null, verdict: null, cause: -1 })),
        ...results.map(([o, one, many, n]) => chip(o === this.outcome, n, n === 1 ? one : many, null, () => this.change({ outcome: o === this.outcome ? null : o }))))),
      h("div.tz-sum-row", null,
      h("div.tz-chips.tz-marks", { role: "group", "aria-label": "Diagnóstico" },
        ...marks.map(([v, n]) => chip(v === this.verdict, n, VERDICT[v][2].toLowerCase(), mark(VERDICT[v]), () => this.change({ verdict: v === this.verdict ? null : v })))),
        this.kind === "llamada" ? this.tally(s) : null));
    if (this.kind !== "llamada" || !s.causes.length) return;
    this.bar.append(h("div.tz-sum-row.tz-facts", null,
      ...s.causes.slice(0, 3).map((c, i) => h("button.tz-cause", { type: "button", "aria-pressed": String(i === this.cause), title: "Ver solo estas llamadas", onclick: () => this.change({ cause: i === this.cause ? -1 : i }) },
        mark(c.level === "problema" ? VERDICT.problema : VERDICT.aviso), c.text))));
  }

  /** El cuadre: cada INVITE inicial es una llamada o no se ha podido leer. */
  private tally({ invites: v }: TraceSummary): HTMLElement {
    const lost = v.initial - v.calls - v.unreadable;
    const text = [`${v.initial.toLocaleString("es-ES")} INVITE ${v.initial === 1 ? "inicial" : "iniciales"}`, count(v.calls, "llamada", "llamadas")];
    if (v.unreadable) text.push(v.unreadable === 1 ? "1 que no se ha podido leer" : `${v.unreadable.toLocaleString("es-ES")} que no se han podido leer`);
    if (lost) text.push(`no cuadra: ${lost > 0 ? "faltan" : "sobran"} ${Math.abs(lost)}`);
    if (v.late) text.push(v.late === 1 ? "1 llamada más que empezó antes de la captura" : `${v.late} llamadas más que empezaron antes de la captura`);
    const again = v.retries ? ` Además hay ${count(v.retries, "INVITE repetido", "INVITE repetidos")} con la contraseña o con otra oferta: son de la misma llamada.` : "";
    return h("span.tz-tally", { class: lost ? "bad" : v.unreadable ? "warn" : "", title: `Cada INVITE que abre una llamada tiene su fila.${again}` },
      lost ? mark(VERDICT.problema) : v.unreadable ? mark(VERDICT.aviso) : null, text.join(" · "));
  }

  // ---------- lista ----------

  private paintList(rows: CallRow[]) {
    clear(this.list);
    if (!rows.length) {
      const name = KINDS.find(([k]) => k === this.kind)?.[2];
      this.list.append(h("p.tz-none.meta", null, this.search.value.trim() ? "Nada coincide con la búsqueda." : `${name} con ese filtro.`));
    }
    const items: Item[] = this.kind === "llamada" ? rows.map((call) => ({ call, inside: false })) : this.group(rows);
    items.slice(0, this.limit).forEach((x) => this.list.append("rows" in x ? this.pack(x) : this.row(x.call, x.inside)));
    const left = items.length - this.limit;
    if (left > 0) this.list.append(h("button.btn.small.tz-more", { type: "button", onclick: () => { this.limit += PAINT; this.paint(); } }, `Ver más (quedan ${left.toLocaleString("es-ES")})`));
  }

  /** Lo mismo entre los mismos dos equipos es una fila que se abre. */
  private group(rows: CallRow[]): Item[] {
    const by = new Map<string, CallRow[]>();
    for (const c of rows) {
      const key = [c.method, ...c.ips.slice(0, 2).sort(), c.method === "REGISTER" ? c.from : ""].join(" ");
      const all = by.get(key);
      if (all) all.push(c);
      else by.set(key, [c]);
    }
    return [...by].flatMap(([key, all]): Item[] => {
      if (all.length === 1) return [{ call: all[0], inside: false }];
      return [{ key, rows: all }, ...(this.opened.has(key) ? all.map((call) => ({ call, inside: true })) : [])];
    });
  }

  private pack({ key, rows }: Group): HTMLElement {
    const on = this.opened.has(key);
    const c = rows[0], last = rows[rows.length - 1];
    const times = rows.reduce((n, r) => n + r.times, 0), failed = rows.reduce((n, r) => n + r.failed, 0);
    return h("button.tz-call.tz-pack", { type: "button", "aria-expanded": String(on), onclick: () => {
      if (!this.opened.delete(key)) this.opened.add(key);
      this.paint();
      this.list.querySelector<HTMLElement>(`.tz-pack[data-key="${CSS.escape(key)}"]`)?.focus();
    }, "data-key": key },
      mark(VERDICT[worst(rows)]),
      h("span.tz-who", null, h("b", null, c.method === "REGISTER" && c.from ? `REGISTER ${c.from}` : c.ips.slice(0, 2).join(" ↔ ")),
        h("span.tz-state", null, `${times.toLocaleString("es-ES")} ${c.method} · ${failed ? `${failed.toLocaleString("es-ES")} ${failed === 1 ? "falló" : "fallaron"}` : "ninguno falló"}`),
        h("small", null, on ? "▾ Ocultar" : "▸ Ver uno a uno")),
      h("span.tz-when", null, clock(c.start), h("small", null, `a ${clock(last.start)}`)));
  }

  private row(c: CallRow, inside: boolean): HTMLElement {
    const state = [c.state, c.talk === null ? "" : span(c.talk), c.times > 1 ? `${c.times} en total${c.failed ? `, ${c.failed} con fallo` : ""}` : ""].filter(Boolean).join(" · ");
    return h("button.tz-call", { type: "button", class: inside ? "inside" : "", "data-index": String(c.index), "aria-current": c.index === this.selected ? "true" : undefined, onclick: () => this.pick(c.index) },
      mark(VERDICT[c.verdict]),
      h("span.tz-who", null,
        h("b", null, c.call ? `${c.from || "?"} → ${c.to || "?"}` : `${c.method} ${c.from || c.to}`),
        h("span.tz-state", null, state),
        c.headline && c.headline !== c.state ? h("small", null, c.headline) : null),
      h("span.tz-when", null, clock(c.start)));
  }
}
