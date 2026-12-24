// 2.0: conexión con pasos visibles. Mientras conecta, en lugar de la pantalla
// negra, una lista centrada «VPN/túnel → equipo → autenticación → listo» con
// cada paso en curso, correcto o fallido (eventos «conn-step» del backend).
// Si falla, el paso dice el motivo y qué hacer, con Reintentar y Ver detalles
// (diagnóstico paso a paso: nombre, red, puerto y servicio).
import { logoDraw } from "./logo";
import { displayName } from "./names";
import { listen } from "@tauri-apps/api/event";
import { api, Conn } from "./api";
import { I } from "./icons";
import { flyToTab, fxOn } from "./effects";
import { wayOut } from "./mv";
import { hopConn } from "./route";
import { clear, errMsg, h, svg } from "./util";

type StepId = "route" | "host" | "auth" | "ready";
type State = "wait" | "run" | "ok" | "fail" | "skip";
interface StepEv { id: string; step: StepId; state: "run" | "ok" | "fail"; text: string }

const views = new Set<ConnSteps>();
listen<StepEv>("conn-step", (e) => views.forEach((v) => v.onStep(e.payload)));

const LABEL: Record<StepId, string> = { route: "VPN / túnel", host: "Equipo", auth: "Autenticación", ready: "Listo" };

export class ConnSteps {
  el: HTMLElement;
  private list: HTMLElement;
  private sub: HTMLElement;
  private actions: HTMLElement;
  private diag: HTMLElement;
  private steps = new Map<StepId, { state: State; text: string }>();
  private t0 = 0;

  private draw: HTMLElement;

  constructor(private conn: Conn, private opts: { onRetry: () => void; icon?: string; /** Pestaña a la que vuela el logo al conectar. */ tab?: number; /** Vuelve tras un corte. */ again?: boolean }) {
    this.list = h("ol.cs-list");
    this.sub = h("div.cs-sub");
    this.actions = h("div.cs-actions");
    this.diag = h("div.cs-diag");
    this.draw = h("div.cs-logo", null, svg(logoDraw()));
    this.el = h("div.cs-wrap", { role: "status", "aria-live": "polite" },
      this.draw,
      h("div.cs-card", null,
        h("div.cs-head", null, h("div.cs-title", null, displayName(conn.name))),
        this.sub, this.list, this.diag));
  }

  /** Empieza (o vuelve a empezar) a conectar. */
  start() {
    views.add(this);
    this.t0 = performance.now();
    const via = this.viaName();
    this.sub.textContent = `${this.conn.user ? this.conn.user + "@" : ""}${this.conn.host}:${this.conn.port}${via ? " · por " + via : ""}`;
    this.steps.clear();
    this.steps.set("route", { state: via ? "run" : "skip", text: via ? `Abriendo el paso por ${via}…` : "Conexión directa (la VPN del cliente debe estar conectada)" });
    this.steps.set("host", { state: via ? "wait" : "run", text: `${this.conn.host}:${this.conn.port}` });
    this.steps.set("auth", { state: "wait", text: "" });
    this.steps.set("ready", { state: "wait", text: "" });
    clear(this.diag);
    this.render();
  }

  private viaName(): string {
    return hopConn(this.conn)?.name || "";
  }

  onStep(e: StepEv) {
    if (e.id !== this.conn.id || !this.el.isConnected) return;
    const s = this.steps.get(e.step);
    if (!s) return;
    // 2.4: el camino puede encontrarse sobre la marcha (ruta automática).
    const via = this.viaName();
    this.sub.textContent = `${this.conn.user ? this.conn.user + "@" : ""}${this.conn.host}:${this.conn.port}${via ? " · por " + displayName(via) : ""}`;
    s.state = e.state;
    if (e.text) s.text = e.text;
    // Lo anterior ya pasó.
    const order: StepId[] = ["route", "host", "auth", "ready"];
    const i = order.indexOf(e.step);
    for (const k of order.slice(0, i)) {
      const p = this.steps.get(k)!;
      if (p.state === "run" || p.state === "wait") p.state = "ok";
    }
    if (e.state === "ok" && i + 1 < order.length) {
      const n = this.steps.get(order[i + 1])!;
      if (n.state === "wait") n.state = "run";
    }
    if (e.step === "host" && e.state === "ok") s.text = `${this.conn.host} responde en el puerto ${this.conn.port} · ${Math.round(performance.now() - this.t0)} ms`;
    this.render();
  }

  /** Ha fallado: marca el paso en curso (o el que diga el código de error) con el motivo. */
  fail(reason: string, code = "") {
    let at: StepId | undefined = (["route", "host", "auth", "ready"] as StepId[]).find((k) => this.steps.get(k)?.state === "fail");
    if (at) {
      // El backend ya dijo qué paso falló: los siguientes vuelven a «pendiente».
      const s = this.steps.get(at)!;
      if (reason) s.text = reason;
      this.why = code;
      this.render();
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
  }

  /** Conectado: se quita. */
  done() {
    views.delete(this);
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
    let failed = false;
    for (const [id, s] of this.steps) {
      if (s.state === "skip" && id === "route" && !this.steps.get("route")!.text) continue;
      const mark = s.state === "ok" ? svg(CHECK) : s.state === "fail" ? svg(CROSS) : s.state === "run" ? h("span.cs-spin") : null;
      const li = h(`li.cs-step.${s.state}`, null,
        h("span.cs-dot", null, mark),
        h("div.cs-body", null,
          h("div.cs-name", null, LABEL[id]),
          s.text ? h("div.cs-text", null, s.text) : null,
          s.state === "fail" && this.hint(id) ? h("div.cs-hint", null, this.hint(id)) : null,
          s.state === "fail" ? this.actions : null));
      if (s.state === "fail") failed = true;
      this.list.appendChild(li);
    }
    if (failed) {
      this.actions.append(...[
        h("button.btn.primary.small", { onclick: () => this.opts.onRetry() }, svg(I.retry), "Reintentar"),
        ...(this.steps.get("host")?.state === "fail" || this.steps.get("route")?.state === "fail" ? wayOut(this.conn, this.opts.onRetry) : []),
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

const CHECK = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 5 5 9-10"/></svg>';
const CROSS = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>';
