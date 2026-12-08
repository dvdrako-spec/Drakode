// Piezas de interfaz comunes: tooltips, avisos, diálogos y menús contextuales.
import { h, svg } from "./util";
import { I } from "./icons";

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

let toastHost: HTMLElement | null = null;

/** 1.6: últimos errores enseñados (para el informe de errores). */
export const recentErrors: string[] = [];
export function noteError(msg: string) {
  recentErrors.push(`${new Date().toLocaleTimeString("es-ES")} ${msg}`);
  if (recentErrors.length > 40) recentErrors.shift();
}

export function toast(msg: string, kind: "info" | "error" = "info", ms = 3500, action?: [string, () => void]) {
  if (kind === "error") noteError(msg);
  if (!toastHost) {
    toastHost = h("div.toast-host");
    document.body.appendChild(toastHost);
  }
  // 1.7: aviso con un botón (p. ej. «Restaurar» o «Reproducir»).
  const t = h(`div.toast${kind === "error" ? ".error" : ""}${action ? ".with-action" : ""}`, null, h("span", null, msg),
    action ? h("button.btn.small", { onclick: () => { t.remove(); action[1](); } }, action[0]) : null);
  toastHost.appendChild(t);
  setTimeout(() => t.remove(), kind === "error" ? Math.max(ms, 6000) : ms);
}

// ---------- diálogos ----------

const openDialogs: HTMLElement[] = [];

/**
 * ¿Hay algo encima de las sesiones? Diálogos, menús (clic derecho), Ctrl+K…
 * 1.8: las pestañas web (un navegador nativo que se pinta encima de todo) se
 * apartan mientras tanto, así no tapan ni cortan los menús.
 */
export function isDialogOpen() {
  return openDialogs.length > 0 || !!document.querySelector(OVERLAYS);
}

const OVERLAYS = "body > .menu, body > .qo-scrim, body > .scrim, body > .find-float, body > .popover";

// Cualquier menú o ventana que se añada o quite del body avisa a las webs.
new MutationObserver((muts) => {
  const hit = (n: Node) => n instanceof HTMLElement && n.matches(OVERLAYS.replace(/body > /g, ""));
  if (muts.some((m) => [...m.addedNodes, ...m.removedNodes].some(hit))) document.dispatchEvent(new Event("drakode-overlay"));
}).observe(document.body, { childList: true });

/** Abre un diálogo modal y devuelve una función para cerrarlo. */
export function modal(content: HTMLElement, onEscape?: () => void): () => void {
  const scrim = h("div.scrim", null, content);
  const close = () => {
    scrim.remove();
    const i = openDialogs.indexOf(scrim);
    if (i >= 0) openDialogs.splice(i, 1);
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
    }
  };
  document.addEventListener("keydown", onKey, true);
  document.body.appendChild(scrim);
  openDialogs.push(scrim);
  // Las pestañas web (un navegador nativo encima) se apartan mientras hay un diálogo.
  document.dispatchEvent(new Event("drakode-overlay"));
  setTimeout(() => {
    const f = content.querySelector<HTMLElement>("[autofocus], input, .btn.primary");
    f?.focus();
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
}

let openMenu: HTMLElement | null = null;

export function closeMenu() {
  openMenu?.remove();
  openMenu = null;
}

export function contextMenu(x: number, y: number, items: MenuItem[]) {
  closeMenu();
  const m = h("div.menu", { role: "menu" });
  for (const it of items) {
    if (it.separator) m.appendChild(h("hr"));
    else if (it.title) m.appendChild(h("div.mtitle", null, it.label));
    else
      m.appendChild(
        h("button", {
          role: "menuitem",
          disabled: it.disabled,
          onclick: () => {
            closeMenu();
            it.action?.();
          },
        }, it.swatch ? h("span.swatch", { style: { background: it.swatch } }) : null, h("span", null, it.label), it.key ? h("span.k", null, it.key) : null),
      );
  }
  document.body.appendChild(m);
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.min(x, window.innerWidth - r.width - 6)}px`;
  m.style.top = `${Math.min(y, window.innerHeight - r.height - 6)}px`;
  openMenu = m;
  setTimeout(() => {
    const away = (e: Event) => {
      if (!m.contains(e.target as Node)) {
        closeMenu();
        document.removeEventListener("mousedown", away, true);
      }
    };
    document.addEventListener("mousedown", away, true);
  }, 0);
  const keys = (e: KeyboardEvent) => {
    if (!openMenu) {
      document.removeEventListener("keydown", keys, true);
      return;
    }
    if (e.key === "Escape") {
      closeMenu();
      e.stopPropagation();
    }
  };
  document.addEventListener("keydown", keys, true);
}

export function closeX(onclick: () => void, label = "Cerrar"): HTMLButtonElement {
  return iconButton(I.x, label, null, onclick, "btn-sq.plain");
}
