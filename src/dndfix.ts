// 2.0: arrastrar y soltar DENTRO de Drakode en Windows.
//
// Con «dragDropEnabled» (necesario para soltar archivos del Explorador) WebView2
// no entrega los eventos HTML5 de arrastrar entre elementos de la propia página:
// arrastrar en el panel de Archivos, en el árbol o las pestañas no hacía nada.
// Aquí se hace el arrastre con el ratón y se envían los mismos eventos HTML5
// (dragstart, dragover, drop, dragend) con un DataTransfer propio, así todo el
// código que ya escucha esos eventos funciona igual.

const THRESHOLD = 5;

interface Drag {
  src: HTMLElement;
  x: number;
  y: number;
  started: boolean;
  dt: DataTransfer;
  over: Element | null;
  accepted: boolean;
  ghost: HTMLElement | null;
}

let cur: Drag | null = null;
/** El ratón está fuera de la ventana, o encima de otra que la tapa. */
let away = false;
let cancelled = false;

/** El último arrastre acabó sin soltar (Esc). */
export const dragCancelled = () => cancelled;

/** Mientras está fuera no se suelta nada aquí (lo lleva tabdrag.ts). */
export function setAway(on: boolean) {
  away = on;
  const d = cur;
  if (!on || !d?.over) return;
  d.over.dispatchEvent(new DragEvent("dragleave", { bubbles: true, dataTransfer: d.dt }));
  d.over = null;
  d.accepted = false;
}

function fire(type: string, target: Element, e: MouseEvent, dt: DataTransfer): boolean {
  const ev = new DragEvent(type, { bubbles: true, cancelable: true, composed: true, clientX: e.clientX, clientY: e.clientY, screenX: e.screenX, screenY: e.screenY, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, dataTransfer: dt });
  // Devuelve true si algún oyente llamó a preventDefault (= «aquí se puede soltar»).
  return !target.dispatchEvent(ev);
}

function onDown(e: MouseEvent) {
  if (e.button !== 0) return;
  const t = e.target as HTMLElement;
  if (t.closest("input, textarea, select, [contenteditable], .cm-editor, .xterm")) return;
  const src = t.closest('[draggable="true"]') as HTMLElement | null;
  if (!src) return;
  cur = { src, x: e.clientX, y: e.clientY, started: false, dt: new DataTransfer(), over: null, accepted: false, ghost: null };
}

function onMove(e: MouseEvent) {
  const d = cur;
  if (!d) return;
  if (!(e.buttons & 1)) return finish(e, false);
  if (!d.started) {
    if (Math.abs(e.clientX - d.x) < THRESHOLD && Math.abs(e.clientY - d.y) < THRESHOLD) return;
    d.started = true;
    d.dt.effectAllowed = "all";
    if (fire("dragstart", d.src, e, d.dt)) {
      // dragstart cancelado: no hay arrastre.
      cur = null;
      return;
    }
    d.ghost = document.createElement("div");
    d.ghost.className = "dnd-ghost";
    d.ghost.textContent = (d.src.getAttribute("aria-label") || d.src.textContent || "").trim().slice(0, 60);
    document.body.appendChild(d.ghost);
    document.body.classList.add("dnd-active");
  }
  e.preventDefault();
  if (d.ghost) d.ghost.style.transform = `translate(${e.clientX + 12}px, ${e.clientY + 8}px)`;
  const el = away ? null : document.elementFromPoint(e.clientX, e.clientY);
  if (!el) {
    // Fuera de la ventana: lo último que había debajo ya no cuenta.
    if (d.over) fire("dragleave", d.over, e, d.dt);
    d.over = null;
    d.accepted = false;
    document.body.classList.toggle("dnd-no", !away);
    return;
  }
  if (el !== d.over) {
    if (d.over) fire("dragleave", d.over, e, d.dt);
    fire("dragenter", el, e, d.dt);
    d.over = el;
  }
  d.accepted = fire("dragover", el, e, d.dt);
  document.body.classList.toggle("dnd-no", !d.accepted);
}

function finish(e: MouseEvent, drop: boolean) {
  const d = cur;
  cur = null;
  if (!d || !d.started) return;
  d.ghost?.remove();
  document.body.classList.remove("dnd-active", "dnd-no");
  if (drop && d.over && d.accepted) fire("drop", d.over, e, d.dt);
  else if (d.over) fire("dragleave", d.over, e, d.dt);
  cancelled = !drop;
  fire("dragend", d.src, e, d.dt);
  // Si la barra se ha vuelto a pintar mientras tanto, lo arrastrado ya no está en
  // la página y el aviso no sube: sin él, Drakode seguiría creyendo que se arrastra.
  if (!d.src.isConnected) fire("dragend", document.body, e, d.dt);
  // Que el clic al soltar no abra lo que hay debajo.
  const stop = (ev: Event) => {
    ev.stopPropagation();
    ev.preventDefault();
  };
  window.addEventListener("click", stop, { capture: true, once: true });
  setTimeout(() => window.removeEventListener("click", stop, { capture: true }), 0);
}

/** Activa el arrastre propio (en Windows, o siempre si `force`). */
export function installDndFix(force = false) {
  if (!force && !/Windows/i.test(navigator.userAgent)) return;
  window.addEventListener("mousedown", onDown, true);
  window.addEventListener("mousemove", onMove, true);
  window.addEventListener("mouseup", (e) => finish(e, true), true);
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && cur?.started) {
      e.preventDefault();
      finish(e as unknown as MouseEvent, false);
    }
  }, true);
  // El arrastre nativo del navegador no se usa (no llegaría a soltarse).
  window.addEventListener("dragstart", (e) => {
    if (e.isTrusted) e.preventDefault();
  }, true);
}
