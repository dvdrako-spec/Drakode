// Piezas de interfaz comunes: tooltips, avisos, diálogos y menús contextuales.
import { h, svg } from "./util";
import { I } from "./icons";
import { P } from "./presentstate";

// ---------- tooltips con atajo ----------

let tipEl: HTMLElement | null = null;
let tipTimer: number | undefined;

export function initTooltips() {
  document.addEventListener("mouseover", (e) => {
    const t = (e.target as HTMLElement).closest?.("[data-tip]") as HTMLElement | null;
    clearTimeout(tipTimer);
    if (!t) {
      hideTip();
      return;
    }
    tipTimer = window.setTimeout(() => showTip(t), 450);
  });
  document.addEventListener("mousedown", hideTip, true);
  window.addEventListener("blur", hideTip);
}

function showTip(target: HTMLElement) {
  hideTip();
  if (!document.body.contains(target)) return;
  const text = target.dataset.tip || "";
  const key = target.dataset.key || "";
  tipEl = h("div.tooltip", null, h("span", null, text), key ? h("span.kbd", null, key) : null);
  document.body.appendChild(tipEl);
  const r = target.getBoundingClientRect();
  const tr = tipEl.getBoundingClientRect();
  let left = r.left + r.width / 2 - tr.width / 2;
  left = Math.max(8, Math.min(left, window.innerWidth - tr.width - 8));
  let top = r.bottom + 6;
  if (top + tr.height > window.innerHeight - 8) top = r.top - tr.height - 6;
  // En la barra de paneles, al lado: debajo taparía el siguiente.
  if (target.classList.contains("act")) {
    left = r.right + 8;
    top = Math.max(8, Math.min(r.top + r.height / 2 - tr.height / 2, window.innerHeight - tr.height - 8));
  }
  tipEl.style.left = `${left}px`;
  tipEl.style.top = `${top}px`;
}

function hideTip() {
  clearTimeout(tipTimer);
  tipEl?.remove();
  tipEl = null;
}

/** Botón de icono con tooltip «nombre + atajo». */
export function iconButton(icon: string, label: string, key: string | null, onclick: (e: MouseEvent) => void, cls = "tb"): HTMLButtonElement {
  const b = h(`button.${cls}`, { "aria-label": label, "data-tip": label, "data-key": key || undefined, onclick }) as HTMLButtonElement;
  b.appendChild(svg(icon));
  return b;
}

// ---------- avisos ----------

/** 1.6: últimos errores enseñados (para el informe de errores). */
export const recentErrors: string[] = [];
export function noteError(msg: string) {
  recentErrors.push(`${new Date().toLocaleTimeString("es-ES")} ${msg}`);
  if (recentErrors.length > 40) recentErrors.shift();
}

/** 1.9: avisos guardados (panel de notificaciones de la campana). */
export interface Notice { msg: string; kind: "info" | "error"; at: number }
export const notices: Notice[] = [];
let unseen = 0;
let unseenErr = false;
const noticeListeners: (() => void)[] = [];
export function onNotices(fn: () => void) {
  noticeListeners.push(fn);
}
export function noticeBadge(): { n: number; error: boolean } {
  return { n: unseen, error: unseenErr };
}
export function markNoticesSeen() {
  unseen = 0;
  unseenErr = false;
  noticeListeners.forEach((f) => f());
}
export function clearNotices() {
  notices.length = 0;
  markNoticesSeen();
}

export interface ToastSpec { msg: string; kind: "info" | "error"; ms: number; actions: [string, () => void][] }
let toastView: ((t: ToastSpec) => void) | null = null;
const early: ToastSpec[] = [];
/** 2.6: los avisos salen en la isla (isla.ts). Los de antes de que esté, esperan. */
export function setToastView(fn: (t: ToastSpec) => void) {
  toastView = fn;
  early.splice(0).forEach(fn);
}

/** Aviso corto en la isla: se va solo y, si dice algo que haga falta después, queda guardado. */
export function toast(msg: string, kind: "info" | "error" = "info", ms = 3500, action?: [string, () => void] | [string, () => void][]) {
  // 2.2: uno o varios botones.
  const actions: [string, () => void][] = !action ? [] : Array.isArray(action[0]) ? (action as [string, () => void][]) : [action as [string, () => void]];
  if (kind === "error") noteError(msg);
  // Los avisos cortos de confirmación («copiado») no se guardan.
  const keep = kind === "error" || msg.length > 40 || actions.length > 0;
  if (keep) {
    notices.unshift({ msg, kind, at: Date.now() });
    if (notices.length > 100) notices.pop();
    unseen++;
    if (kind === "error") unseenErr = true;
    noticeListeners.forEach((f) => f());
  }
  // 2.3: presentando, los avisos se quedan guardados.
  if (P.quiet) {
    if (keep) P.muted++;
    return;
  }
  const spec = { msg, kind, ms: kind === "error" ? Math.max(ms, 6000) : ms, actions };
  if (toastView) toastView(spec);
  else early.push(spec);
}

// ---------- diálogos ----------

const openDialogs: HTMLElement[] = [];

/**
 * ¿Hay algo encima de las sesiones? Diálogos, menús (clic derecho), Ctrl+K…
 * 1.8: las pestañas web (un navegador nativo que se pinta encima de todo) se
 * apartan mientras tanto, así no tapan ni cortan los menús.
 */
export function isDialogOpen() {
  return openDialogs.length > 0 || !!document.querySelector(`${OVERLAYS}, ${DRAGGING}`);
}

const OVERLAYS = "body > .menu, body > .qo-scrim, body > .scrim, body > .find-float, body > .popover, body > .conn-card.pinned, body > .isl.open";
// Al arrastrar una pestaña, las zonas para soltarla van donde está la web.
const DRAGGING = "body.tab-drag, body.tab-over";

// Cualquier menú o ventana que se añada o quite del body avisa a las webs.
new MutationObserver((muts) => {
  const hit = (n: Node) => n instanceof HTMLElement && n.matches(OVERLAYS.replace(/body > /g, ""));
  if (muts.some((m) => [...m.addedNodes, ...m.removedNodes].some(hit))) document.dispatchEvent(new Event("drakode-overlay"));
}).observe(document.body, { childList: true });

/** Lo último donde se escribía: una terminal, un archivo, un escritorio remoto. */
let typing: HTMLElement | null = null;
document.addEventListener("focusin", (e) => {
  const t = e.target as HTMLElement;
  if (t.matches("textarea, canvas, [contenteditable=true]") && !t.closest(".scrim")) typing = t;
});

/** Abre un diálogo modal y devuelve una función para cerrarlo. */
export function modal(content: HTMLElement, onEscape?: () => void, opts: { side?: boolean } = {}): () => void {
  // 2.0: diálogos tipo hoja (bajan desde la barra de arriba) o, con «side», un
  // inspector de 360 px que entra por la derecha encima de la sesión.
  const scrim = h(`div.scrim${opts.side ? ".side" : ".sheet"}`, null, content);
  if (opts.side) {
    // Clic fuera cierra (como Esc).
    scrim.addEventListener("mousedown", (e) => {
      if (e.target === scrim) {
        if (onEscape) onEscape();
        else close();
      }
    });
  }
  // Al cerrar, el teclado vuelve a donde se escribía, salvo que lo que se ha
  // elegido lo haya llevado a otro sitio.
  const now = document.activeElement as HTMLElement | null;
  const before = !now || now === document.body || now.matches("button") ? typing : now;
  const close = () => {
    scrim.remove();
    const i = openDialogs.indexOf(scrim);
    if (i >= 0) openDialogs.splice(i, 1);
    setTimeout(() => {
      const at = document.activeElement;
      if (!openDialogs.length && (at === document.body || at === now) && before?.isConnected) before.focus();
    });
    document.removeEventListener("keydown", onKey, true);
    document.dispatchEvent(new Event("drakode-overlay"));
  };
  const onKey = (e: KeyboardEvent) => {
    if (openDialogs[openDialogs.length - 1] !== scrim) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (onEscape) onEscape();
      else close();
    } else if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.altKey && !opts.side) {
      // 2.0: Intro acepta (salvo en textos de varias líneas o con un botón enfocado).
      const t = e.target as HTMLElement;
      if (t.closest("textarea, button, select, a, [contenteditable]")) return;
      const primaries = content.querySelectorAll<HTMLButtonElement>(".buttons .btn.primary:not([disabled])");
      if (primaries.length === 1) {
        e.preventDefault();
        primaries[0].click();
      }
    }
  };
  document.addEventListener("keydown", onKey, true);
  document.body.appendChild(scrim);
  openDialogs.push(scrim);
  // Las pestañas web (un navegador nativo encima) se apartan mientras hay un diálogo.
  document.dispatchEvent(new Event("drakode-overlay"));
  setTimeout(() => {
    const f = content.querySelector<HTMLElement>("[autofocus], input, .btn.primary");
    if (f) f.focus();
    // Sin nada que enfocar, Intro volvería a pulsar el botón que lo ha abierto.
    else if (!opts.side) {
      content.tabIndex = -1;
      content.focus();
    }
  }, 0);
  return close;
}

export interface Choice<T> {
  label: string;
  value: T;
  primary?: boolean;
  danger?: boolean;
}

/** Diálogo con varios botones (p. ej. Guardar / No guardar / Cancelar). */
export function ask<T>(title: string, text: string, choices: Choice<T>[], cancelValue: T): Promise<T> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: T) => {
      if (done) return;
      done = true;
      close();
      resolve(v);
    };
    const buttons = choices.map((c) =>
      h(`button.btn${c.primary ? ".primary" : ""}${c.danger ? ".danger" : ""}`, { onclick: () => finish(c.value) }, c.label),
    );
    const d = h("div.dialog.small", { role: "alertdialog", "aria-label": title },
      h("h2", null, title),
      text ? h("p", null, text) : null,
      h("div.buttons", null, h("span.grow"), ...buttons),
    );
    const close = modal(d, () => finish(cancelValue));
    setTimeout(() => (d.querySelector(".btn.primary") as HTMLElement | null)?.focus(), 0);
  });
}

export async function confirm(title: string, text: string, ok = "Aceptar", danger = false): Promise<boolean> {
  return ask(title, text, [
    { label: "Cancelar", value: false },
    { label: ok, value: true, primary: !danger, danger },
  ], false);
}

/** Pide un texto (nombre de archivo, etiqueta…). */
export function prompt(title: string, label: string, value = "", opts: { password?: boolean; okLabel?: string; selectStem?: boolean } = {}): Promise<string | null> {
  return new Promise((resolve) => {
    let done = false;
    const input = h("input.input", { value, type: opts.password ? "password" : "text", "aria-label": label }) as HTMLInputElement;
    const finish = (v: string | null) => {
      if (done) return;
      done = true;
      close();
      resolve(v);
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") finish(input.value);
    });
    const d = h("div.dialog.small", null,
      h("h2", null, title),
      h("label.field-label", null, label, input),
      h("div.buttons", null, h("span.grow"),
        h("button.btn", { onclick: () => finish(null) }, "Cancelar"),
        h("button.btn.primary", { onclick: () => finish(input.value) }, opts.okLabel || "Aceptar")),
    );
    const close = modal(d, () => finish(null));
    setTimeout(() => {
      input.focus();
      const dot = value.lastIndexOf(".");
      if (opts.selectStem && dot > 0) input.setSelectionRange(0, dot);
      else input.select();
    }, 0);
  });
}

// ---------- menú contextual ----------

export interface MenuItem {
  label: string;
  key?: string;
  action?: () => void;
  separator?: boolean;
  title?: boolean;
  disabled?: boolean;
  /** Muestra un cuadradito de color delante (grupos de color). */
  swatch?: string;
  /** 2.5: icono delante, punto de estado detrás del nombre y si es donde se está. */
  icon?: string;
  dot?: "on" | "busy" | "bad";
  current?: boolean;
  /** 1.9: submenú (se abre a la derecha al pasar el ratón o con →). */
  items?: MenuItem[];
}

let openMenu: HTMLElement | null = null;
let openSubs: HTMLElement[] = [];

export function closeMenu() {
  openMenu?.remove();
  openMenu = null;
  closeSubs(0);
}

function closeSubs(level: number) {
  while (openSubs.length > level) openSubs.pop()?.remove();
}

const ARROW = `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>`;

/** Pinta una lista de opciones (menú o submenú). */
function buildMenu(items: MenuItem[], level: number): HTMLElement {
  const m = h("div.menu", { role: "menu" });
  // Sin separadores repetidos ni al principio o al final.
  const list = items.filter((it, i, a) => !(it.separator && (i === 0 || i === a.length - 1 || a[i - 1].separator)));
  for (const it of list) {
    if (it.separator) m.appendChild(h("hr"));
    else if (it.title) m.appendChild(h("div.mtitle", null, it.swatch ? h("span.swatch", { style: { background: it.swatch } }) : null, it.label));
    else {
      const sub = it.items?.length ? it.items : null;
      const ic = it.icon ? h("span.mi") : null;
      if (ic) ic.innerHTML = it.icon!;
      const b = h(`button${it.current ? ".current" : ""}`, {
        role: "menuitem",
        "aria-current": it.current ? "true" : undefined,
        disabled: it.disabled,
        "aria-haspopup": sub ? "menu" : undefined,
        onclick: (e: MouseEvent) => {
          if (sub) {
            e.stopPropagation();
            openSub(b, sub, level);
            return;
          }
          closeMenu();
          it.action?.();
        },
        onmouseenter: () => {
          m.querySelectorAll(":scope > button.active").forEach((x) => x.classList.remove("active"));
          if (sub) {
            b.classList.add("active");
            openSub(b, sub, level);
          } else closeSubs(level);
        },
      }, it.swatch ? h("span.swatch", { style: { background: it.swatch } }) : null, ic, h("span", null, it.label), it.dot ? h(`i.md.${it.dot}`, { "aria-label": it.dot === "on" ? "Conectada" : it.dot === "busy" ? "Conectando" : "Con problemas" }) : null, it.key ? h("span.k", { "aria-label": it.key }, ...it.key.split(/\+(?=.)/).map((x) => h("kbd", null, x))) : null);
      if (sub) {
        const a = h("span.sub-arrow");
        a.innerHTML = ARROW;
        b.appendChild(a);
      }
      m.appendChild(b);
    }
  }
  return m;
}

function place(m: HTMLElement, x: number, y: number) {
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.max(6, Math.min(x, window.innerWidth - r.width - 6))}px`;
  m.style.top = `${Math.max(6, Math.min(y, window.innerHeight - r.height - 6))}px`;
}

function openSub(btn: HTMLElement, items: MenuItem[], level: number) {
  if (openSubs[level] && (openSubs[level] as any)._from === btn) return;
  closeSubs(level);
  const m = buildMenu(items, level + 1);
  (m as any)._from = btn;
  document.body.appendChild(m);
  const r = btn.getBoundingClientRect();
  const mr = m.getBoundingClientRect();
  const x = r.right + mr.width + 4 > window.innerWidth ? r.left - mr.width - 2 : r.right + 2;
  place(m, x, r.top - 5);
  openSubs.push(m);
}

export function contextMenu(x: number, y: number, items: MenuItem[]) {
  closeMenu();
  const m = buildMenu(items, 0);
  document.body.appendChild(m);
  place(m, x, y);
  openMenu = m;
  setTimeout(() => {
    const away = (e: Event) => {
      if (openMenu !== m) return document.removeEventListener("mousedown", away, true);
      const t = e.target as Node;
      if (!m.contains(t) && !openSubs.some((s) => s.contains(t))) {
        closeMenu();
        document.removeEventListener("mousedown", away, true);
      }
    };
    document.addEventListener("mousedown", away, true);
  }, 0);
  const keys = (e: KeyboardEvent) => {
    // Cerrado o sustituido por otro: con dos a la vez, las flechas saltaban de dos en dos.
    if (openMenu !== m) {
      document.removeEventListener("keydown", keys, true);
      return;
    }
    const cur = openSubs[openSubs.length - 1] || openMenu;
    const btns = [...cur.querySelectorAll<HTMLButtonElement>(":scope > button:not(:disabled)")];
    const i = btns.findIndex((b) => b.classList.contains("active"));
    const mark = (n: number) => {
      btns.forEach((b) => b.classList.remove("active"));
      const b = btns[(n + btns.length) % btns.length];
      b?.classList.add("active");
      b?.scrollIntoView({ block: "nearest" });
    };
    if (e.key === "Escape") {
      if (openSubs.length) closeSubs(openSubs.length - 1);
      else closeMenu();
    } else if (e.key === "ArrowDown") mark(i + 1);
    else if (e.key === "ArrowUp") mark(i < 0 ? -1 : i - 1);
    else if (e.key === "ArrowRight" && i >= 0 && btns[i].getAttribute("aria-haspopup")) {
      btns[i].click();
      const sub = openSubs[openSubs.length - 1];
      sub?.querySelector<HTMLButtonElement>(":scope > button:not(:disabled)")?.classList.add("active");
    } else if (e.key === "ArrowLeft" && openSubs.length) closeSubs(openSubs.length - 1);
    else if (e.key === "Enter" && i >= 0) btns[i].click();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  document.addEventListener("keydown", keys, true);
}

export function closeX(onclick: () => void, label = "Cerrar"): HTMLButtonElement {
  return iconButton(I.x, label, null, onclick, "btn-sq.plain");
}

// ---------- 1.9: ventanita bajo un botón (notificaciones, tareas, pestañas) ----------

let openPop: HTMLElement | null = null;

export function closePopover() {
  openPop?.remove();
  openPop = null;
}

/** Abre una ventanita bajo `anchor` (alineada a su derecha). Devuelve el elemento. */
export function popover(anchor: HTMLElement, content: HTMLElement, width = 360): HTMLElement {
  closePopover();
  closeMenu();
  const p = h("div.popover", { style: { width: `${width}px` } }, content);
  document.body.appendChild(p);
  const r = anchor.getBoundingClientRect();
  p.style.top = `${r.bottom + 6}px`;
  p.style.left = `${Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8))}px`;
  openPop = p;
  setTimeout(() => {
    const away = (e: Event) => {
      if (!p.isConnected) return document.removeEventListener("mousedown", away, true);
      if (!p.contains(e.target as Node) && !anchor.contains(e.target as Node)) {
        if (openPop === p) closePopover();
        document.removeEventListener("mousedown", away, true);
      }
    };
    document.addEventListener("mousedown", away, true);
  }, 0);
  const keys = (e: KeyboardEvent) => {
    if (!p.isConnected) return document.removeEventListener("keydown", keys, true);
    if (e.key === "Escape") {
      e.stopPropagation();
      closePopover();
    }
  };
  document.addEventListener("keydown", keys, true);
  return p;
}

/** Panel de notificaciones (campana). */
export function noticesPanel(anchor: HTMLElement) {
  if (openPop && anchor.getAttribute("aria-expanded") === "true") {
    closePopover();
    return;
  }
  const list = h("div.pop-list");
  const fill = () => {
    list.replaceChildren();
    if (!notices.length) list.appendChild(h("div.pop-empty", null, "Sin notificaciones"));
    for (const n of notices) {
      const ic = h("span.n-ic");
      ic.innerHTML = n.kind === "error" ? I.alert : I.info;
      list.appendChild(h(`div.notif${n.kind === "error" ? ".error" : ""}`, null, ic, h("div.n-body", null, n.msg),
        h("span.n-time", null, new Date(n.at).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" }))));
    }
  };
  fill();
  const content = h("div", null,
    h("div.pop-head", null, h("span", null, "Notificaciones"), h("span.grow"),
      h("button.btn.small", { onclick: () => { clearNotices(); fill(); } }, "Borrar todo")),
    list);
  const p = popover(anchor, content, 380);
  anchor.setAttribute("aria-expanded", "true");
  const mo = new MutationObserver(() => {
    if (p.isConnected) return;
    anchor.setAttribute("aria-expanded", "false");
    mo.disconnect();
  });
  mo.observe(document.body, { childList: true });
  markNoticesSeen();
}
