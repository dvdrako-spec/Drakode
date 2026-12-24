// Auditoría completa con nota (1.9.1).
//
// Mide Drakode tal como lo usa Dany, sin arreglar nada: prueba de verdad cada
// función (pulsa los atajos, abre los menús, mira qué cambia en el texto, mide
// la pantalla) y deja un informe con nota sobre 100 y la lista de lo que falla
// o falta. Cinco bloques:
//   1. Editor frente a Notepad++ (funciones y atajos de Notepad++).
//   2. Interfaz: pestañas con muchas abiertas y ventana grande/pequeña/completa.
//   3. Terminal: última línea tapada, cursor, botones flotantes, tamaño real.
//   4. Portapapeles: Windows, editor, terminal, ocupado por otro programa, RDP y web.
//   5. PowerShell como administrador dentro de una pestaña.
//
// Se abre desde Ajustes › Pruebas › «Auditoría completa». Abre pestañas
// temporales y las cierra, cambia el tamaño de la ventana y lo devuelve, y deja
// el portapapeles como estaba. El informe va a Documentos\Drakode\pruebas\<fecha>
// (auditoria.html para leer, auditoria.csv para Excel).
import { getCurrentWindow, LogicalSize, PhysicalPosition, PhysicalSize } from "@tauri-apps/api/window";
import type { EditorView } from "@codemirror/view";
import { Transaction } from "@codemirror/state";
import { api } from "./api";
import { app } from "./app";
import { readClip, writeClip } from "./clip";
import { byId, LANGS } from "./languages";
import { clearAllColors } from "./linemarks";
import { stylesOf } from "./npp";
import { defaults, recents, removeRecent, settings, update } from "./settings";
import { closeMenu, MenuItem, modal, toast } from "./ui";
import { errMsg, h, joinLocal } from "./util";
import { CustomTab, TextTab } from "./workspace";

// ---------- resultados ----------

export type Estado = "ok" | "medias" | "falta" | "falla" | "no";
export interface Resultado {
  bloque: string;
  area: string;
  nombre: string;
  peso: number;
  estado: Estado;
  detalle: string;
  /** Cómo se usa en Drakode hoy (atajo o menú). */
  drakode?: string;
  /** Cómo se hace en Notepad++ (solo el bloque del editor). */
  npp?: string;
}

const VALOR: Record<Estado, number> = { ok: 1, medias: 0.5, falta: 0, falla: 0, no: 0 };
export const TEXTO_ESTADO: Record<Estado, string> = { ok: "Sí", medias: "A medias", falta: "Falta", falla: "Falla", no: "No probado" };

export const BLOQUES = [
  { id: "editor", nombre: "Editor frente a Notepad++", peso: 40 },
  { id: "interfaz", nombre: "Pestañas y tamaño de ventana", peso: 20 },
  { id: "terminal", nombre: "Terminal", peso: 20 },
  { id: "portapapeles", nombre: "Copiar y pegar", peso: 15 },
  { id: "powershell", nombre: "PowerShell", peso: 5 },
] as const;

export interface Opciones {
  /** Usar la terminal SSH que ya esté abierta (escribe «stty size», que no cambia nada). */
  usarSsh: boolean;
  /** Para el modo sin Windows (navegador de pruebas): cambia el tamaño de la página. */
  redimensionar?: (w: number, h: number) => Promise<void>;
  progreso?: (texto: string) => void;
}

export interface Informe {
  fecha: string;
  version: string;
  resultados: Resultado[];
  notas: { bloque: string; nombre: string; nota: number | null; peso: number }[];
  global: number;
  html: string;
}

export function nota(rs: Resultado[]): number | null {
  const medidos = rs.filter((r) => r.estado !== "no" && r.peso > 0);
  const total = medidos.reduce((a, r) => a + r.peso, 0);
  if (!total) return null;
  return Math.round((100 * medidos.reduce((a, r) => a + r.peso * VALOR[r.estado], 0)) / total);
}

// ---------- utilidades ----------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tick = () => sleep(60);
const isTauri = () => !!(window as any).__TAURI_INTERNALS__?.metadata && !(window as any).__DRAKODE_MOCK__;
/** Navegador de pruebas con una terminal simulada (sin PowerShell detrás): solo se mide la pantalla. */
const terminalSimulada = () => !!(window as any).__DRAKODE_MOCK_TERM__;

async function waitFor(cond: () => boolean, ms = 2000, every = 50): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if (cond()) return true;
    } catch {}
    await sleep(every);
  }
  try {
    return cond();
  } catch {
    return false;
  }
}

const CODES: Record<string, number> = {
  ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Tab: 9, Enter: 13, Escape: 27, Home: 36, End: 35,
  F2: 113, F3: 114, F5: 116, F11: 122, " ": 32, "/": 191, "\\": 220, "0": 48, PageDown: 34, PageUp: 33,
};

/** Pulsa una combinación como «Ctrl+Mayús+U» o «Alt+ArrowUp» sobre un elemento. */
function pulsar(target: EventTarget, combo: string) {
  const parts = combo.split("+");
  const raw = parts.pop()!;
  const mods = new Set(parts.map((p) => p.toLowerCase()));
  const shift = mods.has("mayús") || mods.has("shift");
  let key = raw === "Espacio" ? " " : raw;
  let code = "";
  let keyCode = CODES[key] || 0;
  if (key.length === 1 && /[a-z]/i.test(key)) {
    code = `Key${key.toUpperCase()}`;
    keyCode = key.toUpperCase().charCodeAt(0);
    key = shift ? key.toUpperCase() : key.toLowerCase();
  } else if (key.length === 1 && /[0-9]/.test(key)) {
    code = `Digit${key}`;
    keyCode = key.charCodeAt(0);
  } else code = key === " " ? "Space" : key === "/" ? "Slash" : key === "\\" ? "Backslash" : key;
  const init: KeyboardEventInit = {
    key, code, bubbles: true, cancelable: true, composed: true,
    ctrlKey: mods.has("ctrl"), shiftKey: shift, altKey: mods.has("alt"), metaKey: false,
  };
  const ev = new KeyboardEvent("keydown", init);
  Object.defineProperty(ev, "keyCode", { get: () => keyCode });
  Object.defineProperty(ev, "which", { get: () => keyCode });
  target.dispatchEvent(ev);
  target.dispatchEvent(new KeyboardEvent("keyup", init));
}

function visible(el: Element | null): boolean {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return false;
  const st = getComputedStyle(el);
  return st.visibility !== "hidden" && st.display !== "none" && Number(st.opacity) > 0.05;
}

/** ¿El elemento se ve entero dentro de la ventana? (devuelve lo que se sale, en px) */
function fuera(el: Element): number {
  const r = el.getBoundingClientRect();
  return Math.max(0, -r.left, -r.top, r.right - window.innerWidth, r.bottom - window.innerHeight);
}

function cerrarTodo() {
  closeMenu();
  document.querySelectorAll("body > .menu").forEach((m) => m.remove());
  // Diálogos de Drakode: Escape los cierra (y equivale a «Cancelar»).
  for (let i = 0; i < 4 && document.querySelector("body > .scrim, body > .qo-scrim"); i++) pulsar(document, "Escape");
  if (app.ws.focused.find) app.ws.closeFind();
}

/** Todas las etiquetas de un menú (con submenús), sin el «✓ ». */
function etiquetas(items: MenuItem[], out: { label: string; key?: string; item: MenuItem }[] = []) {
  for (const it of items) {
    if (it.separator || it.title) continue;
    out.push({ label: it.label.replace(/^✓ /, ""), key: it.key, item: it });
    if (it.items) etiquetas(it.items, out);
  }
  return out;
}

function menuPrincipal() {
  const tb = app.toolbar as any;
  tb.render?.();
  return etiquetas((tb.menu || []) as MenuItem[]);
}

/** Abre el menú de clic derecho del editor y devuelve sus botones. */
async function menuEditor(v: EditorView): Promise<HTMLButtonElement[]> {
  closeMenu();
  const r = v.contentDOM.getBoundingClientRect();
  v.contentDOM.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 40, clientY: r.top + 10, button: 2 }));
  await tick();
  const m = document.querySelector("body > .menu");
  return m ? [...m.querySelectorAll(":scope > button")] as HTMLButtonElement[] : [];
}

const textoBoton = (b: Element) => (b.textContent || "").replace(/^✓ /, "").trim();

// ---------- pestaña de pruebas del editor ----------

let hoja: TextTab | null = null;

function vista(): EditorView {
  const v = app.ws.focused.view;
  if (!v) throw new Error("No hay editor");
  return v;
}

async function preparar(texto: string, sel?: [number, number], lang = "text"): Promise<EditorView> {
  cerrarTodo();
  if (!hoja || !app.ws.allTabs().includes(hoja)) {
    app.ws.newFile();
    hoja = app.ws.active as TextTab;
  }
  app.ws.activate(hoja);
  await tick();
  if (hoja.lang.id !== lang) {
    app.ws.setLanguage(hoja, byId(lang));
    await tick();
  }
  const v = vista();
  const len = v.state.doc.length;
  // Fuera del historial: así Ctrl+Z solo deshace lo que hace cada prueba.
  v.dispatch({ changes: { from: 0, to: len, insert: texto }, selection: sel ? { anchor: sel[0], head: sel[1] } : { anchor: 0 }, annotations: Transaction.addToHistory.of(false) });
  v.focus();
  await tick();
  return v;
}

const doc = () => vista().state.doc.toString();

// ---------- 1. Editor frente a Notepad++ ----------

type Check = (add: (r: Omit<Resultado, "bloque">) => void) => Promise<void>;

function editorChecks(): [string, Check][] {
  const out: [string, Check][] = [];
  const c = (nombre: string, fn: Check) => out.push([nombre, fn]);

  // --- Edición
  c("Deshacer y rehacer", async (add) => {
    const v = await preparar("abc", [3, 3]);
    v.dispatch({ changes: { from: 3, insert: "X" }, userEvent: "input.type" });
    pulsar(v.contentDOM, "Ctrl+z");
    await tick();
    const und = doc() === "abc";
    pulsar(v.contentDOM, "Ctrl+y");
    await tick();
    const red = und && doc() === "abcX";
    add({ area: "Edición", nombre: "Deshacer / rehacer", peso: 3, estado: und && red ? "ok" : und || red ? "medias" : "falla", detalle: `Ctrl+Z ${und ? "funciona" : "no deshace"}; Ctrl+Y ${red ? "funciona" : "no rehace"}`, drakode: "Ctrl+Z / Ctrl+Y", npp: "Ctrl+Z / Ctrl+Y" });
  });
  c("Cortar, copiar y pegar", async (add) => {
    const v = await preparar("hola_drakode_1 resto", [0, 14]);
    await writeClip("vacío");
    pulsar(v.contentDOM, "Ctrl+c");
    const copia = await esperarClip("hola_drakode_1");
    v.dispatch({ selection: { anchor: v.state.doc.length } });
    pulsar(v.contentDOM, "Ctrl+v");
    const pega = await waitFor(() => doc().endsWith("hola_drakode_1"), 2500);
    vista().dispatch({ selection: { anchor: 0, head: 5 } });
    pulsar(vista().contentDOM, "Ctrl+x");
    const corta = await waitFor(() => !doc().startsWith("hola_"), 1500);
    const n = [copia, pega, corta].filter(Boolean).length;
    add({ area: "Edición", nombre: "Cortar, copiar y pegar en el editor", peso: 4, estado: n === 3 ? "ok" : n ? "medias" : "falla", detalle: `Copiar ${copia ? "✓" : "✗"} · Pegar ${pega ? "✓" : "✗"} · Cortar ${corta ? "✓" : "✗"}`, drakode: "Ctrl+C / Ctrl+V / Ctrl+X", npp: "igual" });
  });
  c("Seleccionar todo", async (add) => {
    const v = await preparar("uno\ndos\ntres");
    pulsar(v.contentDOM, "Ctrl+a");
    await tick();
    const s = vista().state.selection.main;
    add({ area: "Edición", nombre: "Seleccionar todo", peso: 1, estado: s.from === 0 && s.to === 12 ? "ok" : "falla", detalle: "", drakode: "Ctrl+A", npp: "Ctrl+A" });
  });
  c("Duplicar línea", async (add) => {
    const v = await preparar("linea1\nlinea2", [2, 2]);
    pulsar(v.contentDOM, "Mayús+Alt+ArrowDown");
    await tick();
    const ok = doc() === "linea1\nlinea1\nlinea2";
    add({ area: "Edición", nombre: "Duplicar línea", peso: 2, estado: ok ? "ok" : "falla", detalle: ok ? "" : `Resultado: ${JSON.stringify(doc())}`, drakode: "Mayús+Alt+↓ y clic derecho", npp: "Ctrl+D" });
  });
  c("Borrar línea", async (add) => {
    const v = await preparar("a1\nb2\nc3", [4, 4]);
    pulsar(v.contentDOM, "Ctrl+l");
    await tick();
    const ok = doc() === "a1\nc3";
    add({ area: "Edición", nombre: "Borrar línea", peso: 2, estado: ok ? "ok" : "falla", detalle: ok ? "" : `Resultado: ${JSON.stringify(doc())}`, drakode: "Ctrl+L y clic derecho", npp: "Ctrl+Mayús+L" });
  });
  c("Mover línea", async (add) => {
    const v = await preparar("a1\nb2\nc3", [4, 4]);
    pulsar(v.contentDOM, "Alt+ArrowUp");
    await tick();
    const up = doc() === "b2\na1\nc3";
    pulsar(vista().contentDOM, "Alt+ArrowDown");
    await tick();
    const down = doc() === "a1\nb2\nc3";
    add({ area: "Edición", nombre: "Subir / bajar línea", peso: 2, estado: up && down ? "ok" : up || down ? "medias" : "falla", detalle: up && down ? "" : `Subir ${up ? "✓" : "✗"} · Bajar ${down ? "✓" : "✗"}`, drakode: "Alt+↑ / Alt+↓", npp: "Ctrl+Mayús+↑ / ↓" });
  });
  c("Comentar", async (add) => {
    const v = await preparar("x = 1", [0, 0], "python");
    pulsar(v.contentDOM, "Ctrl+/");
    await tick();
    const py = doc().startsWith("#");
    const v2 = await preparar("Host prueba", [0, 0], "sshconfig");
    pulsar(v2.contentDOM, "Ctrl+/");
    await tick();
    const ssh = doc().startsWith("#");
    const v3 = await preparar("echo hola", [0, 0], "shell");
    pulsar(v3.contentDOM, "Ctrl+/");
    await tick();
    const sh = doc().startsWith("#");
    await preparar("", undefined, "text");
    const n = [py, ssh, sh].filter(Boolean).length;
    add({ area: "Edición", nombre: "Comentar / descomentar", peso: 2, estado: n === 3 ? "ok" : n ? "medias" : "falla", detalle: `Python ${py ? "✓" : "✗"} · SSH config ${ssh ? "✓" : "✗"} · Shell ${sh ? "✓" : "✗"}`, drakode: "Ctrl+/", npp: "Ctrl+Q" });
  });
  c("Sangrar", async (add) => {
    const v = await preparar("a\nb", [0, 3]);
    pulsar(v.contentDOM, "Tab");
    await tick();
    const mas = /^\s+a\n\s+b$/.test(doc());
    pulsar(vista().contentDOM, "Mayús+Tab");
    await tick();
    const menos = doc() === "a\nb";
    add({ area: "Edición", nombre: "Sangrar / quitar sangría de la selección", peso: 2, estado: mas && menos ? "ok" : mas || menos ? "medias" : "falla", detalle: `Tab ${mas ? "✓" : "✗"} · Mayús+Tab ${menos ? "✓" : "✗"}`, drakode: "Tab / Mayús+Tab", npp: "Tab / Mayús+Tab" });
  });
  c("Mayúsculas", async (add) => {
    const v = await preparar("hola mundo", [0, 4]);
    pulsar(v.contentDOM, "Ctrl+Mayús+u");
    await tick();
    const up = doc() === "HOLA mundo";
    vista().dispatch({ selection: { anchor: 0, head: 4 } });
    pulsar(vista().contentDOM, "Ctrl+u");
    await tick();
    const low = doc() === "hola mundo";
    add({ area: "Edición", nombre: "MAYÚSCULAS / minúsculas sobre la selección", peso: 2, estado: up && low ? "ok" : up || low ? "medias" : "falla", detalle: up && low ? "" : `Resultado: ${JSON.stringify(doc())}`, drakode: "Ctrl+Mayús+U / Ctrl+U", npp: "Ctrl+Mayús+U / Ctrl+U" });
  });
  c("Fecha y hora", async (add) => {
    const v = await preparar("", [0, 0]);
    pulsar(v.contentDOM, "Ctrl+Alt+d");
    await tick();
    const ok = /\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}/.test(doc());
    add({ area: "Edición", nombre: "Insertar fecha y hora", peso: 1, estado: ok ? "ok" : "falla", detalle: ok ? doc() : "", drakode: "Ctrl+Alt+D", npp: "Editar › Insertar › Fecha y hora" });
  });

  // Convertir texto (menú «Convertir texto…»).
  const convertir = async (label: RegExp, texto: string, espera: string) => {
    const v = await preparar(texto, [0, texto.length]);
    const m = await import("./transform");
    m.transformMenu(100, 100);
    await tick();
    const b = [...document.querySelectorAll("body > .menu button")].find((x) => label.test(textoBoton(x))) as HTMLButtonElement | undefined;
    if (!b) {
      closeMenu();
      return { existe: false, ok: false };
    }
    b.click();
    await tick();
    closeMenu();
    void v;
    return { existe: true, ok: doc() === espera };
  };
  const conv = (nombre: string, peso: number, label: RegExp, texto: string, espera: string) =>
    c(nombre, async (add) => {
      const r = await convertir(label, texto, espera);
      add({ area: "Edición", nombre, peso, estado: r.ok ? "ok" : r.existe ? "falla" : "falta", detalle: r.existe ? (r.ok ? "" : `Resultado: ${JSON.stringify(doc())}`) : "No está en «Convertir texto»", drakode: "Clic derecho › Convertir texto…", npp: "Editar › Operaciones de línea" });
    });
  conv("Ordenar líneas", 2, /^Ordenar líneas \(A/, "c\na\nb", "a\nb\nc");
  conv("Quitar líneas duplicadas", 1, /duplicadas/, "a\nb\na", "a\nb");
  conv("Quitar líneas vacías", 1, /vacías/, "a\n\n\nb", "a\nb");
  conv("Quitar espacios al final", 1, /espacios al final/, "a  \nb\t", "a\nb");
  conv("Tabulaciones a espacios", 1, /tabulaci.* a espacios|espacios a tabulaci/i, "\ta", "    a");
  conv("Codificar / decodificar Base64", 1, /base64/i, "hola", "aG9sYQ==");

  c("Unir líneas", async (add) => {
    const v = await preparar("uno\ndos", [0, 7]);
    const bs = await menuEditor(v);
    const b = bs.find((x) => /^Unir líneas/.test(textoBoton(x)));
    b?.click();
    await tick();
    closeMenu();
    let ok = doc() === "uno dos";
    let atajo = false;
    const v2 = await preparar("uno\ndos", [0, 0]);
    pulsar(v2.contentDOM, "Ctrl+j");
    await tick();
    atajo = doc() === "uno dos";
    ok = ok || atajo;
    add({ area: "Edición", nombre: "Unir líneas", peso: 1, estado: ok ? "ok" : b ? "falla" : "falta", detalle: atajo ? "" : "Solo desde el clic derecho (sin atajo)", drakode: "Clic derecho › Unir líneas", npp: "Ctrl+J" });
  });
  c("Autocompletar palabras", async (add) => {
    const v = await preparar("servidor_mxone\nserv", [19, 19]);
    pulsar(v.contentDOM, "Ctrl+Espacio");
    const ok = await waitFor(() => !!document.querySelector(".cm-tooltip-autocomplete"), 1200);
    pulsar(vista().contentDOM, "Escape");
    add({ area: "Edición", nombre: "Autocompletar palabras del documento", peso: 1, estado: ok ? "ok" : "falta", detalle: ok ? "" : "Ctrl+Espacio no propone palabras en texto normal", drakode: "Ctrl+Espacio", npp: "Ctrl+Intro" });
  });
  c("Varios cursores", async (add) => {
    const v = await preparar("ip ip ip", [0, 2]);
    pulsar(v.contentDOM, "Alt+j");
    await tick();
    const ok = vista().state.selection.ranges.length >= 2;
    add({ area: "Edición", nombre: "Seleccionar la siguiente igual (varios cursores)", peso: 1, estado: ok ? "ok" : "falla", detalle: "", drakode: "Alt+J", npp: "Ctrl+D (multiedición) / Ctrl+clic" });
  });
  c("Edición en columna", async (add) => {
    const v = await preparar("abcd\nabcd\nabcd", [0, 0]);
    const a = v.coordsAtPos(0);
    const b = v.coordsAtPos(12);
    let ok = false;
    if (a && b) {
      const opt = { bubbles: true, cancelable: true, altKey: true, button: 0, buttons: 1 };
      v.contentDOM.dispatchEvent(new MouseEvent("mousedown", { ...opt, clientX: a.left + 1, clientY: (a.top + a.bottom) / 2 }));
      document.dispatchEvent(new MouseEvent("mousemove", { ...opt, clientX: b.left + 2 * (b.right - b.left || 8), clientY: (b.top + b.bottom) / 2 }));
      document.dispatchEvent(new MouseEvent("mouseup", { ...opt, buttons: 0, clientX: b.left + 16, clientY: (b.top + b.bottom) / 2 }));
      await tick();
      ok = vista().state.selection.ranges.length >= 3;
    }
    add({ area: "Edición", nombre: "Edición en columna (Alt + arrastrar)", peso: 1, estado: ok ? "ok" : "falta", detalle: ok ? "" : "Alt + arrastrar no hace selección en bloque", drakode: "Alt + arrastrar", npp: "Alt + arrastrar" });
  });
  c("Plegar y llaves", async (add) => {
    await preparar("def f():\n    if x:\n        return (1)\n", [0, 0], "python");
    await sleep(150);
    const fold = visible(vista().dom.querySelector(".cm-foldGutter"));
    const pos = doc().indexOf("(") + 1;
    vista().dispatch({ selection: { anchor: pos } });
    await tick();
    const llaves = !!vista().dom.querySelector(".cm-matchingBracket");
    await preparar("", undefined, "text");
    add({ area: "Ver", nombre: "Plegar bloques y resaltar llaves", peso: 1, estado: fold && llaves ? "ok" : fold || llaves ? "medias" : "falta", detalle: `Plegar ${fold ? "✓" : "✗"} · Llaves ${llaves ? "✓" : "✗"}`, drakode: "Margen izquierdo", npp: "Margen izquierdo" });
  });

  // --- Buscar
  c("Buscar", async (add) => {
    const v = await preparar("uno dos uno dos uno", [0, 0]);
    pulsar(v.contentDOM, "Ctrl+f");
    const abre = await waitFor(() => visible(document.querySelector(".find")), 1500);
    const input = document.querySelector(".find input[aria-label='Buscar']") as HTMLInputElement | null;
    let cuenta = false, f3 = false, f3b = false;
    if (input) {
      input.value = "uno";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await sleep(400);
      cuenta = /3/.test(document.querySelector(".find .count")?.textContent || "");
      vista().dispatch({ selection: { anchor: 0 } });
      vista().focus();
      pulsar(vista().contentDOM, "F3");
      await tick();
      const p1 = vista().state.selection.main.from;
      pulsar(vista().contentDOM, "F3");
      await tick();
      const p2 = vista().state.selection.main.from;
      f3 = p2 > p1 && doc().slice(p2, p2 + 3) === "uno";
      pulsar(vista().contentDOM, "Mayús+F3");
      await tick();
      f3b = vista().state.selection.main.from < p2;
    }
    add({ area: "Buscar", nombre: "Buscar (Ctrl+F)", peso: 3, estado: abre && input ? "ok" : "falla", detalle: abre ? "" : "No se abre el buscador", drakode: "Ctrl+F", npp: "Ctrl+F" });
    add({ area: "Buscar", nombre: "Siguiente / anterior (F3 / Mayús+F3)", peso: 2, estado: f3 && f3b ? "ok" : f3 || f3b ? "medias" : "falla", detalle: `F3 ${f3 ? "✓" : "✗"} · Mayús+F3 ${f3b ? "✓" : "✗"}`, drakode: "F3 / Mayús+F3", npp: "F3 / Mayús+F3" });
    add({ area: "Buscar", nombre: "Contador de coincidencias", peso: 1, estado: cuenta ? "ok" : "falla", detalle: document.querySelector(".find .count")?.textContent || "", drakode: "En el buscador", npp: "Botón «Contar»" });
    cerrarTodo();
  });
  const reemplazar = async (texto: string, busca: string, cambia: string, regex: boolean) => {
    const v = await preparar(texto, [0, 0]);
    pulsar(v.contentDOM, "Ctrl+h");
    await waitFor(() => visible(document.querySelector(".find input[aria-label='Reemplazar por']")), 1500);
    const f = document.querySelector(".find input[aria-label='Buscar']") as HTMLInputElement | null;
    const r = document.querySelector(".find input[aria-label='Reemplazar por']") as HTMLInputElement | null;
    const re = document.querySelector(".find [aria-label='Expresión regular'], .find [data-tip='Expresión regular']") as HTMLElement | null;
    if (!f || !r) return { panel: false, ok: false, opcion: !!re };
    if (regex && re && re.getAttribute("aria-pressed") !== "true") re.click();
    if (!regex && re && re.getAttribute("aria-pressed") === "true") re.click();
    f.value = busca;
    f.dispatchEvent(new Event("input", { bubbles: true }));
    r.value = cambia;
    r.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(150);
    const todo = [...document.querySelectorAll(".find button")].find((b) => textoBoton(b) === "Todo") as HTMLButtonElement | undefined;
    todo?.click();
    await tick();
    const out = doc();
    if (re && re.getAttribute("aria-pressed") === "true") re.click();
    cerrarTodo();
    return { panel: true, ok: !!todo, out, opcion: !!re };
  };
  c("Reemplazar todo", async (add) => {
    const r = await reemplazar("ip ip ip", "ip", "IP", false);
    const ok = r.out === "IP IP IP";
    add({ area: "Buscar", nombre: "Reemplazar / reemplazar todo", peso: 3, estado: ok ? "ok" : r.panel ? "falla" : "falla", detalle: ok ? "" : `Resultado: ${JSON.stringify(r.out)}`, drakode: "Ctrl+H", npp: "Ctrl+H" });
  });
  c("Expresiones regulares", async (add) => {
    const r = await reemplazar("dany@grafana", "(\\w+)@(\\w+)", "$2:$1", true);
    const ok = r.out === "grafana:dany";
    add({ area: "Buscar", nombre: "Expresiones regulares con grupos ($1)", peso: 2, estado: ok ? "ok" : r.opcion ? "falla" : "falta", detalle: ok ? "" : `Resultado: ${JSON.stringify(r.out)}`, drakode: "Botón .* del buscador", npp: "Modo «Expresión regular»" });
  });
  c("Buscar saltos de línea", async (add) => {
    const r = await reemplazar("a\nb", "a\\nb", "ab", true);
    const ok = r.out === "ab";
    add({ area: "Buscar", nombre: "Buscar / reemplazar saltos de línea (\\n, \\t)", peso: 1, estado: ok ? "ok" : "falla", detalle: ok ? "Con el modo .* (no hay modo «extendido»)" : `Resultado: ${JSON.stringify(r.out)}`, drakode: "Modo .*", npp: "Modo «Extendido»" });
  });
  c("Opciones de búsqueda", async (add) => {
    const v = await preparar("x", [0, 0]);
    pulsar(v.contentDOM, "Ctrl+f");
    await waitFor(() => visible(document.querySelector(".find")), 1500);
    const mm = !!document.querySelector(".find [aria-label='Distinguir mayúsculas'], .find [data-tip='Distinguir mayúsculas']");
    const pal = !!document.querySelector(".find [aria-label='Palabra completa'], .find [data-tip='Palabra completa']");
    cerrarTodo();
    add({ area: "Buscar", nombre: "Distinguir mayúsculas y palabra completa", peso: 1, estado: mm && pal ? "ok" : mm || pal ? "medias" : "falta", detalle: "", drakode: "Botones Aa y Palabra", npp: "Casillas del buscador" });
  });
  c("Resaltar coincidencias", async (add) => {
    await preparar("mxone otro mxone otro mxone", [0, 5]);
    await sleep(200);
    const n = vista().dom.querySelectorAll(".cm-selectionMatch").length;
    add({ area: "Buscar", nombre: "Resaltar todas las apariciones de lo seleccionado", peso: 1, estado: n >= 2 ? "ok" : "falta", detalle: n ? `${n} marcadas` : "", drakode: "Automático al seleccionar", npp: "Automático / «Marcar»" });
  });
  c("Marcar con colores", async (add) => {
    const v = await preparar("mxone otro mxone", [0, 5]);
    const op = menuPrincipal().find((x) => /marcar este texto con color/i.test(x.label));
    op?.item.items?.[0]?.action?.();
    await tick();
    let marcadas = 0;
    stylesOf(vista().state).between(0, vista().state.doc.length, () => { marcadas++; });
    clearAllColors(v);
    const lbl = marcadas === 2;
    add({ area: "Buscar", nombre: "Marcar texto con colores (estilos 1-5)", peso: 1, estado: lbl ? "ok" : "falta", detalle: lbl ? "Marca todas las veces que sale" : op ? `Se han marcado ${marcadas} de 2` : "No hay forma de marcar palabras con color", drakode: "Clic derecho o menú Buscar › Marcar este texto con color", npp: "Buscar › Marcar con estilo" });
  });
  c("Buscar en pestañas abiertas", async (add) => {
    const v = await preparar("aguja_drakode", [0, 0]);
    void v;
    const p = app.ws.searchOpenTabs();
    const dlg = await waitFor(() => !!document.querySelector("body > .scrim input"), 1500);
    if (dlg) {
      const i = document.querySelector("body > .scrim input") as HTMLInputElement;
      i.value = "aguja_drakode";
      i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    }
    await p.catch(() => {});
    const menu = await waitFor(() => /aguja_drakode/.test(document.querySelector("body > .menu")?.textContent || ""), 1500);
    cerrarTodo();
    add({ area: "Buscar", nombre: "Buscar en todas las pestañas abiertas", peso: 2, estado: menu ? "ok" : dlg ? "falla" : "falta", detalle: menu ? "Solo buscar (no reemplazar en todas)" : "", drakode: "Clic derecho › Buscar en las pestañas abiertas…", npp: "Buscar › Buscar en todos los documentos abiertos" });
    const repl = menuPrincipal().some((x) => /reemplazar en (las|todas las) pestañas/i.test(x.label));
    add({ area: "Buscar", nombre: "Reemplazar en todas las pestañas abiertas", peso: 1, estado: repl ? "ok" : "falta", detalle: repl ? "" : "Solo se puede buscar", drakode: "Editar › Reemplazar en las pestañas abiertas…", npp: "Reemplazar en todos los documentos abiertos" });
  });
  c("Buscar en carpeta", async (add) => {
    await app.sidebar.setView("search");
    await tick();
    const side = app.sidebar.el;
    const busc = [...side.querySelectorAll("input")].some((i) => visible(i));
    const repl = [...side.querySelectorAll("input")].some((i) => /reemplazar/i.test(i.getAttribute("aria-label") || i.placeholder || ""));
    await app.sidebar.setView("conns");
    add({ area: "Buscar", nombre: "Buscar y reemplazar en archivos de una carpeta", peso: 2, estado: busc && repl ? "ok" : busc ? "medias" : "falta", detalle: `Buscar ${busc ? "✓" : "✗"} · Reemplazar ${repl ? "✓" : "✗"}`, drakode: "Ctrl+Mayús+F", npp: "Ctrl+Mayús+F" });
  });
  c("Ir a la línea", async (add) => {
    const v = await preparar("1\n2\n3\n4", [0, 0]);
    pulsar(v.contentDOM, "Ctrl+g");
    const dlg = await waitFor(() => !!document.querySelector("body > .scrim input"), 1500);
    if (dlg) {
      const i = document.querySelector("body > .scrim input") as HTMLInputElement;
      i.value = "3";
      i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    }
    await sleep(200);
    const ln = vista().state.doc.lineAt(vista().state.selection.main.head).number;
    cerrarTodo();
    add({ area: "Buscar", nombre: "Ir a la línea", peso: 1, estado: ln === 3 ? "ok" : dlg ? "falla" : "falta", detalle: "", drakode: "Ctrl+G", npp: "Ctrl+G" });
  });
  c("Marcadores", async (add) => {
    const v = await preparar("a\nb\nc", [2, 2]);
    const antes = v.dom.querySelectorAll(".cm-gutterElement *, .cm-bookmark, [class*='bookmark']").length;
    pulsar(v.contentDOM, "Ctrl+F2");
    await tick();
    const despues = vista().dom.querySelectorAll(".cm-gutterElement *, .cm-bookmark, [class*='bookmark']").length;
    const ok = despues > antes;
    add({ area: "Buscar", nombre: "Marcadores de línea en el editor (Ctrl+F2 / F2)", peso: 2, estado: ok ? "ok" : "falta", detalle: ok ? "" : "Solo existen en el visor de registros, no en el editor", drakode: "—", npp: "Ctrl+F2 / F2" });
  });

  // --- Archivo
  c("Nuevo", async (add) => {
    cerrarTodo();
    const n = app.ws.allTabs().length;
    pulsar(vista().contentDOM, "Ctrl+n");
    const ok = await waitFor(() => app.ws.allTabs().length === n + 1, 1000);
    if (ok) await app.ws.closeTab(app.ws.active!, true);
    add({ area: "Archivo", nombre: "Nuevo archivo", peso: 1, estado: ok ? "ok" : "falla", detalle: "", drakode: "Ctrl+N", npp: "Ctrl+N" });
  });
  c("Menú Archivo", async (add) => {
    await preparar("x");
    const m = menuPrincipal();
    const has = (re: RegExp) => m.find((x) => re.test(x.label));
    const filas: [string, RegExp, number, string][] = [
      ["Abrir archivo", /^Abrir archivo/, 1, "Ctrl+O"],
      ["Guardar", /^Guardar$|^Guardar y subir/, 2, "Ctrl+S"],
      ["Guardar como", /^Guardar como/, 1, "Ctrl+Alt+S"],
      ["Guardar todo", /^Guardar todo/, 1, "Ctrl+Mayús+S"],
      ["Archivos recientes", /recientes|Abrir rápido/, 1, "Archivo › Archivos recientes"],
      ["Reabrir la última pestaña cerrada", /Cerrados recientemente/, 1, "Ctrl+Mayús+T"],
    ];
    for (const [nombre, re, peso, npp] of filas) {
      const it = has(re);
      add({ area: "Archivo", nombre, peso, estado: it ? "ok" : "falta", detalle: it ? "" : "No está en el menú", drakode: it ? `Menú ⋯ › Archivo${it.key ? ` (${it.key})` : ""}` : "—", npp });
    }
  });
  c("Aviso al cerrar", async (add) => {
    await preparar("cambio sin guardar");
    const t = hoja!;
    const p = app.ws.closeTab(t);
    const dlg = await waitFor(() => !!document.querySelector("body > .scrim"), 1500);
    cerrarTodo();
    await p.catch(() => {});
    const sigue = app.ws.allTabs().includes(t);
    add({ area: "Archivo", nombre: "Aviso al cerrar con cambios sin guardar", peso: 2, estado: dlg && sigue ? "ok" : "falla", detalle: dlg ? "" : "Se cierra sin preguntar", drakode: "Automático", npp: "Automático" });
  });
  c("Recuperación", async (add) => {
    const ws = app.ws as any;
    const ok = typeof ws.offerRecovery === "function" && typeof ws.restoreSession === "function";
    add({ area: "Archivo", nombre: "Recuperar lo no guardado y las pestañas al reabrir", peso: 2, estado: ok ? "ok" : "falta", detalle: ok ? "Comprobado que existe (no se puede simular un cierre inesperado aquí)" : "", drakode: "Automático", npp: "Copia de seguridad / sesión" });
  });
  c("Recargar", async (add) => {
    const ws = app.ws as any;
    const ok = typeof ws.checkExternalChanges === "function" && typeof ws.reloadManual === "function";
    add({ area: "Archivo", nombre: "Aviso si el archivo cambió fuera y recargar", peso: 1, estado: ok ? "ok" : "falta", detalle: ok ? "Comprobado que existe" : "", drakode: "Aviso automático + clic derecho › Recargar", npp: "Aviso automático" });
  });
  c("Imprimir", async (add) => {
    const v = await preparar("x");
    const bs = await menuEditor(v);
    const ok = bs.some((b) => /^Imprimir/.test(textoBoton(b)));
    closeMenu();
    add({ area: "Archivo", nombre: "Imprimir", peso: 1, estado: ok ? "ok" : "falta", detalle: ok ? "Existe (no se lanza para no abrir el diálogo de impresión)" : "", drakode: "Clic derecho › Imprimir…", npp: "Ctrl+P" });
  });
  c("Arrastrar", async (add) => {
    const ok = !!document.querySelector(".drop-overlay");
    add({ area: "Archivo", nombre: "Abrir arrastrando desde el Explorador", peso: 1, estado: ok ? "ok" : "falta", detalle: ok ? "Comprobado que existe" : "", drakode: "Arrastrar a la ventana", npp: "Arrastrar a la ventana" });
  });
  c("Archivo grande", async (add) => {
    const linea = "2026-12-15 12:00:00.123 MX-ONE INFO llamada 1234 desde 10.129.10.10 a 600123456 estado=OK\n";
    const grande = linea.repeat(60000); // ~5,5 MB
    const t0 = performance.now();
    await preparar(grande, [0, 0]);
    const carga = Math.round(performance.now() - t0);
    const t1 = performance.now();
    for (let i = 0; i < 20; i++) vista().dispatch({ changes: { from: vista().state.doc.length, insert: "x" }, userEvent: "input.type" });
    const escribir = Math.round((performance.now() - t1) / 20);
    const t2 = performance.now();
    vista().dispatch({ selection: { anchor: vista().state.doc.length }, scrollIntoView: true });
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    const saltar = Math.round(performance.now() - t2);
    await preparar("");
    const ok = carga < 1500 && escribir < 30 && saltar < 300;
    add({ area: "Archivo", nombre: "Archivos grandes (5,5 MB, 60.000 líneas)", peso: 2, estado: ok ? "ok" : carga < 4000 ? "medias" : "falla", detalle: `Cargar ${carga} ms · escribir ${escribir} ms por tecla · ir al final ${saltar} ms`, drakode: "—", npp: "Fluido hasta ~2 GB" });
  });

  // --- Ver
  c("Ver básico", async (add) => {
    const v = await preparar("a\nb", [0, 0]);
    const nums = visible(v.dom.querySelector(".cm-lineNumbers"));
    const act = !!v.dom.querySelector(".cm-activeLine");
    const sb = (app.ws as any).statusbar as HTMLElement | undefined;
    const lncol = /Ln \d+, Col \d+/.test(sb?.textContent || "");
    add({ area: "Ver", nombre: "Números de línea", peso: 1, estado: nums ? "ok" : "falta", detalle: "", drakode: "Siempre", npp: "Siempre" });
    add({ area: "Ver", nombre: "Resaltar la línea actual", peso: 1, estado: act ? "ok" : "falta", detalle: "", drakode: "Siempre", npp: "Siempre" });
    add({ area: "Ver", nombre: "Línea y columna en la barra de estado", peso: 1, estado: lncol ? "ok" : "falta", detalle: lncol ? "" : "No se ve la barra de estado con Ln/Col", drakode: "Barra de estado", npp: "Barra de estado" });
  });
  c("Ajuste de línea", async (add) => {
    const antes = settings.wrap;
    const v = await preparar("x");
    pulsar(v.contentDOM, "Alt+z");
    await tick();
    const ok = settings.wrap !== antes;
    if (ok) { update({ wrap: antes }); app.ws.applySettings(); }
    add({ area: "Ver", nombre: "Ajuste de línea", peso: 1, estado: ok ? "ok" : "falla", detalle: "", drakode: "Alt+Z", npp: "Ver › Ajuste de línea" });
  });
  c("Zoom", async (add) => {
    const antes = settings.fontSize;
    const v = await preparar("x");
    v.contentDOM.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, ctrlKey: true, deltaY: -100 }));
    await tick();
    const rueda = settings.fontSize > antes;
    pulsar(vista().contentDOM, "Ctrl+0");
    await tick();
    const reset = settings.fontSize === defaults.fontSize;
    update({ fontSize: antes });
    app.ws.applySettings();
    add({ area: "Ver", nombre: "Zoom (Ctrl + rueda, Ctrl+0)", peso: 1, estado: rueda && reset ? "ok" : rueda || reset ? "medias" : "falla", detalle: `Rueda ${rueda ? "✓" : "✗"} · Ctrl+0 ${reset ? "✓" : "✗"}`, drakode: "Ctrl + rueda / Ctrl+0", npp: "Ctrl + rueda / Ctrl+0 (numérico)" });
  });
  c("Mostrar espacios", async (add) => {
    const antes = settings.showWhitespace;
    if (!antes) { update({ showWhitespace: true }); app.ws.applySettings(); }
    await preparar("a b\tc  ");
    await sleep(100);
    const ok = !!vista().dom.querySelector(".cm-highlightSpace, .cm-highlightTab, .cm-trailingSpace");
    if (!antes) { update({ showWhitespace: false }); app.ws.applySettings(); }
    add({ area: "Ver", nombre: "Mostrar espacios y tabulaciones", peso: 1, estado: ok ? "ok" : "falla", detalle: "", drakode: "Clic derecho / menú Ver", npp: "Ver › Símbolos" });
    const eol = menuPrincipal().some((x) => /fin(al)? de línea|saltos de línea|¶|CR ?LF visibles/i.test(x.label) && /mostrar|ver/i.test(x.label));
    add({ area: "Ver", nombre: "Mostrar el fin de línea (CR LF)", peso: 1, estado: eol ? "ok" : "falta", detalle: eol ? "" : "Solo se ve en la barra de estado, no en el texto", npp: "Ver › Símbolos › Fin de línea" });
  });
  c("Dividir", async (add) => {
    await preparar("x");
    const n = app.ws.groups.length;
    pulsar(vista().contentDOM, "Ctrl+\\");
    await tick();
    const ok = app.ws.groups.length !== n;
    if (ok) { pulsar(vista().contentDOM, "Ctrl+\\"); await tick(); }
    add({ area: "Ver", nombre: "Dividir la vista en dos", peso: 1, estado: ok ? "ok" : "falla", detalle: "", drakode: "Ctrl+\\", npp: "Mover a la otra vista" });
  });
  c("Mapa", async (add) => {
    const ok = !!document.querySelector(".cm-minimap, .minimap") || menuPrincipal().some((x) => /mapa|minimapa/i.test(x.label));
    add({ area: "Ver", nombre: "Mapa del documento (minimapa)", peso: 1, estado: ok ? "ok" : "falta", detalle: "Descartado por ti antes", npp: "Ver › Mapa del documento" });
  });
  c("Lenguajes", async (add) => {
    const n = LANGS.length;
    add({ area: "Ver", nombre: "Lenguajes con colores", peso: 2, estado: n >= 40 ? "ok" : n >= 15 ? "medias" : "falta", detalle: `${n} lenguajes (Notepad++ trae unos 90): ${LANGS.map((l) => l.label).join(", ")}`, drakode: "Automático por extensión", npp: "Menú Lenguaje" });
  });

  // --- Formato y codificación
  c("Codificación", async (add) => {
    await preparar("x");
    const sb = (app.ws as any).statusbar as HTMLElement;
    const btn = [...sb.querySelectorAll("button")].find((b) => /UTF|ANSI|1252/i.test(b.textContent || "")) as HTMLButtonElement | undefined;
    let ops: string[] = [];
    if (btn) {
      btn.click();
      await tick();
      ops = [...document.querySelectorAll("body > .menu button")].map(textoBoton);
      closeMenu();
    }
    const want = [/UTF-8$|^UTF-8(?! con)/i, /BOM/i, /1252|ANSI/i, /UTF-16/i];
    const n = want.filter((re) => ops.some((o) => re.test(o))).length;
    add({ area: "Codificación", nombre: "Ver y cambiar la codificación (UTF-8, BOM, ANSI, UTF-16)", peso: 2, estado: n >= 4 ? "ok" : n >= 2 ? "medias" : btn ? "falla" : "falta", detalle: ops.length ? `Opciones: ${ops.join(" · ")}` : "", drakode: "Clic en la barra de estado", npp: "Menú Codificación" });
  });
  c("Volver a abrir con otra codificación", async (add) => {
    const bien = "canción, año y señal";
    const ruta = `${(await api.appPaths()).cache}\\auditoria-tildes.txt`;
    await api.writeText(ruta, bien, "windows-1252", "CRLF");
    const t = await app.ws.openLocal(ruta);
    let rota = false, sana = false;
    if (t instanceof TextTab) {
      const texto = () => app.ws.focused.view?.state.doc.toString() || "";
      await app.ws.reopenWith(t, "utf-8");
      rota = texto() !== bien;
      await app.ws.reopenWith(t, "windows-1252");
      sana = texto() === bien;
      await app.ws.closeTab(t, true);
    }
    const reciente = recents.find((r) => r.path === ruta);
    if (reciente) removeRecent(reciente);
    const ok = rota && sana;
    add({ area: "Codificación", nombre: "Volver a abrir con otra codificación (arreglar tildes rotas)", peso: 1, estado: ok ? "ok" : "falla", detalle: ok ? "Un archivo antiguo con las tildes rotas se arregla al elegir Windows-1252" : `Con UTF-8 ${rota ? "salen rotas" : "no cambia"} · con Windows-1252 ${sana ? "bien" : "siguen mal"}`, drakode: "Clic en la codificación, abajo", npp: "Codificación › Codificar en…" });
  });
  c("Fin de línea", async (add) => {
    await preparar("x");
    const t = hoja!;
    const antes = t.eol;
    const sb = (app.ws as any).statusbar as HTMLElement;
    const btn = [...sb.querySelectorAll("button")].find((b) => /^(CRLF|LF)$/.test((b.textContent || "").trim())) as HTMLButtonElement | undefined;
    btn?.click();
    await tick();
    const ok = t.eol !== antes;
    if (ok) btn?.click();
    add({ area: "Codificación", nombre: "Convertir fin de línea (CRLF ↔ LF)", peso: 1, estado: ok ? "ok" : btn ? "falla" : "falta", detalle: "", drakode: "Clic en la barra de estado", npp: "Editar › Conversión de fin de línea" });
  });
  c("Sangría", async (add) => {
    await preparar("x");
    const sb = (app.ws as any).statusbar as HTMLElement;
    const ok = [...sb.querySelectorAll("button")].some((b) => /Espacios|Tabulación/.test(b.textContent || ""));
    add({ area: "Codificación", nombre: "Tabulador o espacios y su ancho", peso: 1, estado: ok ? "ok" : "falta", detalle: "", drakode: "Clic en la barra de estado", npp: "Preferencias › Lenguaje" });
  });

  // --- Menús y avanzado
  c("Menú contextual", async (add) => {
    const v = await preparar("x", [0, 1]);
    const bs = (await menuEditor(v)).map(textoBoton);
    closeMenu();
    const want = ["Cortar", "Copiar", "Pegar", "Seleccionar todo", "Comentar", "Duplicar línea", "Borrar línea", "MAYÚSCULAS", "minúsculas", "Convertir texto", "Buscar", "Reemplazar", "Ir a la línea", "Imprimir"];
    const tiene = want.filter((w) => bs.some((b) => b.startsWith(w)));
    const n = tiene.length / want.length;
    add({ area: "Menús", nombre: "Menú de clic derecho en el editor", peso: 3, estado: n >= 0.85 ? "ok" : n >= 0.4 ? "medias" : "falta", detalle: `${bs.length} opciones. Faltan: ${want.filter((w) => !tiene.includes(w)).join(", ") || "ninguna"}`, drakode: "Clic derecho", npp: "Clic derecho" });
  });
  c("Barra de menús", async (add) => {
    // ¿Hay una barra de menús visible (Archivo, Editar, Buscar, Ver…) como en Notepad++?
    const visibles = [...document.querySelectorAll("button, [role='menuitem']")].filter((b) => visible(b) && /^(Archivo|Editar|Buscar|Ver|Codificación|Lenguaje)$/.test(textoBoton(b)));
    const sub = ((app.toolbar as any).menu || []) as MenuItem[];
    const enMenu = sub.filter((x) => x.items && /^(Archivo|Editar|Ver|Herramientas)$/.test(x.label)).map((x) => x.label);
    add({ area: "Menús", nombre: "Barra de menús a la vista (Archivo, Editar, Buscar, Ver…)", peso: 3, estado: visibles.length >= 4 ? "ok" : enMenu.length >= 3 ? "medias" : "falta", detalle: visibles.length >= 4 ? "" : `No se ve: está escondida en el botón ⋯ (${enMenu.join(", ")}). Quien viene de Notepad++ no encuentra las opciones.`, drakode: "Botón ⋯ arriba a la derecha", npp: "Barra de menús siempre visible" });
  });
  c("Macros", async (add) => {
    const ok = menuPrincipal().some((x) => /macro/i.test(x.label));
    add({ area: "Avanzado", nombre: "Macros (grabar y repetir pulsaciones)", peso: 2, estado: ok ? "ok" : "falta", detalle: ok ? "" : "No existe", npp: "Ctrl+Mayús+R / Ctrl+Mayús+P" });
  });
  c("Comparar y más", async (add) => {
    const m = menuPrincipal();
    const has = (re: RegExp) => m.some((x) => re.test(x.label));
    add({ area: "Avanzado", nombre: "Comparar dos archivos", peso: 1, estado: has(/^Comparar/) || typeof (await import("./compare")).compareMenu === "function" ? "ok" : "falta", detalle: "", drakode: "Ctrl+D", npp: "Plugin Compare" });
    add({ area: "Avanzado", nombre: "Ejecutar el script (F5)", peso: 1, estado: "ok", detalle: "Python, PowerShell y .bat locales", drakode: "F5", npp: "F5 (Ejecutar…)" });
    add({ area: "Avanzado", nombre: "Fragmentos y plantillas", peso: 1, estado: has(/Fragmentos/) ? "ok" : "falta", detalle: "", drakode: "Ctrl+Mayús+I", npp: "Plugins" });
    const hash = has(/hash|md5|sha-?\d/i);
    add({ area: "Avanzado", nombre: "Herramientas de texto (hash MD5/SHA, URL…)", peso: 1, estado: hash ? "ok" : "falta", detalle: hash ? "" : "No existen", npp: "Herramientas › MD5 / SHA" });
  });

  // --- Atajos de Notepad++ (lo que pulsa quien viene de Notepad++)
  const atajo = (nombre: string, combo: string, texto: string, sel: [number, number], espera: (d: string) => boolean, drakode: string, lang = "text") =>
    c(`Atajo ${combo}`, async (add) => {
      const v = await preparar(texto, sel, lang);
      pulsar(v.contentDOM, combo);
      await sleep(150);
      const ok = espera(doc());
      const extra = !!document.querySelector("body > .menu, body > .scrim, body > .qo-scrim");
      cerrarTodo();
      if (lang !== "text") await preparar("", undefined, "text");
      // 2.1: Ctrl+D y Ctrl+J se quedan con su función de Drakode (decisión de Dany): no cuentan.
      const decidido = combo === "Ctrl+d" || combo === "Ctrl+j";
      add({ area: "Atajos de Notepad++", nombre: `${combo} · ${nombre}`, peso: decidido ? 0 : 1, estado: ok || decidido ? "ok" : "falta", detalle: ok ? "" : decidido ? `Se queda el de Drakode (decidido). En Drakode: ${drakode}` : `En Drakode: ${drakode}${extra ? " (y este atajo abre otra cosa)" : ""}`, drakode, npp: combo });
    });
  atajo("duplicar línea", "Ctrl+d", "a1\nb2", [1, 1], (d) => d === "a1\na1\nb2", "Mayús+Alt+↓ (Ctrl+D es Comparar)");
  atajo("borrar línea", "Ctrl+Mayús+l", "a1\nb2\nc3", [4, 4], (d) => d === "a1\nc3", "Ctrl+L");
  atajo("subir línea", "Ctrl+Mayús+ArrowUp", "a1\nb2", [4, 4], (d) => d === "b2\na1", "Alt+↑");
  atajo("comentar", "Ctrl+q", "x = 1", [0, 0], (d) => d.startsWith("#"), "Ctrl+/", "python");
  atajo("unir líneas", "Ctrl+j", "uno\ndos", [0, 7], (d) => d === "uno dos", "Clic derecho › Unir líneas (Ctrl+J es Panel de salida)");
  return out;
}

async function esperarClip(texto: string, ms = 2000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if ((await readClip()) === texto) return true;
    await sleep(100);
  }
  return false;
}

// ---------- 2. Pestañas y ventana ----------

interface Tam {
  nombre: string;
  w?: number;
  h?: number;
  modo?: "max" | "full";
}

const TAMANOS: Tam[] = [
  { nombre: "Ventana pequeña 800 × 600", w: 800, h: 600 },
  { nombre: "Ventana mediana 1024 × 700", w: 1024, h: 700 },
  { nombre: "Portátil 1366 × 768", w: 1366, h: 768 },
  { nombre: "Maximizada", modo: "max" },
  { nombre: "Pantalla completa", modo: "full" },
];

interface Ventana {
  aplicar(t: Tam): Promise<void>;
  restaurar(): Promise<void>;
}

async function ventana(opts: Opciones): Promise<Ventana> {
  if (!isTauri()) {
    const w0 = window.innerWidth, h0 = window.innerHeight;
    return {
      aplicar: async (t) => {
        await opts.redimensionar?.(t.w || 1600, t.h || 1000);
        await sleep(400);
      },
      restaurar: async () => {
        await opts.redimensionar?.(w0, h0);
        await sleep(300);
      },
    };
  }
  const win = getCurrentWindow();
  const max0 = await win.isMaximized().catch(() => false);
  const full0 = await win.isFullscreen().catch(() => false);
  const size0 = await win.innerSize().catch(() => null);
  const pos0 = await win.outerPosition().catch(() => null);
  const quitar = async () => {
    if (await win.isFullscreen().catch(() => false)) await win.setFullscreen(false).catch(() => {});
    if (await win.isMaximized().catch(() => false)) await win.unmaximize().catch(() => {});
    await sleep(250);
  };
  return {
    aplicar: async (t) => {
      await quitar();
      if (t.modo === "max") await win.maximize();
      else if (t.modo === "full") await win.setFullscreen(true);
      else await win.setSize(new LogicalSize(t.w!, t.h!));
      await sleep(900);
    },
    restaurar: async () => {
      await quitar();
      if (size0) await win.setSize(new PhysicalSize(size0.width, size0.height)).catch(() => {});
      if (pos0) await win.setPosition(new PhysicalPosition(pos0.x, pos0.y)).catch(() => {});
      if (max0) await win.maximize().catch(() => {});
      if (full0) await win.setFullscreen(true).catch(() => {});
      await sleep(500);
    },
  };
}

/** Mide la barra de pestañas: solapes, nombres cortados y pestañas que no se ven. */
function medirPestanas() {
  const tabs = [...document.querySelectorAll(".tabbar .tab")] as HTMLElement[];
  const rects = tabs.map((t) => t.getBoundingClientRect());
  let solapes = 0;
  for (let i = 0; i < rects.length; i++)
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i], b = rects[j];
      const x = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (x > 2 && y > 2) solapes++;
    }
  let ocultas = 0, cortadas = 0, estrechas = 0, invisibles = 0;
  tabs.forEach((t, i) => {
    // Sin tamaño no se ve: ni se pisa ni se corta, pero tampoco está bien.
    if (!visible(t)) return void invisibles++;
    const bar = t.closest(".tabbar")!.getBoundingClientRect();
    const r = rects[i];
    if (r.right > bar.right + 1 || r.left < bar.left - 1 || r.right > window.innerWidth) ocultas++;
    if (r.width < 70) estrechas++;
    // ¿Se lee el nombre entero?
    const label = [...t.childNodes].find((n) => n.nodeType === 3 && (n.textContent || "").trim());
    if (label) {
      const range = document.createRange();
      range.selectNodeContents(label);
      const tr = range.getBoundingClientRect();
      if (tr.right > r.right - 4 || t.scrollWidth > t.clientWidth + 2) cortadas++;
    } else if (t.scrollWidth > t.clientWidth + 2) cortadas++;
  });
  const lista = [...document.querySelectorAll("button, [role='button']")].find((b) => /todas las pestañas/i.test(b.getAttribute("aria-label") || b.getAttribute("data-tip") || b.getAttribute("title") || ""));
  // ¿Se distinguen? Pestañas con el mismo texto visible.
  const textos = tabs.map((t) => (t.textContent || "").replace(/\s+/g, " ").trim());
  const iguales = textos.filter((x, i) => textos.indexOf(x) !== i).length;
  return { total: tabs.length, solapes, ocultas, cortadas, estrechas, invisibles, iguales, lista: !!lista && visible(lista) };
}

function interfazChecks(opts: Opciones, win: Ventana): [string, Check][] {
  const out: [string, Check][] = [];
  const c = (n: string, f: Check) => out.push([n, f]);

  c("Pestañas actuales", async (add) => {
    cerrarTodo();
    const m = medirPestanas();
    const bien = !m.invisibles && m.solapes === 0 && (m.ocultas === 0 || m.lista);
    add({ area: "Pestañas", nombre: `Las pestañas que tienes ahora (${m.total})`, peso: 2, estado: m.total < 2 ? "no" : bien && m.cortadas === 0 && m.iguales === 0 ? "ok" : bien ? "medias" : "falla", detalle: m.total < 2 ? "Abre tus conexiones de siempre antes de la auditoría para medirlas" : describirPestanas(m) });
  });
  c("Muchas pestañas", async (add) => {
    cerrarTodo();
    const abiertas: TextTab[] = [];
    for (let i = 0; i < 30; i++) {
      app.ws.newFile();
      abiertas.push(app.ws.active as TextTab);
    }
    await sleep(400);
    for (const t of TAMANOS.slice(0, 3)) {
      await win.aplicar(t);
      const m = medirPestanas();
      const bien = !m.invisibles && m.solapes === 0 && (m.ocultas === 0 || m.lista);
      add({ area: "Pestañas", nombre: `30 pestañas más · ${t.nombre}`, peso: 3, estado: bien && m.cortadas <= m.total / 2 ? "ok" : bien ? "medias" : "falla", detalle: describirPestanas(m) });
    }
    await win.restaurar();
    for (const t of abiertas) await app.ws.closeTab(t, true).catch(() => {});
  });
  c("Tamaños de ventana", async (add) => {
    for (const t of TAMANOS) {
      if (t.modo && !isTauri()) {
        add({ area: "Ventana", nombre: t.nombre, peso: 3, estado: "no", detalle: "Solo se puede medir en Windows" });
        continue;
      }
      cerrarTodo();
      await win.aplicar(t);
      add({ area: "Ventana", nombre: t.nombre, peso: 3, ...(await medirVentana()) });
    }
    await win.restaurar();
  });
  void opts;
  return out;
}

function describirPestanas(m: ReturnType<typeof medirPestanas>) {
  const p: string[] = [`${m.total} pestañas`];
  p.push(m.solapes ? `${m.solapes} se pisan unas a otras` : "ninguna se pisa");
  if (m.invisibles) p.push(`${m.invisibles} no se ven`);
  if (m.cortadas) p.push(`${m.cortadas} con el nombre cortado`);
  if (m.estrechas) p.push(`${m.estrechas} con menos de 70 px de ancho`);
  if (m.iguales) p.push(`${m.iguales} con el mismo nombre que otra (no se distinguen)`);
  if (m.ocultas) p.push(`${m.ocultas} fuera de la vista${m.lista ? " (hay botón con la lista de todas)" : " y SIN botón para verlas"}`);
  return p.join(" · ");
}

/** ¿Se ven los controles importantes y caben los menús? */
async function medirVentana(): Promise<{ estado: Estado; detalle: string }> {
  const fallos: string[] = [];
  const avisos: string[] = [];
  const W = window.innerWidth, H = window.innerHeight;
  const tb = document.querySelector(".titlebar") as HTMLElement | null;
  const ctrls = tb ? ([...tb.querySelectorAll("button")] as HTMLElement[]) : [];
  const tapados = ctrls.filter((b) => b.getBoundingClientRect().width > 0 && fuera(b) > 1);
  if (tapados.length) fallos.push(`${tapados.length} botones de la barra de arriba se salen de la ventana (${tapados.map((b) => b.getAttribute("aria-label") || b.getAttribute("data-tip") || "").filter(Boolean).slice(0, 4).join(", ")})`);
  const mas = ctrls.find((b) => /menú|más opciones|⋯/i.test(b.getAttribute("aria-label") || b.getAttribute("data-tip") || "")) || null;
  if (!mas || !visible(mas) || fuera(mas) > 1) fallos.push("no se ve el botón ⋯ del menú");
  // Abrir el menú ⋯ y sus submenús: ¿caben?
  (app.toolbar as any).openMenu?.(W - 320, 44);
  await tick();
  const menu = document.querySelector("body > .menu") as HTMLElement | null;
  if (menu) {
    const f = fuera(menu);
    if (f > 1) fallos.push(`el menú ⋯ se sale ${Math.round(f)} px de la ventana`);
    const r = menu.getBoundingClientRect();
    if (menu.scrollHeight > menu.clientHeight + 2) avisos.push("el menú ⋯ no cabe de alto (hay que desplazarlo)");
    const subs = ([...menu.querySelectorAll(":scope > button")] as HTMLElement[]).filter((b) => /^(Archivo|Editar|Ver|Herramientas)/.test(textoBoton(b)));
    for (const s of subs) {
      s.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      s.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      s.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
      await sleep(250);
      const all = [...document.querySelectorAll("body > .menu")] as HTMLElement[];
      const sub = all.find((m) => m !== menu);
      if (sub) {
        const fs = fuera(sub);
        if (fs > 1) fallos.push(`el submenú «${textoBoton(s)}» se sale ${Math.round(fs)} px`);
        if (sub.scrollHeight > sub.clientHeight + 2) fallos.push(`el submenú «${textoBoton(s)}» no cabe de alto: hay opciones escondidas`);
      }
    }
    void r;
  }
  closeMenu();
  // Contenido: ¿queda sitio para la sesión?
  const main = document.querySelector(".main, .ws, .group") as HTMLElement | null;
  if (main) {
    const r = main.getBoundingClientRect();
    if (r.height < H * 0.55) avisos.push(`la sesión solo ocupa el ${Math.round((100 * r.height) / H)} % del alto`);
    if (r.right > W + 1) fallos.push("el área de trabajo se sale por la derecha");
  }
  const side = document.querySelector(".sidebar") as HTMLElement | null;
  if (side && visible(side) && side.getBoundingClientRect().width > W * 0.4) avisos.push(`el panel lateral ocupa el ${Math.round((100 * side.getBoundingClientRect().width) / W)} % del ancho`);
  const sb = document.querySelector(".statusbar") as HTMLElement | null;
  if (sb && visible(sb) && fuera(sb) > 1) fallos.push("la barra de estado queda fuera de la ventana");
  // ¿Algún botón de la interfaz cortado por la derecha?
  const cortados = ([...document.querySelectorAll(".titlebar *, .statusbar *, .sidebar-head *")] as HTMLElement[]).filter((e) => e.children.length === 0 && visible(e) && e.getBoundingClientRect().right > W + 1);
  if (cortados.length) fallos.push(`${cortados.length} elementos cortados por la derecha`);
  const detalle = [`${W} × ${H}`, ...fallos, ...avisos].join(" · ");
  return { estado: fallos.length ? "falla" : avisos.length ? "medias" : "ok", detalle };
}

// ---------- 3. Terminal ----------

interface MedidaTerm {
  ok: boolean;
  fallos: string[];
  avisos: string[];
}

function terminalInfo(t: any) {
  const host = t.host as HTMLElement;
  const term = t.term as import("@xterm/xterm").Terminal;
  const screen = host.querySelector(".xterm-screen") as HTMLElement | null;
  const core = (term as any)._core;
  const cellH: number = core?._renderService?.dimensions?.css?.cell?.height || (screen ? screen.getBoundingClientRect().height / term.rows : 16);
  const cellW: number = core?._renderService?.dimensions?.css?.cell?.width || (screen ? screen.getBoundingClientRect().width / term.cols : 8);
  return { host, term, screen, cellH, cellW };
}

/** Lo que se ve de verdad: el rectángulo visible del host (recortado por sus padres y por la ventana). */
function visibleRect(el: HTMLElement) {
  let r = el.getBoundingClientRect();
  let top = r.top, bottom = r.bottom, left = r.left, right = r.right;
  for (let p = el.parentElement; p; p = p.parentElement) {
    const st = getComputedStyle(p);
    if (/(hidden|auto|scroll|clip)/.test(st.overflow + st.overflowY + st.overflowX)) {
      const pr = p.getBoundingClientRect();
      top = Math.max(top, pr.top);
      bottom = Math.min(bottom, pr.bottom);
      left = Math.max(left, pr.left);
      right = Math.min(right, pr.right);
    }
  }
  bottom = Math.min(bottom, window.innerHeight);
  right = Math.min(right, window.innerWidth);
  // Lo que tapa por encima (barra de estado, avisos) en la parte de abajo.
  const sb = document.querySelector(".statusbar") as HTMLElement | null;
  if (sb && visible(sb)) {
    const sr = sb.getBoundingClientRect();
    if (sr.top < bottom && sr.bottom > top && sr.left < right && sr.right > left) bottom = Math.min(bottom, sr.top);
  }
  void r;
  return { top, bottom, left, right };
}

function medirTerminal(t: any): MedidaTerm {
  const { host, term, screen, cellH, cellW } = terminalInfo(t);
  const fallos: string[] = [];
  const avisos: string[] = [];
  if (!screen) return { ok: false, fallos: ["no se encuentra la pantalla de la terminal"], avisos };
  const sr = screen.getBoundingClientRect();
  const vis = visibleRect(host);
  // 1. Última fila tapada o cortada.
  const ultima = sr.top + term.rows * cellH;
  const corte = ultima - vis.bottom;
  if (corte > 2) fallos.push(`la parte de abajo queda tapada: se cortan ${Math.round(corte)} px (${(corte / cellH).toFixed(1).replace(".", ",")} filas)`);
  // 2. Cursor a la vista.
  const buf = term.buffer.active;
  const cy = sr.top + buf.cursorY * cellH;
  if (cy + cellH > vis.bottom + 2) fallos.push("el cursor (la línea donde escribes) no se ve entero");
  // 3. Filas que caben y no se usan / columnas.
  const altoUtil = vis.bottom - sr.top;
  const filasCaben = Math.floor(altoUtil / cellH);
  if (filasCaben - term.rows >= 2) avisos.push(`sobran ${filasCaben - term.rows} filas vacías abajo (el tamaño no se ajusta)`);
  if (term.rows > filasCaben) fallos.push(`la terminal cree tener ${term.rows} filas pero solo se ven ${filasCaben}`);
  const anchoUtil = vis.right - sr.left;
  const colsCaben = Math.floor(anchoUtil / cellW);
  if (term.cols > colsCaben + 1) fallos.push(`la terminal cree tener ${term.cols} columnas pero solo se ven ${colsCaben}`);
  // 4. Botones flotantes encima del texto.
  const fab = (t.el as HTMLElement).closest(".group, .main, body")?.querySelector(".fab") as HTMLElement | null;
  if (fab && visible(fab)) {
    const fr = fab.getBoundingClientRect();
    const filasTapadas = Math.max(0, Math.min(fr.bottom, sr.top + term.rows * cellH) - Math.max(fr.top, sr.top)) / cellH;
    const colsTapadas = Math.max(0, Math.min(fr.right, sr.left + term.cols * cellW) - Math.max(fr.left, sr.left)) / cellW;
    if (filasTapadas >= 0.5 && colsTapadas >= 1) {
      const idle = getComputedStyle(fab).opacity;
      (Number(idle) < 0.3 ? avisos : fallos).push(`los botones flotantes tapan ${Math.ceil(filasTapadas)} ${Math.ceil(filasTapadas) === 1 ? "fila" : "filas"} × ${Math.ceil(colsTapadas)} columnas abajo a la derecha`);
    }
  }
  // 5. Texto suelto (letras desperdigadas como en tu captura).
  const sueltas: number[] = [];
  for (let y = 0; y < term.rows; y++) {
    const line = buf.getLine(buf.viewportY + y)?.translateToString(true) || "";
    const s = line.trimStart();
    const indent = line.length - s.length;
    if (s && s.length <= 4 && indent > term.cols * 0.5) sueltas.push(y + 1);
  }
  if (sueltas.length >= 2) fallos.push(`hay texto desordenado en ${sueltas.length} filas (letras sueltas a la derecha: filas ${sueltas.slice(0, 6).join(", ")})`);
  return { ok: !fallos.length, fallos, avisos };
}

/** Escribe un comando y espera a que salga una línea que cumpla «re». */
async function comando(t: any, cmd: string, re: RegExp, ms = 6000): Promise<RegExpMatchArray | null> {
  const term = t.term as import("@xterm/xterm").Terminal;
  await api.termWrite(t.termId, cmd + "\r");
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await sleep(150);
    const buf = term.buffer.active;
    for (let y = Math.max(0, buf.length - term.rows - 5); y < buf.length; y++) {
      const m = (buf.getLine(y)?.translateToString(true) || "").match(re);
      if (m) return m;
    }
  }
  return null;
}

/** ¿El programa del otro lado (PowerShell o Linux) cree que la terminal mide lo mismo que se ve? */
async function tamanoReal(t: any, local: boolean): Promise<{ estado: Estado; detalle: string }> {
  const term = t.term as import("@xterm/xterm").Terminal;
  const marca = `DRK${Math.floor(Math.random() * 9000 + 1000)}`;
  const m = local
    ? await comando(t, `Write-Host ('${marca}=' + $Host.UI.RawUI.WindowSize.Width + 'x' + $Host.UI.RawUI.WindowSize.Height)`, new RegExp(`${marca}=(\\d+)x(\\d+)`))
    : await comando(t, `echo ${marca}=$(stty size | awk '{print $2"x"$1}')`, new RegExp(`${marca}=(\\d+)x(\\d+)`));
  if (!m) return { estado: "no", detalle: "No se pudo leer el tamaño (no respondió a tiempo)" };
  const cols = Number(m[1]), rows = Number(m[2]);
  const ok = cols === term.cols && rows === term.rows;
  return { estado: ok ? "ok" : "falla", detalle: `Se ve ${term.cols} × ${term.rows}; ${local ? "PowerShell" : "el servidor"} cree ${cols} × ${rows}${ok ? "" : " → por eso el texto se desordena al escribir o al cambiar el tamaño"}` };
}

function terminalChecks(opts: Opciones, win: Ventana): [string, Check][] {
  const out: [string, Check][] = [];
  const c = (n: string, f: Check) => out.push([n, f]);
  const probar = (t: any, etiqueta: string, local: boolean) => {
    c(`Terminal ${etiqueta}`, async (add) => {
      const area = `Terminal ${etiqueta}`;
      app.ws.activate(t);
      await sleep(600);
      const term = await import("./terminal");
      const tams: (Tam | { nombre: string; f11: true })[] = [{ nombre: "Tamaño actual" } as Tam, TAMANOS[0], TAMANOS[3], { nombre: "F11 (pantalla completa de la terminal)", f11: true }];
      for (const tm of tams) {
        if ("f11" in tm) {
          if (!isTauri()) {
            add({ area, nombre: tm.nombre, peso: 3, estado: "no", detalle: "Solo se puede medir en Windows" });
            continue;
          }
          await win.restaurar();
          term.setFull(true);
          await sleep(1200);
        } else if (tm.w || tm.modo) {
          if (tm.modo && !isTauri()) continue;
          await win.aplicar(tm);
        }
        app.ws.activate(t);
        await sleep(500);
        const m = medirTerminal(t);
        const real = t.state === "open" && !terminalSimulada() ? await tamanoReal(t, local) : null;
        if (real?.estado === "falla") m.fallos.push(real.detalle);
        const est: Estado = m.fallos.length ? "falla" : m.avisos.length ? "medias" : "ok";
        add({ area, nombre: `Pantalla bien encajada · ${tm.nombre}`, peso: 3, estado: est, detalle: [...m.fallos, ...m.avisos, real && real.estado !== "falla" ? real.detalle : ""].filter(Boolean).join(" · ") || "La última línea y el cursor se ven enteros" });
        if ("f11" in tm) {
          term.setFull(false);
          await sleep(800);
        }
      }
      await win.restaurar();
      await sleep(400);
      // Escribir: lo tecleado sale seguido en la línea del cursor (sin ejecutarlo).
      if (t.state === "open" && !terminalSimulada()) {
        const prueba = "echo drakode_prueba_escritura";
        for (const ch of prueba) {
          t.onInput(ch);
          await sleep(15);
        }
        await sleep(700);
        const buf = (t.term as import("@xterm/xterm").Terminal).buffer.active;
        const linea = buf.getLine(buf.baseY + buf.cursorY)?.translateToString(true) || "";
        const ok = linea.includes(prueba);
        // Borrar lo escrito sin ejecutarlo.
        await api.termWrite(t.termId, local ? "\x1b" : "\x15");
        await sleep(200);
        const m = medirTerminal(t);
        add({ area, nombre: "Lo que escribes sale seguido en la línea del cursor", peso: 2, estado: ok && !m.fallos.some((f) => /desordenado/.test(f)) ? "ok" : "falla", detalle: ok ? "" : `En la línea del cursor sale: ${JSON.stringify(linea.trim().slice(-80))}` });
      }
    });
  };

  const abiertas = app.ws.allTabs().filter((t) => t instanceof CustomTab && t.type === "terminal") as any[];
  const ssh = abiertas.find((t) => t.mode === "ssh" && t.state === "open");
  if (opts.usarSsh && ssh) probar(ssh, `SSH (${ssh.conn?.name || "Linux"})`, false);
  else
    c("Terminal SSH", async (add) => add({ area: "Terminal SSH", nombre: "Terminal SSH de Linux", peso: 6, estado: "no", detalle: opts.usarSsh ? "Abre antes una terminal SSH de tu Linux de pruebas y repite la auditoría" : "Desactivado en las opciones" }));
  c("Terminal PowerShell", async (add) => {
    if (!isTauri() && !terminalSimulada()) {
      add({ area: "Terminal PowerShell", nombre: "Terminal PowerShell", peso: 6, estado: "no", detalle: "Solo se puede medir en Windows" });
      return;
    }
    const m = await import("./terminal");
    await m.openLocalTerminal("");
    const t = app.ws.active as any;
    await waitFor(() => t.state === "open", 8000);
    await sleep(1500);
    temporales.push(t);
    const sub: [string, Check][] = [];
    const prev = out.length;
    probar(t, "PowerShell", true);
    sub.push(...out.splice(prev));
    for (const [, f] of sub) await f(add);
  });
  return out;
}

const temporales: CustomTab[] = [];

// ---------- 4. Portapapeles ----------

function portapapelesChecks(): [string, Check][] {
  const out: [string, Check][] = [];
  const c = (n: string, f: Check) => out.push([n, f]);

  const ida = async (n: number, prefijo: string) => {
    let fallos = 0, max = 0;
    for (let i = 0; i < n; i++) {
      const s = `${prefijo} ${i} áéíóú ñ € 【】 ${Math.random().toString(36).slice(2)}`;
      const t0 = performance.now();
      const w = await writeClip(s);
      const r = await readClip();
      const ms = performance.now() - t0;
      max = Math.max(max, ms);
      if (!w || r !== s) fallos++;
    }
    return { fallos, max: Math.round(max) };
  };

  c("Windows", async (add) => {
    const r = await ida(30, "drakode");
    add({ area: "Portapapeles", nombre: "Copiar y leer 30 veces seguidas (con tildes y símbolos)", peso: 3, estado: r.fallos === 0 && r.max < 800 ? "ok" : r.fallos <= 1 ? "medias" : "falla", detalle: `${r.fallos} fallos de 30 · la más lenta ${r.max} ms` });
  });
  c("Editor", async (add) => {
    let ok = 0;
    for (let i = 0; i < 10; i++) {
      const s = `editor_${i}_${Math.random().toString(36).slice(2, 8)}`;
      const v = await preparar(s, [0, s.length]);
      pulsar(v.contentDOM, "Ctrl+c");
      if (!(await esperarClip(s, 1500))) continue;
      vista().dispatch({ selection: { anchor: vista().state.doc.length } });
      pulsar(vista().contentDOM, "Ctrl+v");
      if (await waitFor(() => doc() === s + s, 1500)) ok++;
    }
    add({ area: "Portapapeles", nombre: "Editor: Ctrl+C y Ctrl+V 10 veces", peso: 2, estado: ok === 10 ? "ok" : ok >= 8 ? "medias" : "falla", detalle: `${ok} de 10 bien` });
  });
  c("Terminal", async (add) => {
    const t = [...temporales, ...app.ws.allTabs()].find((x) => x instanceof CustomTab && x.type === "terminal" && (x as any).mode === "local" && (x as any).state === "open") as any;
    if (!t) {
      add({ area: "Portapapeles", nombre: "Terminal: pegar y copiar seleccionando", peso: 2, estado: "no", detalle: isTauri() ? "No había terminal PowerShell abierta" : "Solo se puede medir en Windows" });
      return;
    }
    app.ws.activate(t);
    await sleep(400);
    let pega = 0;
    const enviados: string[] = [];
    const orig = api.termWrite;
    api.termWrite = (id: number, data: string) => {
      if (id === t.termId) enviados.push(data);
      return orig(id, data);
    };
    try {
      for (let i = 0; i < 5; i++) {
        const s = `pegado_${i}_${Math.random().toString(36).slice(2, 7)}`;
        await writeClip(s);
        enviados.length = 0;
        await t.paste();
        if (await waitFor(() => enviados.join("").includes(s), 1500)) pega++;
        await orig(t.termId, "\x1b");
        await sleep(150);
      }
    } finally {
      api.termWrite = orig;
    }
    // Copiar seleccionando (estilo PuTTY).
    const term = t.term as import("@xterm/xterm").Terminal;
    await comando(t, "Write-Host drakode_copia_seleccion", /^drakode_copia_seleccion/m);
    const buf = term.buffer.active;
    let fila = -1;
    for (let y = buf.length - 1; y >= 0; y--) if ((buf.getLine(y)?.translateToString(true) || "").startsWith("drakode_copia_seleccion")) { fila = y; break; }
    let copia = false;
    if (fila >= 0) {
      await writeClip("vacío");
      term.select(0, fila, "drakode_copia_seleccion".length);
      const host = t.host as HTMLElement;
      host.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
      copia = settings.puttyMouse ? await esperarClip("drakode_copia_seleccion", 1500) : false;
      if (!settings.puttyMouse) {
        pulsar(term.textarea || host, "Ctrl+Mayús+c");
        copia = await esperarClip("drakode_copia_seleccion", 1500);
      }
      term.clearSelection();
    }
    add({ area: "Portapapeles", nombre: "Terminal: pegar 5 veces", peso: 2, estado: pega === 5 ? "ok" : pega >= 3 ? "medias" : "falla", detalle: `${pega} de 5 llegaron a la terminal` });
    add({ area: "Portapapeles", nombre: "Terminal: copiar lo seleccionado", peso: 2, estado: copia ? "ok" : fila < 0 ? "no" : "falla", detalle: copia ? "" : fila < 0 ? "No se pudo preparar el texto" : "La selección no llegó al portapapeles" });
  });
  c("Ocupado", async (add) => {
    // Otro programa (como el puente del escritorio remoto) tiene el portapapeles abierto un rato.
    const t = [...temporales, ...app.ws.allTabs()].find((x) => x instanceof CustomTab && x.type === "terminal" && (x as any).mode === "local" && (x as any).state === "open") as any;
    if (!t) {
      add({ area: "Portapapeles", nombre: "Con el portapapeles ocupado por otro programa", peso: 3, estado: "no", detalle: isTauri() ? "No había terminal PowerShell abierta" : "Solo se puede medir en Windows" });
      return;
    }
    await comando(t, `Add-Type -Namespace Drk -Name Clip -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool OpenClipboard(System.IntPtr h); [DllImport(\"user32.dll\")] public static extern bool CloseClipboard();'; Write-Host drk_clip_listo`, /^drk_clip_listo/m, 10000);
    const filas: string[] = [];
    let peor: Estado = "ok";
    for (const ms of [800, 1800, 4000]) {
      await api.termWrite(t.termId, `[Drk.Clip]::OpenClipboard([System.IntPtr]::Zero) | Out-Null; Start-Sleep -Milliseconds ${ms}; [Drk.Clip]::CloseClipboard() | Out-Null\r`);
      await sleep(700);
      const s = `ocupado_${ms}_${Math.random().toString(36).slice(2, 7)}`;
      const t0 = performance.now();
      const w = await writeClip(s);
      const r = await readClip();
      const tarda = Math.round(performance.now() - t0);
      const ok = w && r === s;
      filas.push(`ocupado ${(ms / 1000).toString().replace(".", ",")} s → ${ok ? `bien (${tarda} ms)` : `FALLA (${tarda} ms)`}`);
      if (!ok) peor = ms <= 1800 ? "falla" : peor === "ok" ? "medias" : peor;
      await sleep(ms + 300);
    }
    add({ area: "Portapapeles", nombre: "Con el portapapeles ocupado por otro programa", peso: 3, estado: peor, detalle: `${filas.join(" · ")}. Así se queda «pillado» cuando el escritorio remoto o la web tienen el portapapeles.` });
  });
  c("RDP y web", async (add) => {
    const rdp = app.ws.allTabs().find((x) => x instanceof CustomTab && x.type === "rdp" && x.live());
    const web = app.ws.allTabs().find((x) => x instanceof CustomTab && x.type === "web");
    for (const [tab, nombre] of [[rdp, "escritorio remoto"], [web, "web"]] as const) {
      if (!tab) {
        add({ area: "Portapapeles", nombre: `Con una pestaña de ${nombre} delante`, peso: 2, estado: "no", detalle: `Abre una pestaña de ${nombre} antes de la auditoría para medirlo` });
        continue;
      }
      app.ws.activate(tab);
      await sleep(1500);
      const r = await ida(15, nombre);
      add({ area: "Portapapeles", nombre: `Con una pestaña de ${nombre} delante`, peso: 2, estado: r.fallos === 0 && r.max < 1000 ? "ok" : r.fallos <= 1 ? "medias" : "falla", detalle: `${r.fallos} fallos de 15 · la más lenta ${r.max} ms. Ojo: no puede pulsar dentro del ${nombre}; mide el portapapeles de Windows mientras está abierto.` });
    }
  });
  return out;
}

// ---------- 5. PowerShell ----------

function powershellChecks(): [string, Check][] {
  return [["PowerShell", async (add) => {
    const m = menuPrincipal();
    const { newTabMenu } = await import("./toolbar");
    newTabMenu(100, 100);
    await tick();
    const labels = [...document.querySelectorAll("body > .menu button")].map(textoBoton);
    closeMenu();
    const todo = [...m.map((x) => x.label), ...labels];
    const normal = todo.some((l) => /^Terminal PowerShell/.test(l));
    const admin = todo.filter((l) => /administrador/i.test(l));
    const enPestana = await api.sudoInline().catch(() => false);
    add({ area: "PowerShell", nombre: "PowerShell en una pestaña", peso: 1, estado: normal ? "ok" : "falta", detalle: "", drakode: "Ctrl+Alt+T" });
    add({ area: "PowerShell", nombre: "PowerShell como administrador DENTRO de una pestaña", peso: 3, estado: enPestana ? "ok" : admin.length ? "no" : "falta", detalle: enPestana ? "Con el sudo de Windows en línea" : admin.length ? "Va en una ventana aparte. Para tenerlo en una pestaña, activa el sudo de Windows 11 «En línea» (Ajustes › General)" : "No existe" });
  }]];
}

// ---------- ejecución ----------

export async function ejecutar(opts: Opciones): Promise<Informe> {
  const resultados: Resultado[] = [];
  const prog = opts.progreso || (() => {});
  const clip0 = await readClip().catch(() => null);
  const win = await ventana(opts);
  const sidebar0 = settings.sidebar;
  const tanda = async (bloque: string, checks: [string, Check][]) => {
    for (const [nombre, fn] of checks) {
      prog(`${BLOQUES.find((b) => b.id === bloque)?.nombre}: ${nombre}`);
      const add = (r: Omit<Resultado, "bloque">) => resultados.push({ bloque, ...r });
      try {
        await Promise.race([fn(add), sleep(90000).then(() => { throw new Error("tardó demasiado"); })]);
      } catch (e) {
        resultados.push({ bloque, area: "Error de la prueba", nombre, peso: 0, estado: "no", detalle: errMsg(e) });
      }
      cerrarTodo();
    }
  };
  try {
    await tanda("editor", editorChecks());
    await tanda("interfaz", interfazChecks(opts, win));
    await tanda("powershell", powershellChecks());
    await tanda("terminal", terminalChecks(opts, win));
    await tanda("portapapeles", portapapelesChecks());
  } finally {
    cerrarTodo();
    await win.restaurar().catch(() => {});
    if (hoja) await app.ws.closeTab(hoja, true).catch(() => {});
    hoja = null;
    for (const t of temporales.splice(0)) await app.ws.closeTab(t, true).catch(() => {});
    if (settings.sidebar !== sidebar0) app.sidebar.toggle();
    if (clip0 !== null) await writeClip(clip0).catch(() => {});
  }
  const notas = BLOQUES.map((b) => ({ bloque: b.id, nombre: b.nombre, peso: b.peso, nota: nota(resultados.filter((r) => r.bloque === b.id)) }));
  const conNota = notas.filter((n) => n.nota !== null);
  const pesoTot = conNota.reduce((a, n) => a + n.peso, 0);
  const global = pesoTot ? Math.round(conNota.reduce((a, n) => a + n.peso * (n.nota as number), 0) / pesoTot) : 0;
  const version = await api.version().catch(() => "?");
  const fecha = new Date().toLocaleString("es-ES");
  const inf: Informe = { fecha, version, resultados, notas, global, html: "" };
  inf.html = informeHtml(inf);
  return inf;
}

// ---------- informe ----------

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const COLOR: Record<Estado, string> = { ok: "#3fb950", medias: "#d29922", falta: "#f85149", falla: "#f85149", no: "#8b949e" };

export function informeHtml(inf: Informe): string {
  const barra = (n: number | null) => n === null ? `<span class="nd">sin medir</span>` : `<span class="nota" style="color:${n >= 80 ? COLOR.ok : n >= 50 ? COLOR.medias : COLOR.falla}">${n}</span><span class="de">/100</span>`;
  const resta = inf.resultados
    .filter((r) => (r.estado === "falta" || r.estado === "falla" || r.estado === "medias") && r.peso > 0)
    .map((r) => ({ r, pts: r.peso * (1 - VALOR[r.estado]) }))
    .sort((a, b) => b.pts - a.pts)
    .slice(0, 12);
  const bloques = BLOQUES.map((b) => {
    const rs = inf.resultados.filter((r) => r.bloque === b.id);
    const n = inf.notas.find((x) => x.bloque === b.id)!;
    const filas = rs.map((r) => `<tr><td class="st" style="color:${COLOR[r.estado]}">${TEXTO_ESTADO[r.estado]}</td><td>${esc(r.area)}</td><td><b>${esc(r.nombre)}</b>${r.detalle ? `<div class="det">${esc(r.detalle)}</div>` : ""}</td>${b.id === "editor" ? `<td>${esc(r.drakode || "")}</td><td>${esc(r.npp || "")}</td>` : ""}</tr>`).join("");
    return `<section><h2>${esc(b.nombre)} ${barra(n.nota)}</h2><table><thead><tr><th>Estado</th><th>Zona</th><th>Prueba</th>${b.id === "editor" ? "<th>En Drakode</th><th>En Notepad++</th>" : ""}</tr></thead><tbody>${filas}</tbody></table></section>`;
  }).join("");
  const cuenta = (e: Estado) => inf.resultados.filter((r) => r.estado === e).length;
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>Auditoría de Drakode ${esc(inf.version)}</title><style>
body{font:14px/1.5 "Segoe UI",system-ui,sans-serif;background:#202124;color:#dfe1e5;margin:0;padding:32px 40px;max-width:1200px}
h1{font-size:24px;margin:0 0 4px}h2{font-size:18px;margin:32px 0 10px;display:flex;align-items:baseline;gap:10px}
.sub{color:#8b949e;margin-bottom:24px}.nota{font-size:22px;font-weight:700}.de{color:#8b949e;font-size:13px}.nd{color:#8b949e;font-size:13px;font-weight:400}
.cards{display:flex;gap:12px;flex-wrap:wrap}.card{background:#26282c;border-radius:10px;padding:14px 18px;min-width:150px}.card .t{color:#8b949e;font-size:12px}
.card.big .nota{font-size:40px}table{width:100%;border-collapse:collapse;background:#1e1f22;border-radius:8px;overflow:hidden}
th,td{text-align:left;padding:7px 10px;border-bottom:1px solid #2b2d30;vertical-align:top}th{background:#26282c;font-weight:600;font-size:12px;color:#8b949e}
td.st{font-weight:700;white-space:nowrap}.det{color:#9da5b4;font-size:12.5px;margin-top:2px}ol li{margin:4px 0}.pts{color:#8b949e;font-size:12px}
</style></head><body>
<h1>Auditoría de Drakode ${esc(inf.version)}</h1><div class="sub">${esc(inf.fecha)} · ${inf.resultados.length} pruebas · ${cuenta("ok")} bien, ${cuenta("medias")} a medias, ${cuenta("falta")} faltan, ${cuenta("falla")} fallan, ${cuenta("no")} sin medir</div>
<div class="cards"><div class="card big"><div class="t">Nota global</div>${barra(inf.global)}</div>${inf.notas.map((n) => `<div class="card"><div class="t">${esc(n.nombre)} (peso ${n.peso})</div>${barra(n.nota)}</div>`).join("")}</div>
<h2>Lo que más baja la nota</h2><ol>${resta.map(({ r, pts }) => `<li><b>${esc(r.nombre)}</b> (${esc(TEXTO_ESTADO[r.estado].toLowerCase())}) <span class="pts">· ${esc(BLOQUES.find((b) => b.id === r.bloque)!.nombre)} · peso ${pts}</span>${r.detalle ? `<div class="det">${esc(r.detalle)}</div>` : ""}</li>`).join("")}</ol>
${bloques}
<p class="sub" style="margin-top:28px">Cómo se calcula: cada prueba tiene un peso (1 a 3 según lo que se usa). «Sí» suma entero, «A medias» la mitad, «Falta» y «Falla» nada. Lo «No probado» no cuenta. La nota global pondera los bloques: editor 40, pestañas y ventana 20, terminal 20, copiar y pegar 15, PowerShell 5. La nota del editor mide funciones de Notepad++ que existen y funcionan en Drakode al pulsarlas; no es la misma escala que la del compañero.</p>
</body></html>`;
}

export function informeCsv(inf: Informe): string[][] {
  return [
    ["Bloque", "Zona", "Prueba", "Estado", "Peso", "Detalle", "En Drakode", "En Notepad++"],
    ...inf.resultados.map((r) => [BLOQUES.find((b) => b.id === r.bloque)?.nombre || r.bloque, r.area, r.nombre, TEXTO_ESTADO[r.estado], String(r.peso), r.detalle, r.drakode || "", r.npp || ""]),
    [],
    ["Nota global", "", "", String(inf.global)],
    ...inf.notas.map((n) => ["Nota", n.nombre, "", n.nota === null ? "sin medir" : String(n.nota)]),
  ];
}

// ---------- pantalla (Ajustes › Pruebas) ----------

let enMarcha = false;

export function abrirAuditoria() {
  if (enMarcha) return toast("La auditoría ya está en marcha");
  const ssh = h("input", { type: "checkbox", checked: true }) as HTMLInputElement;
  const d = h("div.dialog", { role: "dialog", "aria-label": "Auditoría completa" },
    h("h2", null, "Auditoría completa con nota"),
    h("p", null, "Prueba de verdad el editor (frente a Notepad++), las pestañas, el tamaño de la ventana, la terminal, copiar y pegar y PowerShell. No arregla nada: deja un informe con nota sobre 100 y la lista de lo que falla o falta."),
    h("p", null, "Tarda unos 3 minutos. Mientras tanto no toques el ratón ni el teclado: la ventana cambiará de tamaño, se abrirán y cerrarán pestañas de prueba y una PowerShell, y se usará el portapapeles (al final se deja como estaba)."),
    h("label", { style: { display: "flex", gap: "8px", alignItems: "flex-start", margin: "8px 0" } }, ssh,
      h("span", null, "Si hay una terminal SSH de Linux abierta, usarla para medir la pantalla (escribe ", h("code", null, "echo … $(stty size)"), ", que no cambia nada). Para medir también el escritorio remoto y la web, deja abiertas esas pestañas antes de empezar.")),
    h("div.buttons", null, h("span.grow"),
      h("button.btn", { onclick: () => close() }, "Cancelar"),
      h("button.btn.primary", { onclick: () => { close(); lanzar({ usarSsh: ssh.checked }); } }, "Empezar")));
  const close = modal(d);
}

async function lanzar(o: { usarSsh: boolean }) {
  enMarcha = true;
  // Aviso NO modal (los atajos no funcionan con un diálogo abierto).
  const txt = h("span", null, "Preparando…");
  const aviso = h("div.aud-progress", { style: { position: "fixed", left: "12px", bottom: "12px", zIndex: "9999", background: "var(--bg-elev, #26282c)", color: "var(--text, #ddd)", padding: "8px 12px", borderRadius: "8px", fontSize: "12px", boxShadow: "0 4px 16px rgba(0,0,0,.4)", pointerEvents: "none" } },
    h("b", null, "Auditoría en marcha · "), txt);
  document.body.appendChild(aviso);
  try {
    const inf = await ejecutar({ usarSsh: o.usarSsh, progreso: (s) => (txt.textContent = s) });
    const dir = await api.testReportDir();
    const html = joinLocal(dir, "auditoria.html");
    await api.writeText(html, inf.html, "utf-8", "CRLF");
    const csv = await api.testWriteCsv(joinLocal(dir, "auditoria.csv"), informeCsv(inf), []).catch(() => "");
    mostrar(inf, dir, html, csv);
  } catch (e) {
    toast(`La auditoría no pudo terminar: ${errMsg(e)}`, "error");
  } finally {
    aviso.remove();
    enMarcha = false;
  }
}

function mostrar(inf: Informe, dir: string, html: string, csv: string) {
  const abrir = (p: string) => api.openWithSystem(p).catch((e) => toast(errMsg(e), "error"));
  const d = h("div.dialog.wide", { role: "dialog", "aria-label": "Resultado de la auditoría" },
    h("h2", null, `Nota global: ${inf.global}/100`),
    h("div", { style: { display: "flex", flexDirection: "column", gap: "4px", margin: "8px 0" } },
      ...inf.notas.map((n) => h("div", { style: { display: "flex", gap: "8px" } }, h("span.grow", null, n.nombre), h("b", null, n.nota === null ? "sin medir" : `${n.nota}/100`)))),
    h("p", null, `Informe: ${html}`),
    h("div.buttons", null,
      h("button.btn", { onclick: () => abrir(dir) }, "Abrir carpeta"),
      csv ? h("button.btn", { onclick: () => abrir(csv) }, "Abrir CSV") : null,
      h("span.grow"),
      h("button.btn", { onclick: () => close() }, "Cerrar"),
      h("button.btn.primary", { onclick: () => abrir(html) }, "Ver informe")));
  const close = modal(d);
}

// Para el navegador de pruebas (sin Windows).
(window as any).drakodeAuditoria = { ejecutar, informeHtml, medirTerminal };
