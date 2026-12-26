// Arrastrar una pestaña fuera de su ventana: si se suelta encima de otra ventana
// de Drakode se juntan; si se suelta en cualquier otro sitio, se abre una nueva ahí.
//
// Mientras se arrastra se le pregunta a Rust qué ventana hay bajo el ratón: las
// coordenadas de la página no dicen si hay otra ventana encima de esta.
import { emitTo, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api } from "./api";
import { app } from "./app";
import { cantMove, isDetached, moveToWindow, receiveHandoff } from "./detach";
import { dragCancelled, setAway } from "./dndfix";
import type { Tab } from "./tabs";
import { toast } from "./ui";
import { h } from "./util";

const TAB = "text/drakode-tab";
const POLL = 70;
/** Pasarse un poco del borde al ordenar las pestañas no la saca. */
const MARGIN = 24;

interface Over { to: string; from: string; title: string }

interface TabDrag {
  tab: Tab;
  timer: number;
  /** La otra ventana de Drakode bajo el ratón (vacío = ninguna). */
  to: string;
  outside: boolean;
}

let drag: TabDrag | null = null;
const me = () => getCurrentWindow().label;

/** Las webs (navegador nativo) taparían las zonas para soltar: se apartan. */
function cover(name: string, on: boolean) {
  if (document.body.classList.contains(name) === on) return;
  document.body.classList.toggle(name, on);
  document.dispatchEvent(new Event("drakode-overlay"));
}

function tellOver(to: string, title: string) {
  if (to) emitTo(to, "tab-over", { to, from: me(), title } satisfies Over).catch(() => {});
}

const isOutside = (e: MouseEvent) => e.clientX < -MARGIN || e.clientY < -MARGIN || e.clientX > innerWidth + MARGIN || e.clientY > innerHeight + MARGIN;

/** Es la única pestaña de una ventana ya sacada: sacarla es mover la ventana. */
const onlyOne = () => isDetached() && app.ws.allTabs().length === 1;

function paint(d: TabDrag) {
  const away = d.outside || !!d.to;
  setAway(away);
  const z = app.ws.el.querySelector<HTMLElement>(".zone.win");
  if (!z) return;
  z.classList.toggle("hot", away);
  z.textContent = d.to ? "Suelta para juntarla con la otra ventana" : away ? (onlyOne() ? "Suelta para mover la ventana" : "Suelta para abrirla en una ventana nueva") : "Soltar aquí para abrirla en una ventana nueva";
}

async function poll(d: TabDrag) {
  const label = await api.windowAtCursor().catch(() => null);
  if (drag !== d) return;
  const to = label && label !== me() ? label : "";
  if (to !== d.to) tellOver(d.to, "");
  d.to = to;
  // Se repite mientras siga encima: si esta ventana se cierra, la otra deja de avisar.
  tellOver(to, d.tab.title());
  paint(d);
  d.timer = window.setTimeout(() => poll(d), POLL);
}

function onMove(e: MouseEvent) {
  const d = drag;
  if (!d) return;
  const out = isOutside(e);
  if (out === d.outside) return;
  d.outside = out;
  paint(d);
}

async function drop(d: TabDrag, cancelled: boolean) {
  const { to: last, outside, tab } = d;
  tellOver(last, "");
  if (cancelled || (!outside && !last)) return;
  // Lo último que se sabe puede tener unos milisegundos: se vuelve a mirar.
  const now = await api.windowAtCursor().catch(() => null);
  const to = now && now !== me() ? now : "";
  if (!tab.group || (!to && !outside)) return;
  const why = cantMove(tab);
  if (why) return toast(why);
  if (!to && onlyOne()) return api.windowToCursor().catch(() => {});
  await moveToWindow(tab, to, true);
}

/** Aviso en la ventana que va a recibir la pestaña. */
function installTarget() {
  const box = h("div.join-overlay");
  let timer = 0;
  const hide = () => {
    clearTimeout(timer);
    box.remove();
    cover("tab-over", false);
  };
  listen<Over>("tab-over", (e) => {
    const { to, from, title } = e.payload;
    if (to !== me() || from === me()) return;
    if (!title) return hide();
    box.textContent = `Suelta para traer «${title}» a esta ventana`;
    if (!box.isConnected) document.body.appendChild(box);
    cover("tab-over", true);
    clearTimeout(timer);
    timer = window.setTimeout(hide, 1000);
  }).catch(() => {});
  listen<string>("tab-handoff", (e) => {
    if (e.payload !== me()) return;
    hide();
    receiveHandoff();
  }).catch(() => {});
}

export function installTabDrag() {
  installTarget();
  document.addEventListener("dragstart", (e) => {
    if (!e.dataTransfer?.types.includes(TAB)) return;
    const id = Number(e.dataTransfer.getData(TAB));
    const tab = app.ws.allTabs().find((t) => t.id === id);
    if (!tab) return;
    if (drag) clearTimeout(drag.timer);
    drag = { tab, timer: 0, to: "", outside: false };
    cover("tab-drag", true);
    paint(drag);
    poll(drag);
  });
  window.addEventListener("mousemove", onMove, true);
  document.addEventListener("dragend", (e) => {
    const d = drag;
    drag = null;
    if (!d) return;
    clearTimeout(d.timer);
    d.outside = isOutside(e);
    setAway(false);
    cover("tab-drag", false);
    drop(d, dragCancelled());
  });
}
