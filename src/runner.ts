// Ejecutar el script abierto (F5) con el Python o PowerShell del equipo (maqueta 15).
import { writeClip } from "./clip";
import { listen } from "@tauri-apps/api/event";
import { api } from "./api";
import { app } from "./app";
import { I } from "./icons";
import { iconButton, toast } from "./ui";
import { basename, clear, errMsg, h, isWin } from "./util";
import { TextTab } from "./workspace";

interface RunEvent { id: number; kind: "out" | "err" | "exit"; text: string; code: number | null; ms: number }

export const RUNNABLE = /\.(py|pyw|ps1|bat|cmd)$/i;

let panel: HTMLElement | null = null;
let body: HTMLElement;
let head: HTMLElement;
let inputRow: HTMLElement;
let inputEl: HTMLInputElement;
let current = 0;
let running = false;
let scriptPath = "";
let carry = "";
let lastText = "";
let interpreter = "";

/** Salida que llega antes de que «run_script» diga el número de la ejecución. */
let starting = false;
let early: RunEvent[] = [];
listen<RunEvent>("run", (e) => {
  if (starting && e.payload.id !== current) early.push(e.payload);
  else onEvent(e.payload);
});

function ensurePanel(): HTMLElement {
  if (panel) return panel;
  head = h("div.out-head");
  body = h("div.out-body", { tabindex: "0" });
  // Entrada para input() de Python, Read-Host de PowerShell o set /p de un .bat.
  inputEl = h("input.out-input", { placeholder: "Escribe aquí lo que pide el script y pulsa Intro", spellcheck: false, "aria-label": "Entrada del script" }) as HTMLInputElement;
  inputEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      sendInput();
    } else if (e.key === "z" && e.ctrlKey) {
      e.preventDefault();
      if (running && current) api.runInput(current, "", true).catch(() => {});
    }
  });
  inputRow = h("div.out-in", { style: { display: "none" } }, h("span.out-prompt", null, "›"), inputEl,
    h("span.out-hint", null, "Intro envía · Ctrl+Z cierra la entrada"));
  panel = h("section.out", { "aria-label": "Salida" }, head, body, inputRow);
  const main = document.querySelector(".main");
  main?.appendChild(panel);
  return panel;
}

function renderHead(state: "running" | "ok" | "error" | "stopped" | "idle", code?: number | null, ms?: number) {
  clear(head);
  head.append(h("span.out-title", null, "Salida"), h("span.out-cmd", null, scriptPath ? `${/\.ps1$/i.test(scriptPath) ? "powershell" : /\.py/i.test(scriptPath) ? "python" : "cmd"} ${basename(scriptPath)}` : ""));
  head.append(h("span.grow"));
  const secs = ms != null ? `${(ms / 1000).toLocaleString("es-ES", { maximumFractionDigits: 1 })} s` : "";
  if (state === "running") head.append(h("span.out-pill.run", null, h("i"), "Ejecutando…"));
  else if (state === "ok") head.append(h("span.out-pill.ok", null, h("i"), `Correcto · código 0${secs ? " · " + secs : ""}`));
  else if (state === "error") head.append(h("span.out-pill.err", null, h("i"), `Error · código ${code ?? "?"}${secs ? " · " + secs : ""}`));
  else if (state === "stopped") head.append(h("span.out-pill", null, h("i"), "Detenido"));
  if (running) head.append(iconButton(I.stop, "Detener", "Mayús+F5", () => stopRun(), "icon-btn"));
  head.append(iconButton(I.copy, "Copiar la salida", null, () => writeClip(body.innerText), "icon-btn"));
  head.append(iconButton(I.trash, "Limpiar", null, () => { clear(body); }, "icon-btn"));
  head.append(iconButton(I.x, "Cerrar el panel", "Ctrl+J", () => toggleOutput(false), "icon-btn"));
}

export function toggleOutput(show?: boolean) {
  const p = ensurePanel();
  const on = show ?? p.style.display === "none";
  p.style.display = on ? "" : "none";
  if (on && !head.childElementCount) renderHead("idle");
  app.ws.groups.forEach((g) => g.view?.requestMeasure());
  app.toolbar.render();
}

export function outputVisible() {
  return !!panel && panel.style.display !== "none";
}

export function isRunning() {
  return running;
}

async function sendInput() {
  if (!running || !current) return;
  const text = inputEl.value;
  inputEl.value = "";
  // Se ve lo escrito, como en una consola.
  if (carry) {
    appendLine(carry + text, false, true);
    carry = "";
  } else appendLine(text, false, true);
  body.scrollTop = body.scrollHeight;
  try {
    await api.runInput(current, text);
  } catch (e) {
    toast(errMsg(e), "error");
  }
}

/** Guarda y ejecuta el script de la pestaña activa. */
export async function runActive() {
  const t = app.ws.active;
  if (!(t instanceof TextTab)) return;
  if (t.source.kind !== "local") {
    toast("Solo se pueden ejecutar scripts de este equipo (no del servidor).");
    return;
  }
  if (!RUNNABLE.test(t.source.path)) {
    toast("F5 ejecuta scripts .py, .ps1, .bat o .cmd");
    return;
  }
  if (running) await stopRun();
  // Un .ps1 en UTF-8 sin BOM con acentos: Windows PowerShell 5.1 lo leería mal.
  if (/\.ps1$/i.test(t.source.path) && t.encoding === "utf-8" && /[^\x00-\x7f]/.test(t.state.doc.toString())) {
    t.encoding = "utf-8-bom";
    if (!(await app.ws.save(t))) return;
    toast("Guardado en UTF-8 con BOM para que PowerShell lea bien los acentos");
  }
  if (t.isDirty() && !(await app.ws.save(t))) return;
  scriptPath = t.source.path;
  ensurePanel();
  toggleOutput(true);
  clear(body);
  carry = "";
  lastText = "";
  running = true;
  renderHead("running");
  inputRow.style.display = "";
  starting = true;
  early = [];
  try {
    const r = await api.runScript(scriptPath);
    current = r.id;
    starting = false;
    interpreter = r.interpreter;
    early.splice(0).forEach((ev) => onEvent(ev));
    app.ws.renderStatus();
  } catch (e) {
    starting = false;
    running = false;
    inputRow.style.display = "none";
    renderHead("error");
    body.appendChild(h("div.ol.err", null, errMsg(e)));
  }
  app.toolbar.render();
}

export async function stopRun() {
  if (!running || !current) return;
  await api.runStop(current).catch(() => {});
}

export function currentInterpreter() {
  return interpreter;
}

function onEvent(ev: RunEvent) {
  if (ev.id !== current) return;
  if (ev.kind === "exit") {
    if (carry) appendLine(carry, false);
    carry = "";
    running = false;
    inputRow.style.display = "none";
    renderHead(ev.code === null ? "stopped" : ev.code === 0 ? "ok" : "error", ev.code, ev.ms);
    if (ev.code !== 0 && ev.code !== null) {
      body.appendChild(h("div.ol.hint", null, "Haz clic en «línea N» para saltar al error. El script se ejecuta en tu equipo con el Python o PowerShell que ya tienes instalado."));
    }
    body.scrollTop = body.scrollHeight;
    app.toolbar.render();
    return;
  }
  const text = carry + ev.text.replace(/\r\n/g, "\n");
  const parts = text.split("\n");
  carry = parts.pop() || "";
  for (const p of parts) appendLine(p, ev.kind === "err");
  // Una pregunta sin salto de línea («Nombre: ») se enseña ya, sin esperar a Intro.
  renderPending();
  body.scrollTop = body.scrollHeight;
  if (carry && running) inputEl.focus();
}

let pendingEl: HTMLElement | null = null;
function renderPending() {
  if (!pendingEl) pendingEl = h("div.ol.pending");
  pendingEl.textContent = carry;
  if (carry) body.appendChild(pendingEl);
  else pendingEl.remove();
}

// Python: File "x.py", line 11 · PowerShell: At C:\x.ps1:11 char:5 / En C:\x.ps1: 11 Carácter: 5
const PY = /File "([^"]+)", line (\d+)/;
const PS = /(?:At|En)\s+(.+?\.ps1)\s*:\s*(\d+)\s+(?:char|car[aá]cter)\s*:\s*(\d+)/i;
const PS_LINE = /(?:At line|En l[ií]nea)\s*:\s*(\d+)\s+(?:char|car[aá]cter)\s*:\s*(\d+)/i;

function appendLine(text: string, err: boolean, typed = false) {
  lastText = text;
  pendingEl?.remove();
  const row = h(`div.ol${err ? ".err" : ""}${typed ? ".typed" : ""}`);
  let m: RegExpExecArray | null;
  if ((m = PY.exec(text))) {
    const [all, file, line] = m;
    const i = m.index;
    row.append(text.slice(0, i), "File \"", link(file, basename(file), +line), "\", ", link(file, `line ${line}`, +line), text.slice(i + all.length));
  } else if ((m = PS.exec(text))) {
    const [all, file, line, col] = m;
    const i = m.index;
    row.append(text.slice(0, i), link(file, `${basename(file)}: línea ${line}`, +line, +col), text.slice(i + all.length));
  } else if (PS_LINE.test(text)) {
    // «En línea: 1 Carácter: 57» es la posición dentro del envoltorio de Drakode, no de tu
    // script: no se enlaza. Drakode añade debajo «En C:\…\script.ps1:N», que sí lleva a la línea.
    row.textContent = text;
    row.classList.add("dim");
  } else row.textContent = text;
  if (/^\s*\w*(Error|Exception)\b|^\s*\+\s*CategoryInfo/i.test(text) && err) row.classList.add("strong");
  body.appendChild(row);
  void lastText;
}

function link(file: string, label: string, line: number, col = 1): HTMLElement {
  const path = /^(\/|[A-Za-z]:\\)/.test(file) ? file : scriptPath.replace(/[^\\/]+$/, "") + file;
  return h("a", { href: "#", onclick: async (e: Event) => {
    e.preventDefault();
    const t = await app.ws.openLocal(isWin ? path.replace(/\//g, "\\") : path, { asText: true });
    if (t) app.ws.goToLine(line, col);
  } }, label);
}
