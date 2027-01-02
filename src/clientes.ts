// La tira de clientes de la cabecera: uno por cada cliente con algo abierto, en
// el orden en que se abrieron, y «Este PC» para lo que no es de ninguno.
import { app } from "./app";
import { delante, esCliente, nombreTira, tiraDe } from "./delante";
import { ESTE_PC } from "./dequien";
import { fichaCliente } from "./ficha";
import { I } from "./icons";
import type { Tab } from "./tabs";
import { contextMenu, type MenuItem } from "./ui";
import { h, svg } from "./util";

let orden: string[] = [];
/** Las tiras con algo abierto, en el orden en que se abrieron. */
export function tirasAbiertas(): string[] {
  const hay = new Set(app.ws.allTabs().map(tiraDe).filter(Boolean));
  orden = [...orden.filter((x) => hay.delete(x)), ...hay];
  return orden;
}

/** Vuelve a lo último que se vio de ese cliente. */
export function irA(tira: string) {
  const t = app.ws.lastUsed(app.ws.ofLane(tira));
  if (t) app.ws.activate(t);
}

const cuantas = (n: number) => (n === 1 ? "1 pestaña" : `${n} pestañas`);

/** Lo que pasa en un cliente que no se está viendo. */
function novedad(tabs: Tab[]): ["" | "cut" | "err" | "new", string] {
  if (tabs.some((t) => t.isCut())) return ["cut", "una sesión se ha cortado"];
  if (tabs.some((t) => t.activity === "error")) return ["err", "hay un error nuevo"];
  if (tabs.some((t) => t.activity === "new")) return ["new", "hay salida nueva"];
  return ["", ""];
}

/** El cuadro de una tira: las siglas del cliente o un equipo para «Este PC». */
export const fichaTira = (tira: string): HTMLElement => (esCliente(tira) ? fichaCliente(tira) : h("span.ficha.sin", { "aria-hidden": "true" }, svg(tira === ESTE_PC ? I.pc : I.servers)));

function menu(tira: string, x: number, y: number) {
  const nombre = nombreTira(tira);
  const tabs = app.ws.ofLane(tira);
  const sueltas = tabs.filter((t) => !t.pinned);
  const otras = app.ws.allTabs().filter((t) => tiraDe(t) && tiraDe(t) !== tira && !t.pinned);
  const items: MenuItem[] = [{ title: true, label: `${nombre} · ${cuantas(tabs.length)}` }];
  if (esCliente(tira)) items.push(
    { label: "Abrir la página del cliente", action: () => import("./clientpage").then((m) => m.openClientPage(tira)) },
    { label: "Reconectar sus sesiones", action: () => app.ws.reconnectClient(tira) },
    { separator: true, label: "" });
  items.push(
    { label: sueltas.length === 1 ? "Cerrar su pestaña" : `Cerrar sus ${sueltas.length} pestañas`, disabled: !sueltas.length, action: () => app.ws.closeMany(sueltas) },
    { label: "Cerrar los demás", disabled: !otras.length, action: () => app.ws.closeMany(otras) });
  contextMenu(x, y, items);
}

export function tiraClientes(): { el: HTMLElement; pinta: () => void; mide: () => void } {
  const el = h("div.clientes", { role: "tablist", "aria-label": "Clientes abiertos" });
  let visto = "";

  /** Si no caben todos los nombres, solo lo enseña el abierto: mejor la ficha que «Clí…». */
  const mide = () => {
    el.classList.remove("apretada");
    el.classList.toggle("apretada", [...el.querySelectorAll(".cli-nombre")].some((n) => n.scrollWidth > n.clientWidth + 1));
    el.querySelector(".activo")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  };

  const pinta = () => {
    const mirado = delante().tira;
    const todas = tirasAbiertas();
    const entrada = todas.includes(mirado) ? mirado : todas[0];
    const filas = todas.map((c) => {
      const tabs = app.ws.ofLane(c);
      const act = c === mirado;
      const [que, texto] = act ? ["", ""] : novedad(tabs);
      return { c, act, n: tabs.length, que, texto, nombre: nombreTira(c) };
    });
    // Se repinta con cada pestaña: si no cambia nada, no se toca (el ratón puede estar encima).
    const clave = JSON.stringify(filas) + filas.map((f) => fichaTira(f.c).outerHTML).join("");
    if (clave === visto) return;
    visto = clave;
    const foco = el.contains(document.activeElement);
    el.replaceChildren(...filas.map(({ c, act, n, que, texto, nombre }) => h(`button.cli${act ? ".activo" : ""}`, {
      type: "button", role: "tab", "aria-selected": String(act), tabindex: c === entrada ? "0" : "-1", "data-tira": c,
      "data-tip": `${nombre}: ${cuantas(n)}${texto ? ", " + texto : ""}`, "aria-label": `${nombre}, ${cuantas(n)}${texto ? ", " + texto : ""}`,
      onclick: () => irA(c),
      onauxclick: (e: MouseEvent) => { if (e.button === 1) app.ws.closeMany(app.ws.ofLane(c).filter((t) => !t.pinned)); },
      oncontextmenu: (e: MouseEvent) => { e.preventDefault(); menu(c, e.clientX, e.clientY); },
    }, fichaTira(c), h("span.cli-nombre", null, nombre), h("span.cli-num", null, String(n)), que ? h(`i.punto.${que}`) : null)));
    mide();
    if (foco) el.querySelector<HTMLElement>("[tabindex='0']")?.focus();
  };

  el.addEventListener("keydown", (e) => {
    const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    const l = tirasAbiertas();
    if (!d || !l.length) return;
    e.preventDefault();
    const i = l.indexOf(delante().tira);
    irA(l[i < 0 ? 0 : (i + d + l.length) % l.length]);
    // La sesión se queda con el teclado al abrirla; aquí se sigue recorriendo la tira.
    setTimeout(() => el.querySelector<HTMLElement>("[tabindex='0']")?.focus(), 20);
  });
  el.addEventListener("wheel", (e) => { if (e.deltaY) el.scrollLeft += e.deltaY; }, { passive: true });
  return { el, pinta, mide };
}
