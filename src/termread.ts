// 2.3.1: leer salidas largas sin repetir el comando: ver solo las líneas con lo
// buscado, marcar las demás veces que sale lo seleccionado y pasar la salida al editor.
import "./termread.css";
import type { IBuffer, IBufferLine, Terminal } from "@xterm/xterm";
import { Transaction } from "@codemirror/state";
import { app } from "./app";
import { writeClip } from "./clip";
import { hits, repeatRegex } from "./termfind";
import { contextMenu, toast } from "./ui";
import { clear, fmtNum, h } from "./util";
import type { TextTab } from "./tabs";

/** Líneas que se dibujan; copiar y pasar al editor las llevan todas. */
const MAX_SHOWN = 1500;
/** Filas de una misma línea que se miran a cada lado de lo que se ve. */
const MAX_WRAP = 100;

interface Line { y: number; text: string }

/** Las líneas enteras (las partidas por el ancho, unidas), sin el final vacío. */
export function bufferLines(b: IBuffer): Line[] {
  const out: Line[] = [];
  for (let y = 0; y < b.length; y++) {
    const l = b.getLine(y);
    if (!l) break;
    const text = l.translateToString(!b.getLine(y + 1)?.isWrapped);
    if (l.isWrapped && out.length) out[out.length - 1].text += text;
    else out.push({ y, text });
  }
  while (out.length && !out[out.length - 1].text.trim()) out.pop();
  return out;
}

/** Documento nuevo con ese texto. No pide guardarlo al cerrar mientras no se cambie. */
export function openInEditor(name: string, text: string, atEnd = false) {
  if (!text.trim()) return toast("No hay nada que pasar al editor");
  app.ws.newFile();
  const t = app.ws.active as TextTab;
  const v = app.ws.view;
  if (!v || t.source.kind !== "untitled") return;
  t.source.name = name;
  v.dispatch({ changes: { from: 0, insert: text }, selection: { anchor: atEnd ? v.state.toText(text).length : 0 }, scrollIntoView: true, annotations: Transaction.addToHistory.of(false) });
  t.state = v.state;
  t.saved = v.state.doc;
  t.group?.renderTabs();
}

/** Marca en lo que se ve las demás veces que sale lo seleccionado. */
export class Repeats {
  private layer = h("div.tr-hits");
  private re: RegExp | null = null;
  private raf = 0;
  private off: { dispose(): void }[];

  constructor(private term: Terminal, host: HTMLElement, private skip: () => boolean) {
    host.querySelector(".xterm-screen")?.appendChild(this.layer);
    this.off = [
      term.onSelectionChange(() => {
        this.re = this.skip() ? null : this.fromSelection();
        this.queue();
      }),
      // Cubre lo nuevo que llega, el desplazamiento y el cambio de tamaño.
      term.onRender(() => { if (this.re) this.queue(); }),
    ];
  }

  private fromSelection(): RegExp | null {
    const p = this.term.getSelectionPosition();
    if (!p || p.end.y - p.start.y > 3) return null;
    const sel = this.term.getSelection();
    if (!sel || sel.includes("\n")) return null;
    const b = this.term.buffer.active;
    return repeatRegex(sel, b.getLine(p.start.y)?.translateToString(false, 0, p.start.x), b.getLine(p.end.y)?.translateToString(false, p.end.x));
  }

  private queue() {
    if (!this.raf) this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.paint();
    });
  }

  private paint() {
    clear(this.layer);
    const sel = this.re && this.term.getSelectionPosition();
    const scr = this.layer.parentElement;
    if (!this.re || !sel || !scr) return;
    const b = this.term.buffer.active;
    const { cols, rows } = this.term;
    const cw = scr.clientWidth / cols;
    const ch = scr.clientHeight / rows;
    const top = b.viewportY;
    let y = top;
    while (y > Math.max(0, top - MAX_WRAP) && b.getLine(y)?.isWrapped) y--;
    while (y < top + rows) {
      // Una línea entera, con la casilla de cada letra.
      let text = "";
      const at: number[] = [];
      let r = y;
      do {
        const l = b.getLine(r);
        if (!l) break;
        for (const [x, chars] of cells(l)) {
          for (let i = 0; i < chars.length; i++) at.push(r * cols + x);
          text += chars;
        }
        r++;
      } while (b.getLine(r)?.isWrapped && r - y < 2 * MAX_WRAP);
      if (r === y) break;
      for (const [from, to] of hits(this.re, text)) {
        const a = at[from];
        const z = at[to - 1];
        // La propia selección ya se ve.
        if (a < sel.end.y * cols + sel.end.x && z >= sel.start.y * cols + sel.start.x) continue;
        for (let row = Math.floor(a / cols); row <= Math.floor(z / cols); row++) {
          if (row < top || row >= top + rows) continue;
          const x0 = Math.max(a - row * cols, 0);
          const x1 = Math.min(z - row * cols, cols - 1);
          this.layer.append(h("i", { style: { left: `${x0 * cw}px`, top: `${(row - top) * ch}px`, width: `${(x1 - x0 + 1) * cw}px`, height: `${ch}px` } }));
        }
      }
      y = r;
    }
  }

  dispose() {
    cancelAnimationFrame(this.raf);
    this.off.forEach((d) => d.dispose());
  }
}

function* cells(l: IBufferLine): Generator<[number, string]> {
  let c = l.getCell(0);
  for (let x = 0; x < l.length; x++) {
    c = l.getCell(x, c);
    if (c?.getWidth()) yield [x, c.getChars() || " "];
  }
}

interface FilterHooks {
  /** Dibuja una fila con sus colores. */
  cells: (l: IBufferLine, into: HTMLElement) => void;
  count: (text: string) => void;
  close: () => void;
  /** Se ha escrito con el foco en la lista: sigue en la barra. */
  type: () => void;
  open: (text: string) => void;
}

/** Encima de la terminal, solo las líneas con lo buscado. Lo nuevo va entrando. */
export class LineFilter {
  on = false;
  private view: HTMLElement;
  private re: RegExp | null = null;
  private found: Line[] = [];
  private shown: Line[] = [];
  private drawn = "";
  private timer = 0;
  private off: { dispose(): void }[];

  constructor(private term: Terminal, private host: HTMLElement, private hooks: FilterHooks) {
    this.view = h("div.tr-view", { tabindex: "-1", role: "list", "aria-label": "Líneas encontradas" });
    // Ni el clic en un comando ni «seleccionar copia, clic derecho pega» son para la lista.
    for (const ev of ["mousedown", "mouseup", "mousemove"]) this.view.addEventListener(ev, (e) => e.stopPropagation());
    this.view.addEventListener("click", (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>(".tr-row");
      if (row && !this.selection()) this.goTo(this.shown[Number(row.dataset.i)]);
    });
    this.view.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const sel = this.selection();
      contextMenu(e.clientX, e.clientY, [
        ...(sel ? [{ label: "Copiar", key: "Ctrl+C", action: () => writeClip(sel) }] : []),
        { label: "Copiar estas líneas", action: () => this.copy() },
        { label: "Abrir estas líneas en el editor", action: () => this.toEditor() },
      ]);
    });
    this.view.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.hooks.close();
      } else if ((e.key.length === 1 || e.key === "Backspace") && !e.ctrlKey && !e.altKey && !e.metaKey) this.hooks.type();
    });
    this.off = [term.onWriteParsed(() => this.later()), term.onResize(() => this.later())];
  }

  /** Tapa la terminal (con la barra vacía se ve entera). */
  get visible() {
    return this.view.isConnected && this.on;
  }

  private later() {
    if (this.on && !this.timer) this.timer = window.setTimeout(() => {
      this.timer = 0;
      this.refresh();
    }, 200);
  }

  /** Lo seleccionado con el ratón dentro de la lista. */
  private selection(): string {
    const s = getSelection();
    return s && !s.isCollapsed && this.view.contains(s.anchorNode) ? s.toString() : "";
  }

  /** re = null: sin texto (o no vale) y se ve la terminal entera. */
  set(on: boolean, re: RegExp | null) {
    this.on = on;
    this.re = re;
    this.drawn = "";
    if (this.selection()) getSelection()!.removeAllRanges();
    if (!on || !re) {
      clearTimeout(this.timer);
      this.timer = 0;
      this.found = this.shown = [];
      this.view.remove();
      this.host.classList.remove("tr-on");
      return;
    }
    this.refresh();
  }

  private refresh() {
    // Con texto seleccionado no se toca la lista: se perdería la selección.
    if (!this.on || !this.re || this.selection()) return;
    const re = this.re;
    const b = this.term.buffer.active;
    this.found = bufferLines(b).filter((l) => hits(re, l.text, 1).length);
    this.shown = this.found.slice(-MAX_SHOWN);
    const n = this.found.length;
    this.hooks.count(n ? `${fmtNum(n)} ${n === 1 ? "línea" : "líneas"}` : "Ninguna línea");
    const key = `${n}\n${this.shown.map((l) => l.text).join("\n")}`;
    if (key === this.drawn) return;
    this.drawn = key;
    const first = !this.view.isConnected;
    const stick = first || this.view.scrollHeight - this.view.scrollTop - this.view.clientHeight < 30;
    const at = this.view.scrollTop;
    const list = document.createDocumentFragment();
    if (n > this.shown.length) list.append(h("div.tr-note", null, `Se ven las últimas ${fmtNum(this.shown.length)}. Al copiarlas o abrirlas en el editor van las ${fmtNum(n)}.`));
    if (!n) list.append(h("div.tr-note", null, "Ninguna línea con ese texto. Si llega alguna, saldrá aquí."));
    this.shown.forEach((l, i) => {
      const row = h("div.tr-row", { role: "listitem", "data-i": String(i) });
      for (let y = l.y; y === l.y || b.getLine(y)?.isWrapped; y++) {
        const line = b.getLine(y);
        if (!line) break;
        this.hooks.cells(line, row);
      }
      mark(row, hits(re, row.textContent || ""));
      list.append(row);
    });
    this.view.replaceChildren(list);
    this.view.style.fontSize = `${this.term.options.fontSize || 15}px`;
    const scr = this.host.querySelector(".xterm-screen");
    if (scr) this.view.style.lineHeight = `${scr.clientHeight / this.term.rows}px`;
    this.view.style.fontFamily = this.term.options.fontFamily || "";
    if (first) this.host.appendChild(this.view);
    this.host.classList.add("tr-on");
    this.view.scrollTop = stick ? this.view.scrollHeight : at;
  }

  /** Vuelve a la terminal, en esa línea y con lo encontrado seleccionado. */
  private goTo(l: Line | undefined) {
    const re = this.re;
    if (!l || !re) return;
    const lines = bufferLines(this.term.buffer.active);
    // Al llenarse el historial las líneas suben: se busca hacia arriba la misma.
    let i = lines.length - 1;
    while (i >= 0 && (lines[i].y > l.y || lines[i].text !== l.text)) i--;
    const [from, to] = hits(re, l.text, 1)[0];
    this.hooks.close();
    if (i < 0) return toast("Esa línea ya no está en la terminal");
    const y = lines[i].y;
    // Al quitarse la barra crece la terminal y xterm vuelve a donde estaba: se va
    // a la línea cuando eso ya ha pasado.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const at = y + Math.floor(from / this.term.cols);
      this.term.scrollToLine(Math.max(0, at - Math.floor(this.term.rows / 2)));
      this.term.select(from % this.term.cols, at, to - from);
    }));
  }

  private text() {
    return this.found.map((l) => l.text).join("\n");
  }
  async copy() {
    if (this.found.length) toast((await writeClip(this.text())) ? "Líneas copiadas" : "No se pudo copiar");
  }
  toEditor() {
    this.hooks.open(this.text());
  }

  dispose() {
    clearTimeout(this.timer);
    this.off.forEach((d) => d.dispose());
  }
}

/** Resalta esos trozos del texto de un elemento, sin perder sus colores. */
function mark(el: HTMLElement, ranges: [number, number][]) {
  if (!ranges.length) return;
  const nodes: Text[] = [];
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) nodes.push(walk.currentNode as Text);
  let pos = 0;
  for (const node of nodes) {
    const s = node.data;
    const parts: (Node | string)[] = [];
    let last = 0;
    for (const [a, b] of ranges) {
      const from = Math.max(a - pos, 0);
      const to = Math.min(b - pos, s.length);
      if (from >= to) continue;
      parts.push(s.slice(last, from), h("mark", null, s.slice(from, to)));
      last = to;
    }
    if (last) node.replaceWith(...parts, s.slice(last));
    pos += s.length;
  }
}
