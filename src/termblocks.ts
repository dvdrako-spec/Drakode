// 2.3 (prototipo v9): al hacer clic en un comando, él y su salida crecen
// mientras el resto se apaga: para explicar una salida sin que nadie se pierda.
// La terminal se ve seguida: sin líneas ni horas entre comandos (2.3.1).
import type { IBufferCell, IBufferLine, Terminal } from "@xterm/xterm";
import { splitPrompt } from "./termcolor";
import { settings } from "./settings";
import { P } from "./presentstate";
import { clear, h, svg } from "./util";
import { I } from "./icons";
import { writeClip } from "./clip";

const MAX_ROWS = 600;

export class Blocks {
  /** Lo que hay antes del comando en los que ya se han escrito («mxone@MX1:~$ »). */
  private prompts = new Set<string>();
  private view: HTMLElement | null = null;
  private hover: HTMLElement;
  private start = -1;
  private timer = 0;
  private refresh = 0;
  private down: { x: number; y: number } | null = null;

  constructor(private term: Terminal, private host: HTMLElement, private toEditor: (text: string) => void) {
    this.hover = h("div.tb-hover");
    host.appendChild(this.hover);
    host.addEventListener("mousedown", (e) => {
      clearTimeout(this.timer);
      this.down = e.button === 0 && !this.view ? { x: e.clientX, y: e.clientY } : null;
    });
    host.addEventListener("mouseup", (e) => {
      const d = this.down;
      this.down = null;
      if (!d || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4 || e.detail > 1 || e.ctrlKey || e.altKey || e.shiftKey || e.metaKey) return;
      const y = this.headAt(e);
      // Se espera un poco por si es un doble clic (seleccionar la palabra).
      if (y >= 0) this.timer = window.setTimeout(() => { if (!term.hasSelection()) this.open(y); }, 230);
    });
    host.addEventListener("mousemove", (e) => this.onHover(e));
    host.addEventListener("mouseleave", () => this.hover.classList.remove("on"));
    term.onScroll(() => this.hover.classList.remove("on"));
    term.onWriteParsed(() => {
      if (!this.view) return;
      clearTimeout(this.refresh);
      this.refresh = window.setTimeout(() => this.paint(false), 120);
    });
    term.onResize(() => this.close());
  }

  private get buf() {
    return this.term.buffer.active;
  }

  /** ¿Se puede? No en programas a pantalla completa ni si el equipo usa el ratón. */
  private usable() {
    return settings.termBlocks && this.buf.type === "normal" && this.term.modes.mouseTrackingMode === "none";
  }

  /** Se va a mandar un Intro: si la línea es un comando, se aprende su prompt y se devuelve. */
  mark(): string {
    if (this.buf.type !== "normal") return "";
    const sp = splitPrompt(this.text(this.lineStart(this.buf.baseY + this.buf.cursorY)));
    if (!sp?.command.trim()) return "";
    this.learn(sp.prompt);
    return sp.command.trim();
  }

  /** Lo que ha salido desde la fila `from` hasta el cursor, sin la línea del cursor. */
  since(from: number): string[] {
    const end = this.lineStart(this.buf.baseY + this.buf.cursorY);
    const out: string[] = [];
    for (let y = Math.max(from, end - 5000); y < end; y++) if (!this.buf.getLine(y)?.isWrapped) out.push(this.text(y));
    return out;
  }

  private learn(prompt: string) {
    this.prompts.delete(prompt);
    this.prompts.add(prompt);
    if (this.prompts.size > 40) this.prompts.delete(this.prompts.values().next().value!);
  }

  /** Al cambiar a datos ficticios (o volver) la pantalla se reescribe: el prompt también. */
  mapPrompts(fn: (s: string) => string) {
    this.close();
    this.prompts = new Set([...this.prompts].map(fn));
  }

  private lineStart(y: number): number {
    while (y > 0 && this.buf.getLine(y)?.isWrapped) y--;
    return y;
  }

  /** Texto de la línea entera, con sus continuaciones. */
  private text(y: number): string {
    let out = this.buf.getLine(y)?.translateToString(!this.buf.getLine(y + 1)?.isWrapped) || "";
    for (let i = y + 1; this.buf.getLine(i)?.isWrapped; i++) out += this.buf.getLine(i)!.translateToString(!this.buf.getLine(i + 1)?.isWrapped);
    return out;
  }

  /** ¿En esta fila empieza un comando? */
  private isHead(y: number): boolean {
    const l = this.buf.getLine(y);
    if (!l || l.isWrapped) return false;
    const t = l.translateToString(true);
    for (const p of this.prompts) if (t.startsWith(p) && t.length > p.length) return true;
    return false;
  }

  /** Prompt vacío (esperando un comando). */
  private isIdle(y: number): boolean {
    const t = this.buf.getLine(y)?.translateToString(true) || "";
    return this.prompts.has(t) || this.prompts.has(`${t} `);
  }

  /** 2.5: ¿el equipo espera otro comando? (el cursor, justo detrás de un prompt). */
  atPrompt(): boolean {
    const y = this.buf.baseY + this.buf.cursorY;
    if (this.buf.type !== "normal") return false;
    if (this.isIdle(y)) return true;
    const t = (this.buf.getLine(y)?.translateToString(false, 0, this.buf.cursorX) || "") + "x";
    return splitPrompt(t)?.command === "x";
  }

  private rowAt(e: MouseEvent): number {
    const scr = this.host.querySelector(".xterm-screen");
    if (!scr) return -1;
    const r = scr.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY >= r.bottom) return -1;
    return this.buf.viewportY + Math.floor(((e.clientY - r.top) / r.height) * this.term.rows);
  }

  /** El comando que se señala. Presentando vale cualquier punto del bloque. */
  private headAt(e: MouseEvent): number {
    if (!this.usable()) return -1;
    let y = this.rowAt(e);
    if (y < 0) return -1;
    y = this.lineStart(y);
    if (this.isHead(y)) return y;
    if (!P.on || this.isIdle(y)) return -1;
    return this.prev(y);
  }

  private prev(y: number): number {
    for (let i = y - 1; i >= Math.max(0, y - 5000); i--) if (this.isHead(i)) return i;
    return -1;
  }

  private next(y: number): number {
    const last = this.buf.baseY + this.buf.cursorY;
    for (let i = y + 1; i <= last; i++) if (this.isHead(i)) return i;
    return -1;
  }

  private onHover(e: MouseEvent) {
    const y = e.buttons || this.view ? -1 : this.headAt(e);
    this.hover.classList.toggle("on", y >= 0);
    this.host.classList.toggle("tb-can", y >= 0);
    if (y < 0) return;
    const scr = this.host.querySelector(".xterm-screen")!.getBoundingClientRect();
    const cell = scr.height / this.term.rows;
    const box = this.host.getBoundingClientRect();
    this.hover.style.top = `${scr.top - box.top + (y - this.buf.viewportY) * cell}px`;
    this.hover.style.height = `${cell}px`;
  }

  isOpen() {
    return !!this.view;
  }

  /** El último comando terminado (menú). */
  openLast() {
    const y = this.usable() ? this.prev(this.buf.baseY + this.buf.cursorY + 1) : -1;
    if (y >= 0) this.open(y);
    return y >= 0;
  }

  open(y: number) {
    this.start = y;
    this.hover.classList.remove("on");
    this.host.classList.remove("tb-can");
    this.paint(true);
  }

  close() {
    clearTimeout(this.refresh);
    if (!this.view) return;
    this.view.remove();
    this.view = null;
    this.host.classList.remove("tb-dim");
  }

  /** Teclas con un bloque destacado. true = la tecla era para él. */
  key(e: KeyboardEvent): boolean {
    if (!this.view) return false;
    if (e.key === "Escape") {
      this.close();
      return true;
    }
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      const y = e.key === "ArrowUp" ? this.prev(this.start) : this.next(this.start);
      if (y >= 0) {
        this.term.scrollToLine(Math.max(0, y - 3));
        this.open(y);
      }
      return true;
    }
    // Copiar no lo cierra; escribir, sí (la tecla sigue hacia el equipo).
    if (!["Control", "Shift", "Alt", "Meta", "AltGraph"].includes(e.key) && !e.ctrlKey && !e.metaKey) this.close();
    return false;
  }

  private paint(first: boolean) {
    const b = this.buf;
    if (!this.isHead(this.start)) return this.close();
    let end = this.next(this.start) - 1;
    if (end < 0) {
      end = b.baseY + b.cursorY;
      if (this.isIdle(end)) end--;
    }
    while (end > this.start && !b.getLine(end)?.translateToString(true).trim()) end--;
    const full = end;
    end = Math.min(end, this.start + MAX_ROWS);
    let out = this.start + 1;
    while (b.getLine(out)?.isWrapped) out++;
    const head = splitPrompt(this.text(this.start));
    const size = this.term.options.fontSize || 15;
    const pre = h("pre.tb-out");
    let cols = this.text(this.start).length;
    for (let y = out; y <= end; y++) {
      const l = b.getLine(y);
      if (!l) break;
      if (!l.isWrapped && y > out) pre.append("\n");
      cols = Math.max(cols, l.translateToString(true).length);
      this.cells(l, pre);
    }
    if (full > end) pre.append(`\n… ${full - end} líneas más`);
    const output = () => {
      const lines: string[] = [];
      for (let y = out; y <= full; y++) if (!b.getLine(y)?.isWrapped) lines.push(this.text(y));
      return lines.join("\n");
    };
    const edit = h("button.tb-act", { onclick: () => {
      const text = output();
      this.close();
      this.toEditor(text);
    } }, svg(I.newFile), h("span", null, "Abrir en el editor"));
    const copy = h("button.tb-act", { onclick: () => {
      writeClip(output()).then((ok) => { copy.lastChild!.textContent = ok ? "Copiada" : "No se pudo copiar"; }).catch(() => {});
      this.term.focus();
    } }, svg(I.copy), h("span", null, "Copiar la salida"));
    const box = this.host.getBoundingClientRect();
    // Crece lo que quepa a lo ancho, sin partir las tablas.
    const grow = Math.max(1, Math.min(1.35, (box.width - 90) / (cols * size * 0.602)));
    const card = h("div.tb-card", { style: { fontSize: `${(size * grow).toFixed(1)}px` } },
      h("div.tb-cmd", null, h("span.tb-prompt", null, head?.prompt || ""), h("b", null, head?.command || ""), h("span.grow"), edit, copy),
      pre);
    if (!this.view) {
      this.view = h("div.tb-view", { onmousedown: (e: MouseEvent) => {
        // Clic fuera del texto: se cierra; dentro se puede seleccionar.
        if (!(e.target as HTMLElement).closest(".tb-card")) {
          e.preventDefault();
          this.close();
          this.term.focus();
        }
        e.stopPropagation();
      }, onmouseup: (e: MouseEvent) => e.stopPropagation() });
      this.host.appendChild(this.view);
      this.host.classList.add("tb-dim");
    }
    const y0 = this.view.scrollTop;
    clear(this.view);
    this.view.append(card);
    if (!first) card.style.animation = "none";
    const scr = this.host.querySelector(".xterm-screen")!.getBoundingClientRect();
    const at = scr.top - box.top + (this.start - b.viewportY) * (scr.height / this.term.rows) - 18;
    card.style.marginTop = `${Math.max(14, Math.min(at, box.height - card.offsetHeight - 14))}px`;
    this.view.scrollTop = first ? 0 : y0;
  }

  /** Una fila con sus colores. */
  cells(line: IBufferLine, into: HTMLElement) {
    const n = line.translateToString(true).length;
    let cell: IBufferCell | undefined;
    let run = "";
    let css = "";
    const flush = () => {
      if (run) into.append(css ? h("span", { style: css }, run) : run);
      run = "";
    };
    for (let x = 0, seen = 0; seen < n && x < line.length; x++) {
      cell = line.getCell(x, cell);
      if (!cell) break;
      if (!cell.getWidth()) continue;
      const ch = cell.getChars() || " ";
      seen += ch.length;
      const s = this.style(cell);
      if (s !== css) {
        flush();
        css = s;
      }
      run += ch;
    }
    flush();
  }

  private style(c: IBufferCell): string {
    let fg = c.isFgRGB() ? hex(c.getFgColor()) : c.isFgPalette() ? this.pal(c.getFgColor()) : "";
    let bg = c.isBgRGB() ? hex(c.getBgColor()) : c.isBgPalette() ? this.pal(c.getBgColor()) : "";
    if (c.isInverse()) [fg, bg] = [bg || "var(--up)", fg || "var(--text)"];
    return `${fg ? `color:${fg};` : ""}${bg ? `background:${bg};` : ""}${c.isBold() ? "font-weight:700;" : ""}${c.isDim() ? "opacity:.7;" : ""}${c.isItalic() ? "font-style:italic;" : ""}${c.isUnderline() ? "text-decoration:underline;" : ""}`;
  }

  private pal(n: number): string {
    const t = this.term.options.theme || {};
    const names = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white", "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite"] as const;
    if (n < 16) return t[names[n]] || "";
    if (n >= 232) {
      const v = 8 + (n - 232) * 10;
      return `rgb(${v},${v},${v})`;
    }
    const step = (v: number) => (v ? 55 + v * 40 : 0);
    const m = n - 16;
    return `rgb(${step(Math.floor(m / 36))},${step(Math.floor(m / 6) % 6)},${step(m % 6)})`;
  }
}

const hex = (n: number) => `#${n.toString(16).padStart(6, "0")}`;
