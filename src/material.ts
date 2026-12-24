// 2.5: lo guardado de cada cliente (capturas, grabaciones, salidas, informes y
// registros): lo último en su página y todo, en miniaturas y por días, en una
// pestaña propia.
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { api, Material } from "./api";
import { app } from "./app";
import { hhmm } from "./connstate";
import { displayName } from "./names";
import { settings } from "./settings";
import { shrink } from "./shots";
import { previewText } from "./tabs";
import { contextMenu, toast } from "./ui";
import { clear, errMsg, fmtSize, h, joinLocal } from "./util";
import { CustomTab } from "./workspace";

const ONE: Record<string, string> = { captura: "Captura", grabacion: "Grabación", salida: "Salida", informe: "Informe", registro: "Registro" };
const FILTERS: [string, string[]][] = [["Todo", []], ["Capturas", ["captura"]], ["Grabaciones", ["grabacion"]], ["Textos", ["salida", "registro"]], ["Informes", ["informe"]]];
/** Cuántas miniaturas se ponen de una vez. */
const PAGE = 90;

/** Documentos\Drakode\<tipo>\<cliente>: dónde se proponen guardar las salidas y los informes. */
export async function clientDir(kind: "salidas" | "informes", client: string): Promise<string> {
  const safe = client.replace(/[\\/:*?"<>|]+/g, "_").trim().replace(/\.+$/, "") || "Sin cliente";
  let dir = await api.documentsDir();
  for (const x of ["Drakode", kind, safe]) {
    dir = joinLocal(dir, x);
    await api.createDir(dir).catch(() => {});
  }
  return dir;
}

export async function materialOf(client: string): Promise<Material[]> {
  // Los nombres de los archivos llevan clientes y equipos de verdad.
  if (settings.demoMode) return [];
  const names = app.remote.conns.filter((c) => (c.group || "").split("/")[0].trim() === client).map((c) => c.name);
  const logs = await import("./terminal").then((m) => m.sessionLogDir()).catch(() => "");
  return api.clientMaterial(client, names, logs).then((l) => l || []).catch(() => []);
}

const open = (m: Material) => (m.kind === "captura" ? api.openWithSystem(m.path) : app.ws.openLocal(m.path, m.kind === "grabacion" ? undefined : { asText: true }));

/** «Hoy», «Ayer» o «18 de diciembre» (con el año si no es este). */
function dayOf(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const n = Math.round((day(now) - day(d)) / 86400000);
  if (n <= 0) return "Hoy";
  if (n === 1) return "Ayer";
  return d.toLocaleDateString("es-ES", { day: "numeric", month: "long", ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
}

const lasts = (s: number) => (s < 60 ? `${s} s` : `${Math.round(s / 60)} min`);

/** Las miniaturas se leen al verse, y se guardan ya reducidas. */
const thumbs = new Map<string, { img: string; text: string; secs: number }>();
async function thumb(m: Material) {
  const key = `${m.path}|${m.at}|${m.size}`;
  let t = thumbs.get(key);
  if (!t) {
    const p = await api.materialPeek(m.path).catch(() => null);
    if (!p) return null;
    const type = /\.jpe?g$/i.test(m.path) ? "jpeg" : "png";
    t = { img: p.image ? await shrink(`data:image/${type};base64,${p.image}`, 760) : "", text: p.text, secs: p.secs };
    if (thumbs.size > 400) thumbs.delete(thumbs.keys().next().value!);
    thumbs.set(key, t);
  }
  return t;
}
const pending = new WeakMap<Element, () => void>();
const seeing = new IntersectionObserver((list) => {
  for (const x of list) {
    if (!x.isIntersecting) continue;
    seeing.unobserve(x.target);
    pending.get(x.target)?.();
    pending.delete(x.target);
  }
}, { rootMargin: "300px" });

function figure(m: Material, day: boolean): HTMLElement {
  const go = () => Promise.resolve(open(m)).catch((e) => toast(errMsg(e), "error"));
  const box = h("div.th");
  const at = new Date(m.at * 1000);
  const near = /^(Hoy|Ayer)$/.test(dayOf(m.at * 1000));
  const when = !day ? hhmm(m.at * 1000) : near ? `${dayOf(m.at * 1000).toLowerCase()} ${hhmm(m.at * 1000)}` : at.toLocaleDateString("es-ES", { day: "numeric", month: "short" });
  const info = h("span", null, `${ONE[m.kind] || m.kind}, ${when}`);
  const el = h(`button.mat-item.k-${m.kind}`, {
    type: "button",
    onclick: go,
    title: `${m.path} · ${fmtSize(m.size)}`,
    oncontextmenu: (e: MouseEvent) => {
      e.preventDefault();
      contextMenu(e.clientX, e.clientY, [
        { label: "Abrir", action: go },
        { label: "Enseñar en su carpeta", action: () => revealItemInDir(m.path).catch((x) => toast(errMsg(x), "error")) },
      ]);
    },
  }, box, h("span.mat-cap", null, h("b", null, m.name.replace(/\.[a-z0-9]{2,5}$/i, "")), info));
  if (m.kind === "grabacion") {
    const play = h("i.mat-play", { "aria-hidden": "true" });
    play.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M7 4v16l13-8z"/></svg>';
    el.append(play);
  }
  pending.set(el, async () => {
    const t = await thumb(m);
    if (t?.img) {
      box.classList.add("img");
      box.replaceChildren(h("img", { src: t.img, alt: "", draggable: false }));
    } else box.replaceChildren(t?.text.trim() ? previewText(t.text) : h("span.th-none", null, "Sin imagen"));
    if (t?.secs) info.textContent = `Grabación, ${lasts(t.secs)}`;
  });
  seeing.observe(el);
  return el;
}

/** Lo último, en la página del cliente. Vacío si no hay nada. */
export function materialSection(client: string, list: Material[]): HTMLElement[] {
  if (!list.length) return [];
  return [
    h("div.cp-sec", null, "Material", list.length > 3 ? h("button.cp-all", { onclick: () => openMaterial(client) }, `Ver todo (${list.length})`) : null),
    h("div.mat-sheet", null, ...list.slice(0, 3).map((m) => figure(m, true))),
  ];
}

export class MaterialTab extends CustomTab {
  type = "panel" as const;
  el = h("div.mat-page");
  private list: Material[] = [];
  private filter = 0;
  private many = PAGE;
  private body = h("div");
  private nav = h("nav");
  private find = h("input", { placeholder: "Filtrar por nombre", spellcheck: false, "aria-label": "Filtrar por nombre" }) as HTMLInputElement;

  constructor(public client: string) {
    super();
    this.find.addEventListener("input", () => { this.many = PAGE; this.render(); });
    this.el.append(h("header", null, h("h1", null, "Material"), this.nav, this.find), this.body);
  }
  title() {
    return `Material · ${displayName(this.client)}`;
  }
  key() {
    return `material:${this.client}`;
  }
  async onShow() {
    this.list = await materialOf(this.client);
    this.render();
  }
  private render() {
    clear(this.nav);
    FILTERS.forEach(([label, kinds], i) => {
      if (i && !this.list.some((m) => kinds.includes(m.kind))) return;
      this.nav.append(h("button", { type: "button", "aria-pressed": String(i === this.filter), onclick: () => { this.filter = i; this.many = PAGE; this.render(); } }, label));
    });
    const kinds = FILTERS[this.filter][1];
    const q = this.find.value.trim().toLowerCase();
    const show = this.list.filter((m) => (!kinds.length || kinds.includes(m.kind)) && m.name.toLowerCase().includes(q));
    clear(this.body);
    let day = "";
    let sheet: HTMLElement | null = null;
    for (const m of show.slice(0, this.many)) {
      const d = dayOf(m.at * 1000);
      if (d !== day || !sheet) {
        day = d;
        this.body.append(h("h2", null, d), sheet = h("div.mat-sheet"));
      }
      sheet.append(figure(m, false));
    }
    if (!show.length) this.body.append(h("p.mat-none", null, this.list.length ? "Nada con ese filtro." : "Aún no hay nada guardado de este cliente."));
    if (show.length > this.many) this.body.append(h("button.btn", { type: "button", onclick: () => { this.many += PAGE; this.render(); } }, `Ver más (${show.length - this.many})`));
  }
}

export function openMaterial(client: string) {
  const t = app.ws.find(`material:${client}`);
  if (t) app.ws.activate(t);
  else app.ws.addTab(new MaterialTab(client));
}
