// Trazas: la frase principal, el flujo SIP y las bandas de audio de una
// llamada. Lo que viene de la captura se pinta siempre como texto.
import type { Absent, Band, BandKind, Bands, CallDetail, CallRow, FlowMessage } from "./api";
import { clock, count, dec, findMark, mark, span, VERDICT } from "./tracetext";
import { h } from "./util";

/** Qué pasó, entre qué equipos y cuándo. */
export function lead(d: CallDetail, c: CallRow): HTMLElement[] {
  const f = d.findings.find((x) => x.level !== "info" || !x.conclusive);
  if (!f) return [mark(VERDICT[c.verdict]), h("div", null, h("h2", null, c.headline || c.state), h("p", null, [c.headline === c.state ? "" : c.state, c.ips.slice(0, 2).join(" y "), clock(c.start)].filter(Boolean).join(" · ")))];
  const last = d.messages.find((m) => m.n === f.messages[f.messages.length - 1]);
  // Lo que es del audio, entre los equipos por los que va el audio.
  const media = d.streams[0] && [d.streams[0].src, d.streams[0].dst].map((x) => x.slice(0, x.lastIndexOf(":")));
  const [a, b] = f.absent?.src ? [f.absent.src, f.absent.dst] : last ? [last.src, last.dst] : media ?? c.ips;
  const when = f.at === null ? clock(c.start) : `a las ${clock(c.start + f.at)}${f.at >= 0.05 ? `, ${dec(f.at)} s después de empezar` : ", nada más empezar"}`;
  return [mark(findMark(f)), h("div", null, h("h2", null, f.title), h("p", null, [c.state, a && b ? `entre ${a} y ${b}` : "", when].filter(Boolean).join(" · ")))];
}

// ---------- flujo ----------

/** Un mensaje y los que lo repiten justo detrás. */
type Pile = { m: FlowMessage; rest: FlowMessage[] };

function piles(all: FlowMessage[]): Pile[] {
  const out: Pile[] = [];
  for (const m of all) {
    const p = out[out.length - 1];
    if (p && (m.repeated || m.copy) && m.label === p.m.label && m.src === p.m.src && m.dst === p.m.dst) p.rest.push(m);
    else out.push({ m, rest: [] });
  }
  return out;
}

/** «200 OK repetido 6 veces en 31 s». */
function told({ m, rest }: Pile): string {
  const again = rest.filter((x) => x.repeated), copies = rest.filter((x) => x.copy && !x.repeated).length;
  const secs = again.length ? again[again.length - 1].at - m.at : 0;
  return [
    again.length ? `${m.label} repetido ${count(again.length, "vez", "veces")} en ${secs < 10 ? dec(secs) : Math.round(secs)} s` : "",
    copies ? `la captura ${again.length ? "además " : ""}lo vio ${count(copies + 1, "vez", "veces")}` : "",
  ].filter(Boolean).join("; ");
}

export function flowRows(d: CallDetail, show: (m: FlowMessage) => void): HTMLElement[] {
  const n = Math.max(d.parties.length, 1);
  const where = (ip: string) => d.parties.findIndex((p) => p.ip === ip);
  const at = (ip: string) => ((Math.max(where(ip), 0) + 0.5) / n) * 100;
  const arrow = (src: string, dst: string, ...what: (HTMLElement | null)[]) => {
    const a = at(src), b = at(dst);
    const box = a === b ? { left: `calc(${a}% - 70px)`, width: "140px" } : { left: `${Math.min(a, b)}%`, width: `${Math.abs(a - b)}%` };
    return h("span.tz-lane", null, h("span.tz-arrow", { style: box, class: a === b ? "self" : b > a ? "right" : "left" }, ...what));
  };
  const row = (m: FlowMessage, piled: boolean) => h(`button.tz-m.k-${m.kind}`, {
    type: "button", "data-n": String(m.n), title: `Paquete ${m.frame} · ${m.src}:${m.srcPort} → ${m.dst}:${m.dstPort}`, class: m.repeated || piled ? "again" : "", onclick: () => show(m),
  }, h("span.tz-at", null, `${dec(m.at, 3)} s`),
    arrow(m.src, m.dst,
      h("span.tz-label", null, m.label, m.repeated ? h("i", null, " repetido") : m.copy ? h("i", null, " visto otra vez") : null),
      m.sdp ? h("span.tz-sdp", null, m.sdp) : null));
  const gap = (x: Absent, sure: boolean) => h("div.tz-gap", { "data-after": String(x.after), class: sure ? "" : "unsure" }, h("span.tz-at"),
    where(x.src) >= 0 && where(x.dst) >= 0
      ? arrow(x.src, x.dst, h("span.tz-label", null, mark(sure ? VERDICT.problema : VERDICT.noConcluyente), x.label))
      : h("span.tz-lane", null, h("span.tz-arrow.wide", null, h("span.tz-label", null, mark(sure ? VERDICT.problema : VERDICT.noConcluyente), x.label))));

  const gaps = d.findings.flatMap((f) => (f.absent ? [[f.absent, f.conclusive] as const] : []));
  const rows: HTMLElement[] = [];
  for (const p of piles(d.messages)) {
    const real = p.rest.some((m) => m.repeated);
    rows.push(row(p.m, real));
    // Un solo repetido se ve; varios, plegados.
    if (p.rest.length > 1 || (p.rest.length && !real)) {
      const inner = h("div", { hidden: true }, ...p.rest.map((m) => row(m, false)));
      const text = told(p);
      const fold = h("button.tz-fold", { type: "button", "aria-expanded": "false", class: real ? "" : "copy", onclick: () => {
        inner.hidden = !inner.hidden;
        fold.setAttribute("aria-expanded", String(!inner.hidden));
      } }, h("span.tz-at"), h("span.tz-fold-text", null, real ? mark(["warn", "↻", "Repetido"]) : null, text, h("u", null)));
      rows.push(fold, inner);
    } else rows.push(...p.rest.map((m) => row(m, false)));
    const end = (p.rest[p.rest.length - 1] ?? p.m).n;
    gaps.filter(([x], i) => x.after >= p.m.n && x.after <= end && gaps.findIndex(([y]) => y.label === x.label && y.after === x.after) === i).forEach(([x, sure]) => rows.push(gap(x, sure)));
  }
  return [h("div.tz-canvas", { style: { "--n": String(n) } },
    h("div.tz-heads", null, h("span.tz-at"), h("div.tz-lane", null, ...d.parties.map((p) => h("div.tz-party", { title: p.agent || undefined }, h("b", null, p.ip), h("small", null, p.role || p.agent))))),
    h("div.tz-rows", null, h("div.tz-lines", { "aria-hidden": "true" }, ...d.parties.map((p) => h("i", { style: { left: `${at(p.ip)}%` } }))), ...rows),
    d.more ? h("p.tz-none.meta", null, `Hay ${count(d.more, "mensaje", "mensajes")} más que no se enseñan. Para verlos todos, abre la captura con su programa.`) : null)];
}

// ---------- audio ----------

const BAND: Record<BandKind, string> = { sonido: "sonido", bajo: "sonido muy bajo", silencio: "silencio", confort: "silencio de ahorro", sinOir: "no se puede oír", corte: "no llega nada", espera: "en espera" };

/** Una banda por sentido, con la misma escala, para ver cuándo se oye algo. */
export function audioBands(b: Bands, d: CallDetail): HTMLElement[] {
  const long = Math.max(b.to - b.from, 0.01);
  const pos = (t: number) => `${((Math.min(Math.max(t, b.from), b.to) - b.from) / long) * 100}%`;
  const time = (t: number) => (long < 60 ? `${dec(t)} s` : span(t));
  const lane = (who: string, all: Band[]) => {
    const sum = new Map<BandKind, number>();
    all.forEach((x) => sum.set(x.kind, (sum.get(x.kind) ?? 0) + x.to - x.from));
    const text = [...sum].sort((x, y) => y[1] - x[1]).slice(0, 2).map(([k, s]) => `${BAND[k]} ${long < 60 ? `${dec(s)} s` : span(s)}`).join(" · ");
    return h("div.tz-band", null, h("span", null, h("b", null, who), h("small", { title: text }, text)),
      h("div.tz-band-track", { role: "img", "aria-label": `${who}: ${text}` }, ...all.map((x) => h(`i.b-${x.kind}`, {
        title: `${BAND[x.kind]}, de ${time(x.from)} a ${time(x.to)}`, style: { left: pos(x.from), width: `${((x.to - x.from) / long) * 100}%` },
      }, (x.to - x.from) / long > 0.18 && x.kind !== "sonido" ? BAND[x.kind] : "")), moment()));
  };
  const at = d.findings[0]?.at ?? null;
  const moment = () => (at !== null && d.findings[0].level !== "info" && at > b.from && at < b.to ? h("em", { style: { left: pos(at) }, title: `${d.findings[0].title}: ${time(at)}` }) : null);
  const kinds = (Object.keys(BAND) as BandKind[]).filter((k) => [...b.caller, ...b.callee].some((x) => x.kind === k));
  return [lane("Llamante", b.caller), lane("Llamado", b.callee),
    h("div.tz-band-foot", null, h("span", null, time(b.from)), h("span.tz-legend", null, ...kinds.map((k) => h("span", null, h(`i.b-${k}`), BAND[k]))), h("span", null, time(b.to)))];
}
