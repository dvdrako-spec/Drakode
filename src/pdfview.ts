// Visor de PDF en una pestaña (1.5.4), con pdf.js: páginas bajo demanda,
// zoom y texto seleccionable para copiar. Lo que no haga (formularios,
// firmar, imprimir con opciones) se hace con «Abrir con su programa».
import { api } from "./api";
import { app } from "./app";
import { I } from "./icons";
import type { Group } from "./group";
import { toast } from "./ui";
import { basename, errMsg, fmtSize, h, svg } from "./util";
import { CustomTab, StatusItem } from "./workspace";

type Pdfjs = typeof import("pdfjs-dist");
let lib: Promise<Pdfjs> | null = null;

/** pdf.js se carga solo la primera vez que se abre un PDF. */
function pdfjs(): Promise<Pdfjs> {
  if (!lib) {
    lib = (async () => {
      const m = await import("pdfjs-dist");
      // @ts-ignore: importación de Vite (URL del archivo)
      const worker: string = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
      m.GlobalWorkerOptions.workerSrc = worker;
      return m;
    })();
  }
  return lib;
}

const ZOOMS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];

export class PdfTab extends CustomTab {
  type = "pdf" as const;
  el: HTMLElement;
  private scroller: HTMLElement;
  private pagesEl: HTMLElement;
  private info: HTMLElement;
  private zoomLabel: HTMLElement;
  private doc: import("pdfjs-dist").PDFDocumentProxy | null = null;
  private task: import("pdfjs-dist").PDFDocumentLoadingTask | null = null;
  private size = 0;
  private page = 1;
  /** null = ajustar al ancho. */
  private zoom: number | null = null;
  private scale = 1;
  private observer: IntersectionObserver | null = null;
  private rendered = new Map<number, { cancel(): void }>();
  private ro: ResizeObserver;
  private lastWidth = 0;

  constructor(public path: string) {
    super();
    this.info = h("span.pdf-info");
    this.zoomLabel = h("button.btn.small.pdf-zoom", { title: "Ajustar al ancho", onclick: () => this.setZoom(null) }, "Ancho");
    this.pagesEl = h("div.pdf-pages");
    this.scroller = h("div.pdf-scroll", { tabindex: "0" }, this.pagesEl);
    this.scroller.addEventListener("scroll", () => this.trackPage(), { passive: true });
    this.scroller.addEventListener("wheel", (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      this.step(e.deltaY < 0 ? 1 : -1);
    }, { passive: false });
    this.scroller.addEventListener("keydown", (e) => {
      if (e.ctrlKey && (e.key === "+" || e.key === "=")) { e.preventDefault(); this.step(1); }
      else if (e.ctrlKey && e.key === "-") { e.preventDefault(); this.step(-1); }
      else if (e.ctrlKey && e.key === "0") { e.preventDefault(); this.setZoom(null); }
    });
    this.el = h("div.pdf-tab", null,
      h("div.term-bar", null,
        h("span.term-where", { title: path }, path),
        h("span.grow"),
        this.info,
        h("button.btn.small.pdf-pm", { "data-tip": "Alejar", "data-key": "Ctrl+-", "aria-label": "Alejar", onclick: () => this.step(-1) }, "−"),
        this.zoomLabel,
        h("button.btn.small.pdf-pm", { "data-tip": "Acercar", "data-key": "Ctrl++", "aria-label": "Acercar", onclick: () => this.step(1) }, "+"),
        h("button.btn.small", { onclick: () => import("./sidebar").then((m) => m.openWithSystem(path)) }, svg(I.openFile), "Abrir con su programa")),
      this.scroller);
    this.ro = new ResizeObserver(() => {
      const w = this.scroller.clientWidth;
      if (this.zoom === null && this.doc && Math.abs(w - this.lastWidth) > 24) this.layout();
    });
    this.ro.observe(this.scroller);
    this.load();
  }

  title() {
    return basename(this.path);
  }
  subtitle() {
    return "PDF";
  }
  color() {
    return "#e5534b";
  }
  key() {
    return `pdf:${this.path}`;
  }
  status(): StatusItem[] {
    if (!this.doc) return [{ text: "PDF" }];
    return [{ text: `Página ${this.page} de ${this.doc.numPages}` }, { text: `${Math.round(this.scale * 100)} %` }, { text: fmtSize(this.size) }];
  }
  onShow() {
    if (this.doc && this.zoom === null && Math.abs(this.scroller.clientWidth - this.lastWidth) > 24) this.layout();
  }
  private closed = false;
  dispose() {
    this.closed = true;
    this.observer?.disconnect();
    this.ro.disconnect();
    this.rendered.forEach((r) => r.cancel());
    this.task?.destroy().catch(() => {});
    this.doc = null;
  }

  private async load() {
    try {
      const [m, buf] = await Promise.all([pdfjs(), api.readBinary(this.path)]);
      if (this.closed) return;
      const data = new Uint8Array(buf);
      this.size = data.length;
      this.task = m.getDocument({ data });
      this.doc = await this.task.promise;
      this.layout();
    } catch (e) {
      this.pagesEl.replaceChildren(h("div.pdf-error", null,
        h("p", null, `No se pudo mostrar «${basename(this.path)}»: ${errMsg(e)}`),
        h("button.btn", { onclick: () => import("./sidebar").then((s) => s.openWithSystem(this.path)) }, "Abrir con su programa de Windows")));
    }
  }

  private step(dir: 1 | -1) {
    const cur = this.scale;
    const next = dir > 0 ? ZOOMS.find((z) => z > cur + 0.01) : [...ZOOMS].reverse().find((z) => z < cur - 0.01);
    if (next) this.setZoom(next);
  }

  private setZoom(z: number | null) {
    this.zoom = z;
    const keep = this.page;
    this.layout().then(() => this.goTo(keep));
  }

  private goTo(n: number) {
    const el = this.pagesEl.children[n - 1] as HTMLElement | undefined;
    if (el) this.scroller.scrollTop = el.offsetTop - 8;
  }

  /** Coloca huecos del tamaño de cada página; se pintan al verse. */
  private layoutSeq = 0;
  private async layout() {
    const doc = this.doc;
    if (!doc) return;
    const seq = ++this.layoutSeq;
    this.observer?.disconnect();
    this.rendered.forEach((r) => r.cancel());
    this.rendered.clear();
    const first = await doc.getPage(1);
    if (seq !== this.layoutSeq || !this.doc) return;
    const base = first.getViewport({ scale: 1 });
    this.lastWidth = this.scroller.clientWidth;
    this.scale = this.zoom ?? Math.max(0.3, Math.min(4, (this.lastWidth - 48) / base.width));
    this.zoomLabel.textContent = this.zoom === null ? "Ancho" : `${Math.round(this.scale * 100)} %`;
    const frag = document.createDocumentFragment();
    for (let i = 1; i <= doc.numPages; i++) {
      // Se supone el tamaño de la primera página; al pintarla se corrige.
      const ph = h("div.pdf-page", { "data-page": String(i), style: { width: `${base.width * this.scale}px`, height: `${base.height * this.scale}px` } });
      frag.appendChild(ph);
    }
    this.pagesEl.replaceChildren(frag);
    this.observer = new IntersectionObserver((entries) => {
      for (const en of entries) {
        const el = en.target as HTMLElement;
        const n = Number(el.dataset.page);
        if (en.isIntersecting) this.renderPage(n, el);
        else if (this.rendered.has(n)) {
          // Lejos de lo que se ve: se suelta la imagen (un PDF largo llenaba la memoria).
          this.rendered.get(n)!.cancel();
          this.rendered.delete(n);
          el.replaceChildren();
        }
      }
    }, { root: this.scroller, rootMargin: "600px 0px" });
    Array.from(this.pagesEl.children).forEach((c) => this.observer!.observe(c));
    this.info.textContent = `${doc.numPages} página${doc.numPages === 1 ? "" : "s"}`;
    app.ws.renderStatus();
  }

  private async renderPage(n: number, el: HTMLElement) {
    if (!this.doc || this.rendered.has(n)) return;
    let cancelled = false;
    let task: { cancel(): void } | null = null;
    const me = { cancel: () => { cancelled = true; task?.cancel(); } };
    this.rendered.set(n, me);
    try {
      const m = await pdfjs();
      const page = await this.doc.getPage(n);
      if (cancelled) return;
      const vp = page.getViewport({ scale: this.scale });
      el.style.width = `${vp.width}px`;
      el.style.height = `${vp.height}px`;
      const dpr = window.devicePixelRatio || 1;
      const canvas = h("canvas") as HTMLCanvasElement;
      canvas.width = Math.floor(vp.width * dpr);
      canvas.height = Math.floor(vp.height * dpr);
      canvas.style.width = `${vp.width}px`;
      canvas.style.height = `${vp.height}px`;
      const rt = page.render({ canvas, viewport: vp, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined });
      task = rt;
      await rt.promise;
      if (cancelled) return;
      // Capa de texto: permite seleccionar y copiar.
      const textEl = h("div.textLayer");
      textEl.style.setProperty("--scale-factor", String(this.scale));
      textEl.style.setProperty("--total-scale-factor", String(this.scale));
      el.replaceChildren(canvas, textEl);
      const tl = new m.TextLayer({ textContentSource: page.streamTextContent(), container: textEl, viewport: vp });
      await tl.render();
    } catch (e) {
      if (cancelled) return;
      // Que se pueda volver a intentar al pasar otra vez por la página.
      if (this.rendered.get(n) === me) this.rendered.delete(n);
      if (!String(errMsg(e)).includes("cancel")) toast(`Página ${n}: ${errMsg(e)}`, "error");
    }
  }

  private trackPage() {
    const top = this.scroller.scrollTop + this.scroller.clientHeight / 3;
    const kids = this.pagesEl.children;
    let p = 1;
    for (let i = 0; i < kids.length; i++) {
      if ((kids[i] as HTMLElement).offsetTop <= top) p = i + 1;
      else break;
    }
    if (p !== this.page) {
      this.page = p;
      app.ws.renderStatus();
    }
  }
}

export function openPdf(path: string, group?: Group): PdfTab {
  const existing = app.ws.find(`pdf:${path}`);
  if (existing) {
    app.ws.activate(existing);
    return existing as PdfTab;
  }
  const t = new PdfTab(path);
  app.ws.addTab(t, group);
  return t;
}
