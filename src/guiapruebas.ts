// «Guía de pruebas»: qué probar de la versión nueva, con lo ya probado marcado.
// Cada apartado es un archivo de src/guia/ (ver LEEME.md): añadir uno no toca este.
import { api } from "./api";
import { app } from "./app";
import { writeClip } from "./clip";
import { I } from "./icons";
import { CustomTab } from "./tabs";
import { ask, toast } from "./ui";
import { clear, debounce, errMsg, h, svg } from "./util";

interface Test { titulo: string; pasos: string[]; sifalla?: string }
interface Section { titulo: string; intro?: string; pruebas: Test[] }
interface Mark { r?: "ok" | "ko"; nota?: string }

const files = (import.meta as unknown as { glob: (p: string, o: object) => Record<string, Section> }).glob("./guia/*.json", { eager: true, import: "default" });
const sections: [string, Section][] = Object.keys(files).sort().map((k) => [k.replace(/^.*\/\d*-?|\.json$/g, ""), files[k]]);
const all = sections.flatMap(([area, s]) => s.pruebas.map((t) => ({ id: `${area}/${t.titulo}`, s, t })));

const STORE = "guia-pruebas";

class GuideTab extends CustomTab {
  type = "panel" as const;
  el = h("div.guia", { tabindex: "-1" });
  private marks: Record<string, Mark> = {};
  private loaded = false;
  private pending = false;
  private save = debounce(() => this.flush(), 400);
  constructor() {
    super();
    api.loadStore<Record<string, Mark>>(STORE).then((m) => { if (m && typeof m === "object") this.marks = m; }, (e) => toast(`No se ha podido leer lo que tenías marcado: ${errMsg(e)}`, "error"))
      .finally(() => { this.loaded = true; this.render(); });
  }
  title() {
    return "Guía de pruebas";
  }
  key() {
    return "guide";
  }
  color() {
    return "";
  }
  icon() {
    return I.check;
  }
  async beforeClose() {
    if (this.pending) await this.flush();
    return true;
  }
  private async flush() {
    this.pending = false;
    await api.saveStore(STORE, this.marks).catch((e) => toast(`No se ha guardado la guía: ${errMsg(e)}`, "error"));
  }
  private set(id: string, patch: Mark) {
    const m = { ...this.marks[id], ...patch };
    if (!m.r && !m.nota) delete this.marks[id];
    else this.marks[id] = m;
    this.pending = true;
    this.save();
  }

  private summary(): string {
    const n = (r: string) => all.filter((x) => this.marks[x.id]?.r === r).length;
    return `${n("ok") + n("ko")} de ${all.length} probadas${n("ko") ? `, ${n("ko")} con fallo` : ""}`;
  }

  /** Lo que se pega en el chat: los fallos primero y completos; lo que va bien, contado. */
  private async report(): Promise<string> {
    const v = await api.version().catch(() => "");
    const line = (x: (typeof all)[number]) => `- ${x.s.titulo}: ${x.t.titulo}${this.marks[x.id]?.nota ? `\n  ${this.marks[x.id].nota!.trim().replace(/\n+/g, "\n  ")}` : ""}`;
    const block = (title: string, l: typeof all) => (l.length ? `\n${title}\n${l.map(line).join("\n")}\n` : "");
    const by = (f: (m: Mark | undefined) => unknown) => all.filter((x) => f(this.marks[x.id]));
    return `Pruebas de Drakode ${v}: ${this.summary()}\n`
      + block("Falla:", by((m) => m?.r === "ko"))
      + block("Bien, con nota:", by((m) => m?.r === "ok" && m.nota))
      + block("Sin probar:", by((m) => !m?.r));
  }

  render() {
    if (!this.loaded) return;
    const count = h("p.guia-cuenta", { "aria-live": "polite" }, this.summary());
    const head = h("header.guia-cabeza", null,
      h("div", null, h("h1", null, "Guía de pruebas"), count),
      h("button.btn", { type: "button", onclick: async () => {
        if (!Object.keys(this.marks).length || !(await ask("¿Empezar de cero?", "Se borra todo lo marcado y las notas.", [{ label: "Borrar lo marcado", value: true, danger: true }, { label: "Cancelar", value: false }], false))) return;
        this.marks = {};
        this.pending = true;
        await this.flush();
        this.render();
      } }, "Empezar de cero"),
      h("button.btn.primary", { type: "button", onclick: async () => {
        if (await writeClip(await this.report())) toast("Resultado copiado: pégalo en el chat del proyecto");
      } }, "Copiar el resultado"));
    const body = sections.map(([area, s]) => h("section", null,
      h("h2", null, s.titulo),
      s.intro ? h("p.guia-intro", null, s.intro) : null,
      ...s.pruebas.map((t) => this.item(`${area}/${t.titulo}`, t, () => (count.textContent = this.summary())))));
    clear(this.el);
    this.el.append(h("div.guia-hoja", null, head, h("p.guia-intro", null, "Marca cada prueba al hacerla. Se guarda sola, y al final copias el resultado. En las notas no pongas datos de clientes."), ...body));
  }

  private item(id: string, t: Test, changed: () => void): HTMLElement {
    const el = h("article.guia-prueba");
    const note = h("textarea.input", { rows: 2, placeholder: t.sifalla || "Qué ha pasado", "aria-label": `Nota de «${t.titulo}»`, oninput: () => this.set(id, { nota: note.value }) }) as HTMLTextAreaElement;
    note.value = this.marks[id]?.nota || "";
    const mk = (r: "ok" | "ko", text: string) => h("button", { type: "button", "aria-pressed": "false", onclick: () => {
      this.set(id, { r: this.marks[id]?.r === r ? undefined : r });
      paint();
      changed();
      if (this.marks[id]?.r === "ko") note.focus();
    } }, text);
    const ok = mk("ok", "Bien");
    const ko = mk("ko", "Falla");
    const addNote = h("button.guia-nota", { type: "button", onclick: () => { el.classList.add("nota"); addNote.hidden = true; note.focus(); } }, "Añadir nota");
    const paint = () => {
      const r = this.marks[id]?.r;
      ok.setAttribute("aria-pressed", String(r === "ok"));
      ko.setAttribute("aria-pressed", String(r === "ko"));
      el.dataset.r = r || "";
      el.classList.toggle("nota", r === "ko" || !!note.value);
      addNote.hidden = el.classList.contains("nota");
    };
    el.append(
      h("div.guia-fila", null, h("span.guia-marca", { "aria-hidden": "true" }, svg(I.check)), h("h3", null, t.titulo), h("div.guia-botones", { role: "group", "aria-label": `Resultado de «${t.titulo}»` }, ok, ko)),
      t.pasos.length > 1 ? h("ol", null, ...t.pasos.map((p) => h("li", null, p))) : h("p", null, t.pasos[0]),
      addNote, note);
    paint();
    return el;
  }
}

export function openGuide() {
  const t = app.ws.find("guide");
  if (t) app.ws.activate(t);
  else app.ws.addTab(new GuideTab());
}
