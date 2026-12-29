// 2.0: conexión con pasos visibles (eventos «conn-step» del backend).
// 2.5: «red → equipo → usuario → terminal», con lo que tarda cada uno. 2.9: en una
// bandeja del armario, con un piloto por paso. Si uno falla, los pasos se paran ahí.
// Si falla, el paso dice el motivo y qué hacer, con Reintentar y Ver detalles
// (diagnóstico paso a paso: nombre, red, puerto y servicio).
import { logoDraw } from "./logo";
import { displayName } from "./names";
import { stripClient } from "./group";
import { listen } from "@tauri-apps/api/event";
import { api, Conn } from "./api";
import { app } from "./app";
import { I } from "./icons";
import { flyToTab, fxOn } from "./effects";
import { islaDrop, islaFlash, islaPut } from "./isla";
import { connKind, kindSvg } from "./conntype";
import { hopConn } from "./route";
import { clear, errMsg, h, svg } from "./util";

type StepId = "route" | "host" | "auth" | "ready";
type State = "wait" | "run" | "ok" | "fail" | "skip";
interface StepEv { id: string; step: StepId; state: "run" | "ok" | "fail"; text: string }

const views = new Set<ConnSteps>();
listen<StepEv>("conn-step", (e) => views.forEach((v) => v.onStep(e.payload)));

const ORDER: StepId[] = ["route", "host", "auth", "ready"];
const LABEL: Record<StepId, string> = { route: "Red", host: "Equipo", auth: "Usuario", ready: "Terminal" };
const secs = (ms: number) => `${Math.max(0.1, ms / 1000).toFixed(1).replace(".", ",")} s`;

export class ConnSteps {
  el: HTMLElement;
  private list: HTMLElement;
  private after: HTMLElement;
  private sub: HTMLElement;
  private actions: HTMLElement;
  private diag: HTMLElement;
  private steps = new Map<StepId, { state: State; text: string; at: number; ms: number }>();

  private draw: HTMLElement;

  constructor(private conn: Conn, private opts: { onRetry: () => void; onCancel?: () => void; /** Pestaña a la que vuela el logo al conectar. */ tab?: number; /** Vuelve tras un corte. */ again?: boolean }) {
    this.list = h("ol.cs-list");
    this.after = h("div.cs-after");
    this.sub = h("div.cs-sub");
    this.actions = h("div.cs-actions");
    this.diag = h("div.cs-diag");
    this.draw = h("div.cs-logo", null, svg(logoDraw()));
    this.el = h("div.cs-wrap", { role: "status", "aria-live": "polite" },
      this.draw,
      h("div.cs-card", null,
        h("div.cs-title", null, this.name()),
        this.sub, this.list, this.after, this.diag));
  }

  /** Empieza (o vuelve a empezar) a conectar. */
  start() {
    views.add(this);
    this.t0 = performance.now();
    const via = this.viaName();
    this.sub.textContent = this.where();
    const step = (state: State, text: string) => ({ state, text, at: performance.now(), ms: 0 });
    this.steps.clear();
    this.steps.set("route", step(via ? "run" : "skip", via ? "Pasa por aquí" : "Directa"));
    this.steps.set("host", step(via ? "wait" : "run", `Puerto ${this.conn.port}`));
    this.steps.set("auth", step("wait", this.conn.user ? `${this.conn.user}${this.conn.auth === "key" ? ", con la clave" : this.conn.auth === "agent" ? ", con el agente SSH" : this.conn.secretSource === "bitwarden" ? ", desde Bitwarden" : ""}` : ""));
    this.steps.set("ready", step("wait", ""));
    clear(this.diag);
    this.near = null;
    this.run++;
    this.render();
    this.tell();
  }

  private viaName(): string {
    return displayName(hopConn(this.conn)?.name || "");
  }
  private client = () => displayName((this.conn.group || "").split("/")[0].trim());
  private name = () => stripClient(displayName(this.conn.name), this.client());
  private where = () => [this.client(), `${this.conn.host}${this.conn.port === 22 ? "" : `:${this.conn.port}`}`].filter(Boolean).join(", ");
  /** El primer punto es por lo que se pasa, y el segundo, el equipo. */
  private label = (id: StepId) => (id === "route" ? this.viaName() : id === "host" ? this.name() : "") || LABEL[id];

  onStep(e: StepEv) {
    if (e.id !== this.conn.id || !this.el.isConnected) return;
    const s = this.steps.get(e.step);
    if (!s) return;
    if (e.state === "run" && s.state !== "run") s.at = performance.now();
    if (e.state === "ok" && s.state !== "ok") s.ms = performance.now() - s.at;
    s.state = e.state;
    if (e.text && e.state === "fail") s.text = e.text;
    // Lo anterior ya pasó.
    const order = ORDER;
    const i = order.indexOf(e.step);
    for (const k of order.slice(0, i)) {
      const p = this.steps.get(k)!;
      if (p.state === "run" || p.state === "wait") p.state = "ok";
    }
    if (e.state === "ok" && i + 1 < order.length) {
      const n = this.steps.get(order[i + 1])!;
      if (n.state === "wait") {
        n.state = "run";
        n.at = performance.now();
      }
    }
    if (e.step === "host" && e.state === "ok") s.text = "Responde";
    this.render();
    if (e.state !== "fail") this.tell();
  }

  private t0 = 0;
  private get islaId() {
    return `con:${this.opts.tab ?? this.conn.id}`;
  }
  /** 2.6: los mismos pasos, en la isla. */
  private tell() {
    const real = ORDER.filter((k) => this.steps.get(k)?.state !== "skip");
    const ok = real.filter((k) => this.steps.get(k)?.state === "ok").length;
    const run = real.find((k) => this.steps.get(k)?.state === "run");
    const sub = run === "route" ? `Por ${this.viaName()}` : run === "auth" ? (this.conn.secretSource === "bitwarden" ? "Acceso desde Bitwarden" : "Comprobando el acceso") : run === "ready" ? "Abriendo la terminal" : "Buscando el equipo";
    islaPut({ id: this.islaId, icon: kindSvg(connKind(this.conn)), tone: "ok", rank: 7, title: `Conectando con ${this.name()}`, short: this.name(), sub, ring: Math.min(1, (ok + 0.35) / real.length) });
  }

  /** Ha fallado: marca el paso en curso (o el que diga el código de error) con el motivo. */
  fail(reason: string, code = "") {
    islaDrop(this.islaId);
    const mine = app.ws.allTabs().find((t) => t.id === this.opts.tab);
    if (mine && mine.group?.active !== mine) islaFlash({ icon: I.alert, tone: "bad", title: `${this.name()} no ha conectado`, actions: [["Ver", () => app.ws.activate(mine)]] }, 7000);
    let at: StepId | undefined = (["route", "host", "auth", "ready"] as StepId[]).find((k) => this.steps.get(k)?.state === "fail");
    if (at) {
      // El backend ya dijo qué paso falló: los siguientes vuelven a «pendiente».
      const s = this.steps.get(at)!;
      if (reason) s.text = reason;
      this.why = code;
      this.render();
      if (at === "host") this.compare();
      return;
    }
    if (code === "auth_failed" || code === "need_secret" || code === "locked") at = "auth";
    else if (code === "via_dest" || code === "timeout" || code === "connect" || code === "unreachable") at = "host";
    else if (code === "need_jump" || code === "hop_down") at = "route";
    if (!at) at = (["route", "host", "auth", "ready"] as StepId[]).find((k) => this.steps.get(k)?.state === "run") || "host";
    this.why = code;
    const s = this.steps.get(at)!;
    s.state = "fail";
    s.text = reason || "No se ha conectado";
    this.render();
    if (at === "host") this.compare();
  }

  /** Si no contesta, se prueban los demás equipos del cliente: ¿es este o es la red? */
  private near: HTMLElement | null = null;
  private run = 0;
  private async compare() {
    if (!/^(timeout|connect|unreachable|via_dest)$/.test(this.why)) return;
    const run = this.run;
    const el = await import("./reach").then((m) => m.compare(this.conn)).catch(() => null);
    if (!el || run !== this.run || !this.el.isConnected) return;
    this.near = el;
    const hint = this.after.querySelector(".cs-hint");
    if (hint) hint.replaceWith(el);
    else this.after.querySelector(".cs-why")?.after(el);
  }

  /** Conectado: se quita. */
  done() {
    views.delete(this);
    islaDrop(this.islaId);
    islaFlash({ icon: I.check, tone: "ok", title: this.opts.again ? `${this.name()} ha vuelto` : `${this.name()}, dentro`, sub: secs(performance.now() - this.t0) });
    for (const s of this.steps.values()) if (s.state !== "skip") s.state = "ok";
    this.render();
    const { tab, again } = this.opts;
    if (fxOn() && this.draw.offsetWidth) {
      // 2.3.1: el logo se termina y vuela a su pestaña (o crece y se va, si vuelve de un corte).
      this.el.classList.add("finish");
      this.el.style.pointerEvents = "none";
      if (again) this.el.querySelector(".cs-title")!.textContent = "Conexión recuperada";
      setTimeout(() => {
        const flew = !again && tab !== undefined && flyToTab(this.draw.firstElementChild, tab);
        this.el.classList.add(flew ? "fly" : "back");
        this.el.style.opacity = "0";
        setTimeout(() => this.el.remove(), 380);
      }, again ? 550 : 300);
      return;
    }
    // 2.3: el logo se completa y se desvanece encima de la terminal, que ya funciona debajo.
    this.el.classList.add("done");
    setTimeout(() => this.el.remove(), matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 650);
  }

  dispose() {
    views.delete(this);
    islaDrop(this.islaId);
    this.el.remove();
  }

  private askAI() {
    const failed = [...this.steps].find(([, s]) => s.state === "fail");
    const lines = [...this.steps].map(([id, s]) => `${LABEL[id]}: ${s.state === "ok" ? "bien" : s.state === "fail" ? "FALLA" : s.state === "run" ? "en curso" : "sin hacer"}${s.text ? ` (${s.text})` : ""}`);
    const diag = this.diag.textContent?.trim();
    import("./aiprompt").then((m) => m.askAI({
      what: `Conectar por SSH a un equipo (falla en el paso «${failed ? LABEL[failed[0]] : "?"}»)`,
      error: failed?.[1].text || "",
      context: lines.join("\n") + (diag ? `\n\nDiagnóstico de red:\n${diag}` : ""),
      conn: this.conn,
    }));
  }

  private why = "";
  private hint(id: StepId): string {
    if (this.why === "via_dest" || (id === "route" && (this.why === "need_jump" || this.why === "hop_down"))) return "";
    if (id === "host") return "¿Está conectada la VPN del cliente? ¿Es correcta la IP? «Ver detalles» comprueba la red paso a paso.";
    if (id === "auth") return this.conn.secretSource === "bitwarden" ? "Revisa la entrada de Bitwarden de esta conexión (usuario y contraseña) o escríbela a mano al reintentar." : "Revisa el usuario y la contraseña o la clave.";
    if (id === "route") return "El equipo intermedio (bastión o SSH del cliente) no está disponible.";
    return "";
  }

  /** 2.3: el logo avanza con los pasos de verdad; si uno falla, se queda ahí. */
  private paintLogo() {
    const order: StepId[] = ["route", "host", "auth", "ready"];
    const real = order.filter((k) => this.steps.get(k)?.state !== "skip");
    const ok = real.filter((k) => this.steps.get(k)?.state === "ok").length;
    const run = real.some((k) => this.steps.get(k)?.state === "run");
    const p = real.length ? Math.min(1, (ok + (run ? 0.35 : 0)) / real.length) : 0;
    const el = this.draw.firstElementChild as SVGElement | null;
    el?.style.setProperty("--p", String(p));
    el?.classList.toggle("full", p >= 1);
    el?.classList.toggle("fail", order.some((k) => this.steps.get(k)?.state === "fail"));
  }

  private render() {
    this.paintLogo();
    clear(this.list);
    clear(this.actions);
    clear(this.after);
    // Lo que ha pasado antes del fallo, con su tiempo; lo de después, apagado.
    for (const [id, s] of this.steps) {
      const ok = s.state === "ok" || s.state === "skip";
      this.list.appendChild(h(`li.cs-step.${s.state === "skip" ? "ok" : s.state}`, { "aria-label": `${this.label(id)}: ${ok ? "bien" : s.state === "fail" ? "ha fallado" : s.state === "run" ? "en curso" : "pendiente"}` },
        h("i"), h("b", null, this.label(id)),
        s.text && s.state !== "fail" ? h("span", null, s.text) : null,
        s.state === "fail" ? h("span", null, "Aquí se ha parado") : null,
        ok && s.ms ? h("small", null, secs(s.ms)) : null));
    }
    const bad = [...this.steps].find(([, s]) => s.state === "fail");
    const failed = !!bad;
    if (bad) this.after.append(h("p.cs-why", { role: "alert" }, bad[1].text), this.near || (this.hint(bad[0]) ? h("p.cs-hint", null, this.hint(bad[0])) : ""), this.actions);
    else if (this.opts.onCancel) this.after.append(h("button.btn", { type: "button", onclick: () => this.opts.onCancel!() }, "Cancelar"));
    if (failed) {
      this.actions.append(...[
        h("button.btn.primary.small", { onclick: () => this.opts.onRetry() }, svg(I.retry), "Reintentar"),
        // 2.4: apagado o reiniciando: esperar y entrar en cuanto conteste.
        this.steps.get("host")?.state === "fail" || this.steps.get("route")?.state === "fail"
          ? h("button.btn.small", { onclick: () => this.wait() }, "Conectar cuando responda") : null,
        this.conn.secretSource === "bitwarden" && this.steps.get("auth")?.state === "fail"
          ? h("button.btn.small", { onclick: () => import("./bwkey").then((m) => m.keyMenu(innerWidth / 2 - 150, 120)) }, svg(I.key), "Bitwarden")
          : null,
        h("button.btn.ghost.small", { onclick: () => this.diagnose() }, "Ver detalles"),
        // 2.1: texto anonimizado para pegar en una IA.
        h("button.btn.ghost.small", { onclick: () => this.askAI() }, "Preguntar a la IA")].filter((x): x is HTMLElement => !!x));
    }
  }

  private async wait() {
    const w = await import("./waitfor");
    w.waitFor(this.conn, () => (this.el.isConnected ? this.opts.onRetry() : w.openAgain(this.conn)));
    clear(this.actions);
    this.actions.append(h("span.muted", null, "Esperando a que responda. Se conectará en cuanto lo haga. "), h("button.btn.ghost.small", { onclick: () => { w.stopWaiting(this.conn.id); this.render(); } }, "Dejar de esperar"));
  }

  /** Diagnóstico de la conexión paso a paso (sin enviar contraseñas). */
  async diagnose() {
    clear(this.diag);
    this.diag.append(h("div.cs-diag-head", null, "Diagnóstico", h("span.cs-spin")));
    try {
      const steps = await api.connDiagnose(this.conn.id);
      clear(this.diag);
      this.diag.append(h("div.cs-diag-head", null, "Diagnóstico"),
        ...steps.map((d) => h(`div.cs-drow.${d.skipped ? "skip" : d.ok ? "ok" : "fail"}`, null,
          h("span.cs-dmark", null, d.skipped ? "–" : d.ok ? "✓" : "✗"),
          h("span.cs-dname", null, d.name),
          h("span.cs-ddetail", null, d.detail + (d.ms ? ` · ${d.ms} ms` : "")),
          d.hint ? h("div.cs-dhint", null, d.hint) : null)));
    } catch (e) {
      clear(this.diag);
      this.diag.append(h("div.cs-hint", null, errMsg(e)));
    }
  }
}
