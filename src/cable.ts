// 2.9: el cable. Va del equipo en el árbol a su pestaña por el borde de la sesión,
// con el color del cliente; si se corta, queda gris y suelto. Con el árbol escondido
// sale del icono de Conexiones. Es un dibujo encima: no ocupa sitio ni recibe clics.
import { app } from "./app";
import { settings } from "./settings";

const layer = document.createElement("div");
layer.className = "cable";
layer.setAttribute("aria-hidden", "true");
let asked = 0;

/** Lo vuelve a dibujar en el siguiente fotograma (se puede llamar sin medida). */
export function syncCable() {
  if (asked) return;
  asked = requestAnimationFrame(() => {
    asked = 0;
    draw();
  });
}
document.addEventListener("scroll", (e) => settings.cable && (e.target as Element).matches?.(".conn-tree, .tabbar, .side-main *") && syncCable(), { capture: true, passive: true });

const plug = (x: number, y: number, up: boolean) => (up ? `<rect class="cb-plug" x="${x - 5}" y="${y - 9}" width="10" height="10" rx="2"/>` : `<rect class="cb-plug" x="${x - 6}" y="${y - 5}" width="11" height="10" rx="2"/>`);

function draw() {
  const t = settings.cable ? app.ws?.active : null;
  const tab = t?.tabConn() ? document.querySelector<HTMLElement>(".tb-tabs .tab.active") : null;
  const main = document.querySelector<HTMLElement>(".main");
  document.documentElement.classList.toggle("con-cable", !!settings.cable);
  if (!t || !tab || !main) return void layer.remove();
  const m = main.getBoundingClientRect();
  const to = tab.getBoundingClientRect();
  const bar = tab.closest(".tabbar")!.getBoundingClientRect();
  const from = source(m.top, m.bottom);
  if (!from || to.left + 26 < bar.left || to.left + 26 > bar.right) return void layer.remove();
  const loose = t.live() === false || t.isCut();
  const x = m.left - 2;
  const y = m.top - 3;
  const tx = to.left + 17;
  const dir = tx > x ? 1 : -1;
  // Si el equipo está arriba del todo o muy cerca, las curvas se cierran para caber.
  const r = Math.max(2, Math.min(10, (from.y - y) / 2, Math.abs(tx - x) / 2));
  const start = from.plug ? `M${from.x} ${from.y} H${x - r} Q${x} ${from.y} ${x} ${from.y - r}` : `M${x} ${from.y}`;
  const d = loose
    ? `${start} V${Math.min(from.y - r, y + 74)} q0 -20 -9 -32`
    : `${start} V${y + r} Q${x} ${y} ${x + dir * r} ${y} H${tx - dir * r} Q${tx} ${y} ${tx} ${y - r} V${to.bottom - 6}`;
  const end = loose ? `<g transform="translate(${x - 10} ${Math.min(from.y - r, y + 74) - 33}) rotate(-34)">${plug(0, 0, true)}</g>` : plug(tx, to.bottom - 4, true);
  layer.classList.toggle("suelto", loose);
  // Solo números medidos aquí: no entra ningún texto de fuera.
  layer.innerHTML = `<svg width="100%" height="100%"><path class="cb-edge" d="${d}"/><path class="cb-wire" d="${d}"/><path class="cb-band" d="${d}"/>${from.plug ? plug(from.x, from.y, false) : ""}${end}</svg>`;
  if (!layer.isConnected) document.body.append(layer);
}

/** De dónde sale: la fila del equipo, el borde del árbol si no se ve, o el icono. */
function source(top: number, bottom: number): { x: number; y: number; plug: boolean } | null {
  const list = document.querySelector<HTMLElement>(".conn-tree");
  const shown = list?.offsetHeight && !document.querySelector(".sidebar.collapsed") ? list.getBoundingClientRect() : null;
  const row = shown && list!.querySelector(".conn-row.here")?.getBoundingClientRect();
  if (row && shown) {
    const y = row.top + row.height / 2;
    if (y < shown.top + 8) return { x: 0, y: Math.max(shown.top, top + 60), plug: false };
    return y > shown.bottom - 6 ? { x: 0, y: bottom, plug: false } : { x: row.right - 1, y, plug: true };
  }
  const icon = document.querySelector(".activity .act")?.getBoundingClientRect();
  return icon?.width ? { x: icon.right - 3, y: icon.top + icon.height / 2, plug: true } : null;
}
