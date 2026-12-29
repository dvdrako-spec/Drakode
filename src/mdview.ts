// Vista previa de Markdown: pinta el HTML limpio de markdown.ts, con colores en
// el código, avisos, imágenes de la carpeta y enlaces que funcionan, y se mueve
// a la par que el editor.
import { highlightCode } from "@lezer/highlight";
import { EditorView } from "@codemirror/view";
import { api } from "./api";
import { fenceLanguage, highlightStyle } from "./languages";
import { relativePath, renderMarkdown, slug, taskLine } from "./markdown";
import type { TextTab } from "./tabs";
import { toast } from "./ui";
import { dirname, errMsg, h, isWin } from "./util";
import type { Workspace } from "./workspace";

const NOTES: Record<string, string> = { note: "Nota", tip: "Consejo", important: "Importante", warning: "Atención", caution: "Cuidado" };
const META: Record<string, string> = { title: "Título", author: "Autor", date: "Fecha", tags: "Etiquetas", description: "Descripción", version: "Versión" };
const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", bmp: "image/bmp", webp: "image/webp", svg: "image/svg+xml", ico: "image/x-icon" };
const MAX_IMG = 8 * 1024 * 1024;
const MAX_CODE = 60_000;

export class MdPreview {
  readonly el: HTMLElement;
  /** Imágenes ya leídas: al escribir se repinta todo y no hay que volver a pedirlas. */
  private images = new Map<string, Promise<string> | string>();
  /** Dónde se ha puesto cada lado desde aquí: ese aviso de desplazamiento no se devuelve al otro. */
  private expected = new Map<HTMLElement, number>();
  /** Altura de cada bloque: vale mientras no cambien el ancho, el alto ni el texto. */
  private measured: { size: string; at: { line: number; top: number }[] } | null = null;
  private unsync: (() => void) | null = null;

  constructor(private tab: TextTab, private ws: Workspace, private view: EditorView, split: boolean) {
    this.el = h(`div.md-preview${split ? "" : ".alone"}`, { tabindex: "0", role: "document", "aria-label": "Vista previa" });
    this.el.addEventListener("click", (e) => this.onClick(e));
    if (split) this.syncScroll();
    else this.el.addEventListener("scroll", () => { if (this.el.isConnected) tab.mdLine = this.topLine(); }, { passive: true });
  }

  destroy() {
    this.unsync?.();
  }

  render() {
    const top = this.el.scrollTop;
    // En una plantilla no se carga nada: las imágenes de internet se quitan antes de pintar.
    const inert = document.createElement("template");
    inert.innerHTML = `<div class="md-page">${renderMarkdown(this.tab.state.doc.toString(), true)}</div>`;
    const page = inert.content.firstElementChild as HTMLElement;
    // La marca de línea pasa al bloque que tiene detrás.
    for (const m of Array.from(page.querySelectorAll<HTMLElement>("i[data-line]"))) {
      const next = m.nextElementSibling as HTMLElement | null;
      if (next && !next.dataset.line) next.dataset.line = m.dataset.line;
      m.remove();
    }
    this.meta(page);
    this.anchors(page);
    this.notes(page);
    this.code(page);
    this.pictures(page);
    for (const t of Array.from(page.querySelectorAll("table"))) {
      const box = h("div.md-table", t.dataset.line ? { "data-line": t.dataset.line } : null);
      delete t.dataset.line;
      t.replaceWith(box);
      box.append(t);
    }
    if (this.tab.readonly) page.querySelectorAll<HTMLInputElement>("input[data-task]").forEach((i) => { i.disabled = true; });
    if (!page.childElementCount) page.append(h("p.md-empty", null, "El documento está vacío."));
    this.el.replaceChildren(page);
    this.measured = null;
    this.el.scrollTop = top;
  }

  /** Los ids del documento no se ponen tal cual: chocarían con los de Drakode. */
  private anchors(page: HTMLElement) {
    for (const e of Array.from(page.querySelectorAll<HTMLElement>("[id], [name]"))) {
      e.dataset.anchor = e.id || e.getAttribute("name") || "";
      e.removeAttribute("id");
      e.removeAttribute("name");
    }
    page.querySelectorAll<HTMLElement>("[data-foot]").forEach((e) => { e.dataset.anchor = `fn-${e.dataset.foot}`; });
    const seen = new Map<string, number>();
    page.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6").forEach((e) => {
      const s = slug(e.textContent || "");
      const n = seen.get(s) || 0;
      seen.set(s, n + 1);
      e.dataset.slug = n ? `${s}-${n}` : s;
    });
  }

  /** Los datos del principio, como ficha. Si no son todos «clave: valor», se quedan como código. */
  private meta(page: HTMLElement) {
    const pre = page.querySelector<HTMLElement>(":scope > pre[data-meta]");
    if (!pre) return;
    const rows = (pre.textContent || "").split("\n").filter((l) => l.trim()).map((l) => /^([\w-]+)[ \t]*:[ \t]+(.+?)[ \t]*$/.exec(l));
    if (!rows.length || !rows.every((m) => m && !/^[|>&*!{]/.test(m[2]))) return;
    pre.replaceWith(h("dl.md-meta", pre.dataset.line ? { "data-line": pre.dataset.line } : null, ...rows.map((m) =>
      h("div", null, h("dt", null, META[m![1].toLowerCase()] || m![1].charAt(0).toUpperCase() + m![1].slice(1)), h("dd", null, m![2].replace(/^(["'])(.*)\1$/, "$2"))))));
  }

  /** «> [!WARNING]» de GitHub. */
  private notes(page: HTMLElement) {
    page.querySelectorAll("blockquote").forEach((q) => {
      const text = q.firstElementChild?.firstChild;
      const m = text instanceof Text ? /^\s*\[!(note|tip|important|warning|caution)\][ \t]*(?:\n|$)/i.exec(text.data) : null;
      if (!m) return;
      const kind = m[1].toLowerCase();
      (text as Text).data = (text as Text).data.slice(m[0].length);
      const p = q.firstElementChild!;
      if (p.firstChild instanceof Text && !p.firstChild.data) p.firstChild.remove();
      if (p.firstChild instanceof HTMLBRElement) p.firstChild.remove();
      if (!p.childNodes.length) p.remove();
      q.classList.add("md-note", `md-${kind}`);
      q.prepend(h("p.md-note-title", null, NOTES[kind]));
    });
  }

  private code(page: HTMLElement) {
    page.querySelectorAll<HTMLElement>("pre[data-lang] > code").forEach((code) => {
      const text = code.textContent || "";
      const parser = text.length <= MAX_CODE ? fenceLanguage((code.parentElement as HTMLElement).dataset.lang || "")?.parser : null;
      if (!parser) return;
      const out = document.createDocumentFragment();
      highlightCode(text, parser.parse(text), highlightStyle, (t, cls) => out.append(cls ? h("span", { class: cls }, t) : t), () => out.append("\n"));
      code.replaceChildren(out);
    });
  }

  private pictures(page: HTMLElement) {
    page.querySelectorAll("img").forEach((img) => {
      const src = img.getAttribute("src") || "";
      if (/^data:image\//i.test(src)) return;
      const name = img.alt || src.split(/[\\/]/).pop() || "sin nombre";
      const instead = (why: string) => {
        const inLink = img.closest("a");
        const web = /^https?:/i.test(src);
        img.replaceWith(web && !inLink ? h("a.md-img", { href: src, title: why }, `Imagen: ${name}`) : h("span.md-img", { title: why }, `Imagen: ${name}`));
      };
      // Las de internet no se cargan solas: avisarían a otro servidor de que has abierto el archivo.
      if (/^(?:https?:)?\/\//i.test(src)) return instead("Imagen de internet: no se carga sola");
      const path = this.pathOf(src);
      const mime = MIME[(path || "").split(".").pop()!.toLowerCase()];
      if (!path || !mime) return instead("No se puede enseñar esta imagen");
      img.removeAttribute("src");
      const have = this.images.get(path);
      if (typeof have === "string") {
        if (have) img.src = have;
        else instead(`No se encuentra ${path}`);
        return;
      }
      const load = have || this.load(path, mime);
      if (!have) this.images.set(path, load);
      load.then((url) => {
        this.images.set(path, url);
        if (url) img.src = url;
        else instead(`No se encuentra ${path}`);
      });
    });
  }

  private load(path: string, mime: string): Promise<string> {
    const s = this.tab.source;
    return api.filePeek(s.kind === "remote" ? s.connId : "", path, MAX_IMG).then((b64) => (b64 ? `data:${mime};base64,${b64}` : ""), () => "");
  }

  private pathOf(href: string): string | null {
    const s = this.tab.source;
    if (s.kind === "untitled") return null;
    return relativePath(dirname(s.path), href, s.kind === "local" && isWin ? "\\" : "/");
  }

  // ----- clics -----

  private onClick(e: MouseEvent) {
    const target = e.target as HTMLElement;
    if (target instanceof HTMLInputElement && target.dataset.task !== undefined) return this.toggleTask(target);
    const a = target.closest("a");
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute("href") || "";
    if (href.startsWith("#")) return this.goToAnchor(href.slice(1));
    if (/^(https?|mailto):/i.test(href)) {
      import("@tauri-apps/plugin-opener").then(({ openUrl }) => openUrl(href)).catch(() => toast(href));
      return;
    }
    const path = this.pathOf(href);
    const s = this.tab.source;
    if (!path) return void toast(`No se puede abrir «${href}» desde aquí`);
    const open = s.kind === "remote" ? this.ws.openRemote(s.connId, s.connName, path) : this.ws.openLocal(path);
    open.catch((er) => toast(errMsg(er), "error"));
  }

  private toggleTask(box: HTMLInputElement) {
    const n = Array.from(this.el.querySelectorAll("input[data-task]")).indexOf(box);
    const line = taskLine(this.tab.state.doc.toString(), n);
    if (line < 0 || this.tab.readonly) return void (box.checked = !box.checked);
    const l = this.view.state.doc.line(line + 1);
    const m = /\[([ xX])\]/.exec(l.text);
    if (!m) return;
    const pos = l.from + m.index + 1;
    this.view.dispatch({ changes: { from: pos, to: pos + 1, insert: m[1] === " " ? "x" : " " } });
  }

  private goToAnchor(raw: string) {
    let id = raw;
    try {
      id = decodeURIComponent(raw);
    } catch { /* se deja como está */ }
    if (!id) return void (this.el.scrollTop = 0);
    const all = Array.from(this.el.querySelectorAll<HTMLElement>("[data-slug], [data-anchor]"));
    const to = all.find((e) => e.dataset.anchor === id) || all.find((e) => e.dataset.slug === id.toLowerCase());
    to?.scrollIntoView({ block: "start" });
  }

  // ----- a la par que el editor -----

  private offsets(): { line: number; top: number }[] {
    const size = `${this.el.clientWidth}x${this.el.scrollHeight}`;
    if (this.measured?.size === size) return this.measured.at;
    const base = this.el.getBoundingClientRect().top - this.el.scrollTop;
    const out = [{ line: 0, top: 0 }];
    for (const e of Array.from(this.el.querySelectorAll<HTMLElement>("[data-line]"))) {
      const r = e.getBoundingClientRect();
      const line = Number(e.dataset.line);
      const top = r.top - base;
      const last = out[out.length - 1];
      // Lo que está dentro de un «Más detalles» cerrado no ocupa sitio.
      if (r.height && line > last.line && top >= last.top) out.push({ line, top });
    }
    out.push({ line: this.view.state.doc.lines, top: this.el.scrollHeight });
    this.measured = { size, at: out };
    return out;
  }

  /** Línea (desde 0, con decimales) que está arriba de la vista previa. */
  topLine(): number {
    const o = this.offsets();
    const y = this.el.scrollTop;
    const i = Math.max(1, o.findIndex((x) => x.top > y));
    const a = o[i - 1];
    const b = o[i];
    return a.line + (b.line - a.line) * Math.min(1, (y - a.top) / Math.max(1, b.top - a.top));
  }

  scrollToLine(line: number) {
    const o = this.offsets();
    const i = Math.max(1, o.findIndex((x) => x.line > line));
    const a = o[i - 1];
    const b = o[i];
    this.put(this.el, a.top + ((b.top - a.top) * (line - a.line)) / Math.max(1, b.line - a.line));
  }

  private put(el: HTMLElement, top: number) {
    const before = el.scrollTop;
    el.scrollTop = top;
    // Si no se ha movido no habrá aviso, y se tragaría el siguiente de verdad.
    if (el.scrollTop !== before) this.expected.set(el, el.scrollTop);
  }

  private syncScroll() {
    const code = this.view.scrollDOM;
    const atEnd = (e: HTMLElement) => e.scrollTop > 0 && e.scrollTop + e.clientHeight >= e.scrollHeight - 2;
    const mine = (e: HTMLElement) => {
      const x = this.expected.get(e);
      this.expected.delete(e);
      return x !== undefined && Math.abs(x - e.scrollTop) < 2;
    };
    const fromCode = () => {
      if (mine(code)) return;
      if (atEnd(code)) return this.put(this.el, this.el.scrollHeight);
      this.scrollToLine(editorTopLine(this.view));
    };
    const fromPreview = () => {
      if (mine(this.el)) return;
      if (atEnd(this.el)) return this.put(code, code.scrollHeight);
      this.put(code, editorLineTop(this.view, this.topLine()));
    };
    code.addEventListener("scroll", fromCode, { passive: true });
    this.el.addEventListener("scroll", fromPreview, { passive: true });
    this.unsync = () => code.removeEventListener("scroll", fromCode);
  }
}

/** Línea (desde 0, con decimales) que está arriba en el editor. */
export function editorTopLine(v: EditorView): number {
  const y = Math.max(0, v.scrollDOM.scrollTop - v.documentPadding.top);
  const b = v.lineBlockAtHeight(y);
  return v.state.doc.lineAt(b.from).number - 1 + Math.min(0.99, Math.max(0, y - b.top) / Math.max(1, b.height));
}

function editorLineTop(v: EditorView, line: number): number {
  const n = Math.min(v.state.doc.lines, Math.floor(line) + 1);
  const b = v.lineBlockAt(v.state.doc.line(n).from);
  return b.top + b.height * (line - Math.floor(line)) + (line >= 1 ? v.documentPadding.top : 0);
}
