// Utilidades de DOM, rutas y formato.

type Attrs = Record<string, any>;
type Child = Node | string | number | null | undefined | false | Child[];

/** Crea un elemento: h("button.tb", { title: "x", onclick }, hijos...) */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K | string, attrs?: Attrs | null, ...children: Child[]): HTMLElement {
  const [name, ...classes] = tag.split(".");
  const el = document.createElement(name || "div");
  if (classes.length) el.className = classes.join(" ");
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith("on") && typeof v === "function") {
        el.addEventListener(k.slice(2), v as EventListener);
      } else if (k === "class") {
        el.className += (el.className ? " " : "") + v;
      } else if (k === "style" && typeof v === "object") {
        for (const [sk, sv] of Object.entries(v as Record<string, string>)) {
          // 2.0: también variables CSS («--gc»).
          if (sk.startsWith("--")) el.style.setProperty(sk, sv);
          else (el.style as any)[sk] = sv;
        }
      } else if (k === "html") {
        el.innerHTML = v;
      } else if (k in el && typeof v !== "string") {
        (el as any)[k] = v;
      } else {
        el.setAttribute(k, v === true ? "" : String(v));
      }
    }
  }
  append(el, children);
  return el;
}

function append(el: Node, children: Child[]) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else if (c instanceof Node) el.appendChild(c);
    else el.appendChild(document.createTextNode(String(c)));
  }
}

/** Convierte un SVG en cadena en un nodo. */
export function svg(markup: string): Element {
  const t = document.createElement("template");
  t.innerHTML = markup.trim();
  return t.content.firstElementChild!;
}

export function clear(el: Element) {
  while (el.firstChild) el.removeChild(el.firstChild);
}

// ---------- rutas ----------

export const isWin = navigator.userAgent.includes("Windows");

export function basename(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : p;
}

export function dirname(p: string): string {
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  if (i < 0) return p;
  if (i === 0) return p[0];
  // "C:\" se queda con la barra
  if (/^[A-Za-z]:$/.test(p.slice(0, i))) return p.slice(0, i + 1);
  return p.slice(0, i);
}

export function joinLocal(dir: string, name: string): string {
  const sep = dir.includes("\\") || (isWin && !dir.includes("/")) ? "\\" : "/";
  return dir.endsWith("\\") || dir.endsWith("/") ? dir + name : dir + sep + name;
}

export function joinRemote(dir: string, name: string): string {
  return dir.endsWith("/") ? dir + name : dir + "/" + name;
}

export function remoteParent(p: string): string {
  if (p === "/" || !p.includes("/")) return "/";
  const i = p.replace(/\/+$/, "").lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
}

export function extname(p: string): string {
  const b = basename(p);
  const i = b.lastIndexOf(".");
  return i > 0 ? b.slice(i + 1).toLowerCase() : "";
}

// ---------- formato ----------

const nf = new Intl.NumberFormat("es-ES");
export const fmtNum = (n: number) => nf.format(n);

export function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1).replace(".", ",")} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2).replace(".", ",")} GB`;
}

export function fmtDate(secs: number): string {
  if (!secs) return "";
  const d = new Date(secs * 1000);
  const p = (x: number) => String(x).padStart(2, "0");
  return `${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function fmtWhen(secs: number): string {
  const d = new Date(secs * 1000);
  const now = new Date();
  const p = (x: number) => String(x).padStart(2, "0");
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  if (d.toDateString() === now.toDateString()) return `Hoy, ${hm}`;
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Ayer, ${hm}`;
  const m = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"][d.getMonth()];
  return `${d.getDate()} ${m}, ${hm}`;
}

export function fmtAgo(ms: number): string {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return "ahora";
  if (s < 3600) return `hace ${Math.round(s / 60)} min`;
  if (s < 86400) return "hoy";
  if (s < 2 * 86400) return "ayer";
  return `hace ${Math.round(s / 86400)} días`;
}

export function debounce<T extends (...a: any[]) => void>(fn: T, ms: number): T {
  let t: number | undefined;
  return ((...a: any[]) => {
    clearTimeout(t);
    t = window.setTimeout(() => fn(...a), ms);
  }) as T;
}

export function errMsg(e: unknown): string {
  if (typeof e === "string") return e;
  if (e && typeof e === "object" && "message" in e) return String((e as any).message);
  return String(e);
}

export function errCode(e: unknown): string {
  return e && typeof e === "object" && "code" in e ? String((e as any).code) : "";
}

/** Puntuación difusa simple para Abrir rápido: -1 si no coincide. */
export function fuzzy(query: string, text: string): { score: number; marks: number[] } {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  if (!q) return { score: 0, marks: [] };
  const direct = t.indexOf(q);
  if (direct >= 0) {
    const marks = Array.from({ length: q.length }, (_, i) => direct + i);
    return { score: 1000 - direct - t.length * 0.1, marks };
  }
  let ti = 0;
  const marks: number[] = [];
  let score = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, ti);
    if (found < 0) return { score: -1, marks: [] };
    score += found === ti ? 5 : 1;
    marks.push(found);
    ti = found + 1;
  }
  return { score: score - t.length * 0.1, marks };
}

/** Pinta un texto resaltando las posiciones marcadas. */
export function marked(text: string, marks: number[]): HTMLElement {
  const span = h("span");
  const set = new Set(marks);
  let buf = "";
  let inMark = false;
  const flush = () => {
    if (!buf) return;
    span.appendChild(inMark ? h("b.mk", null, buf) : document.createTextNode(buf));
    buf = "";
  };
  for (let i = 0; i < text.length; i++) {
    const m = set.has(i);
    if (m !== inMark) {
      flush();
      inMark = m;
    }
    buf += text[i];
  }
  flush();
  return span;
}

/** 2.5: «la misma conexión, como administrador» (admin.rs). */
export const ADMIN = "admin-";
export const isAdmin = (id: string) => id.startsWith(ADMIN);
/** La conexión de siempre de una «(administrador)». */
export const baseId = (id: string) => (isAdmin(id) ? id.slice(ADMIN.length) : id);
