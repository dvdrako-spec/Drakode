// Visor hexadecimal (1.5): archivos binarios de este equipo o del servidor,
// por trozos (no se carga entero) y con desplazamiento virtual.
import { api } from "./api";
import { app } from "./app";
import { toast } from "./ui";
import { basename, errMsg, fmtSize, h } from "./util";
import { CustomTab, StatusItem } from "./workspace";

const ROW = 16;
const CHUNK = 64 * 1024;
const LINE_H = 20;
const MAX_PX = 16_000_000;

export class HexTab extends CustomTab {
  type = "hex" as const;
  el: HTMLElement;
  private scroller: HTMLElement;
  private spacer: HTMLElement;
  private rows: HTMLElement;
  private info: HTMLElement;
  private size = 0;
  private chunks = new Map<number, Uint8Array>();
  private loading = new Set<number>();
  private sel = -1;
  /** Trozos que han fallado y cuándo se pueden volver a pedir. */
  private failed = new Map<number, number>();
  private ro: ResizeObserver;
  /** Primera fila que se ve. */
  private first = 0;
  private lock = false;

  constructor(public conn: string, public connName: string, public path: string) {
    super();
    this.info = h("span.hex-info");
    const goto = h("input.input.small", { placeholder: "Ir a posición (hex: 0x1F0)", "aria-label": "Ir a posición", style: { width: "190px" } }) as HTMLInputElement;
    goto.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      const v = goto.value.trim();
      const n = /^0x/i.test(v) ? parseInt(v.slice(2), 16) : parseInt(v, 10);
      if (Number.isFinite(n)) this.goTo(n);
    });
    this.rows = h("div.hex-rows");
    this.spacer = h("div.hex-spacer", null, this.rows);
    this.scroller = h("div.hex-scroll", { tabindex: "0" }, this.spacer);
    this.scroller.addEventListener("scroll", () => {
      if (!this.lock) this.first = this.rowAt(this.scroller.scrollTop);
      this.lock = false;
      this.render();
    });
    this.scroller.addEventListener("wheel", (e) => {
      if (!this.scaled() || e.ctrlKey) return;
      // Con el archivo comprimido en la barra, la rueda va por filas.
      e.preventDefault();
      this.toRow(this.first + Math.round(e.deltaMode === 1 ? e.deltaY : e.deltaY / LINE_H));
    }, { passive: false });
    this.el = h("div.hex-tab", null,
      h("div.term-bar", null, h("span.term-where", null, `${connName ? connName + ":" : ""}${path}`), h("span.grow"), this.info, goto),
      h("div.hex-head", null, h("span.hex-off", null, "Posición"), h("span.hex-bytes", null, Array.from({ length: ROW }, (_, i) => i.toString(16).toUpperCase().padStart(2, "0")).join(" ")), h("span.hex-asc", null, "Texto")),
      this.scroller);
    this.ro = new ResizeObserver(() => this.render());
    this.ro.observe(this.scroller);
    this.load(0);
  }

  title() {
    return `${basename(this.path)} · hex`;
  }
  subtitle() {
    return this.connName;
  }
  color() {
    return "#6e6e73";
  }
  key() {
    return `hex:${this.conn}:${this.path}`;
  }
  status(): StatusItem[] {
    return [{ text: fmtSize(this.size) }, this.sel >= 0 ? { text: `0x${this.sel.toString(16).toUpperCase()} (${this.sel})` } : { text: "Hexadecimal" }];
  }
  onShow() {
    this.render();
  }
  dispose() {
    this.ro.disconnect();
  }

  private total() {
    return Math.ceil(this.size / ROW);
  }
  /** El navegador no pinta cajas de más de ~33 millones de píxeles (unos 26 MB de archivo). */
  private scaled() {
    return this.total() * LINE_H > MAX_PX;
  }
  private maxRow() {
    return Math.max(0, this.total() - Math.floor(this.scroller.clientHeight / LINE_H) + 1);
  }
  private rowAt(top: number): number {
    if (!this.scaled()) return Math.floor(top / LINE_H);
    const range = MAX_PX - this.scroller.clientHeight;
    return Math.round((top / Math.max(1, range)) * this.maxRow());
  }
  private toRow(row: number) {
    this.first = Math.max(0, Math.min(Math.round(row), this.maxRow()));
    const top = this.scaled() ? (this.first / Math.max(1, this.maxRow())) * (MAX_PX - this.scroller.clientHeight) : this.first * LINE_H;
    const before = this.scroller.scrollTop;
    this.lock = true;
    this.scroller.scrollTop = top;
    if (this.scroller.scrollTop === before) this.lock = false;
    this.render();
  }

  private async load(chunk: number) {
    if (this.loading.has(chunk) || this.chunks.has(chunk) || (this.failed.get(chunk) || 0) > Date.now()) return;
    this.loading.add(chunk);
    try {
      const r = await api.hexRead(this.conn, this.path, chunk * CHUNK, CHUNK);
      this.size = r.size;
      const bin = atob(r.data);
      const a = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
      this.chunks.set(chunk, a);
      // No guardar demasiado en memoria.
      if (this.chunks.size > 64) this.chunks.delete(this.chunks.keys().next().value!);
      this.failed.delete(chunk);
      this.spacer.style.height = `${Math.min(MAX_PX, this.total() * LINE_H)}px`;
      this.info.textContent = fmtSize(this.size);
      this.render();
      app.ws.renderStatus();
    } catch (e) {
      this.failed.set(chunk, Date.now() + 5000);
      toast(errMsg(e), "error");
    } finally {
      this.loading.delete(chunk);
    }
  }

  private byte(off: number): number | null {
    const c = this.chunks.get(Math.floor(off / CHUNK));
    if (!c) return null;
    const i = off % CHUNK;
    return i < c.length ? c[i] : null;
  }

  goTo(off: number) {
    const o = Math.max(0, Math.min(off, Math.max(0, this.size - 1)));
    this.sel = o;
    this.toRow(Math.floor(o / ROW) - Math.floor(this.scroller.clientHeight / LINE_H / 3));
    app.ws.renderStatus();
  }

  private render() {
    const first = this.first;
    const count = Math.ceil(this.scroller.clientHeight / LINE_H) + 2;
    this.rows.style.transform = `translateY(${this.scaled() ? this.scroller.scrollTop : first * LINE_H}px)`;
    const frag = document.createDocumentFragment();
    for (let r = first; r < first + count; r++) {
      const off = r * ROW;
      if (off >= this.size && this.size > 0) break;
      const chunk = Math.floor(off / CHUNK);
      if (!this.chunks.has(chunk)) this.load(chunk);
      let hex = "";
      let asc = "";
      for (let i = 0; i < ROW; i++) {
        const b = off + i < this.size ? this.byte(off + i) : null;
        const s = off + i === this.sel;
        const hx = b === null ? "  " : b.toString(16).toUpperCase().padStart(2, "0");
        hex += (s ? `<b>${hx}</b>` : hx) + (i === 7 ? "  " : " ");
        const ch = b === null ? " " : b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : "·";
        const esc = ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch === "&" ? "&amp;" : ch;
        asc += s ? `<b>${esc}</b>` : esc;
      }
      const row = h("div.hex-row", { "data-off": String(off) },
        h("span.hex-off", null, off.toString(16).toUpperCase().padStart(8, "0")));
      const hb = h("span.hex-bytes");
      hb.innerHTML = hex;
      const ab = h("span.hex-asc");
      ab.innerHTML = asc;
      row.append(hb, ab);
      row.addEventListener("click", (e) => {
        // Posición aproximada del byte según dónde se hizo clic.
        const tgt = e.currentTarget as HTMLElement;
        const r2 = hb.getBoundingClientRect();
        const ra = ab.getBoundingClientRect();
        let col = -1;
        if (e.clientX >= r2.left && e.clientX <= r2.right) col = Math.floor(((e.clientX - r2.left) / r2.width) * ROW);
        else if (e.clientX >= ra.left && e.clientX <= ra.right) col = Math.floor(((e.clientX - ra.left) / ra.width) * ROW);
        if (col >= 0) {
          this.sel = Number(tgt.dataset.off) + Math.min(ROW - 1, col);
          this.render();
          app.ws.renderStatus();
        }
      });
      frag.appendChild(row);
    }
    this.rows.replaceChildren(frag);
  }
}

export function openHex(conn: string, connName: string, path: string) {
  const existing = app.ws.find(`hex:${conn}:${path}`);
  if (existing) return app.ws.activate(existing);
  app.ws.addTab(new HexTab(conn, connName, path));
}
