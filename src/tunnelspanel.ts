// Panel de túneles. Cada uno enseña su camino entero (este PC, el equipo por el
// que pasa y el destino) y solo dice «Funciona» si el destino contesta. El puerto de este PC lo elige Drakode: uno libre que no use nadie,
// siempre el mismo para cada túnel. Se guardan en la conexión por la que pasan.
import { api, Conn, Tunnel, TunnelState } from "./api";
import { app } from "./app";
import { listen } from "@tauri-apps/api/event";
import { writeClip } from "./clip";
import { displayName } from "./names";
import { clientName, shortName } from "./route";
import { delante } from "./delante";
import { fichaCliente } from "./ficha";
import type { SidePanel } from "./sidebar";
import { interruptor, nada, secBoton, secCabeza } from "./sidehead";
import { contextMenu, MenuItem, modal, toast } from "./ui";
import { clear, errMsg, h, svg } from "./util";
import { I } from "./icons";

const LOCAL = "127.0.0.1";
const keyOf = (t: Tunnel) => `${t.kind}|${t.bindPort}|${t.host}|${t.port}`;
const isSsh = (c: Conn) => (c.protocol || "ssh") === "ssh";
const now = (id: string) => app.remote.conns.find((c) => c.id === id);

/** Los de cada conexión, leídos la última vez (para el texto de arriba). */
const states = new Map<string, TunnelState[]>();
const watchers = new Set<() => void>();
export function onTunnels(fn: () => void): () => void {
  watchers.add(fn);
  return () => watchers.delete(fn);
}
/** Túneles encendidos y cuántos no llegan. */
export function tunnelCount(): { on: number; bad: number } {
  let on = 0;
  let bad = 0;
  for (const l of states.values()) for (const s of l) {
    if (s.ok) on++;
    if (s.health === "dest" || s.health === "route" || s.health === "port") bad++;
  }
  return { on, bad };
}
/** ¿Hay alguien usando un túnel de esta conexión ahora? */
export async function inUse(id: string): Promise<boolean> {
  return (await read(id)).some((s) => s.active > 0);
}

async function read(id: string): Promise<TunnelState[]> {
  const l = (await api.tunnelStates(id).catch(() => null)) || [];
  if (l.length) states.set(id, l);
  else states.delete(id);
  return l;
}
export async function readTunnels(ids = app.remote.conns.filter((c) => c.tunnels?.length || states.has(c.id)).map((c) => c.id)) {
  await Promise.all(ids.map(read));
  watchers.forEach((f) => f());
}
listen<string>("tunnel", (e) => readTunnels([e.payload])).catch(() => {});

/** Destino con el nombre del equipo del árbol, si está. */
function destName(t: Tunnel, via: Conn): string {
  const same = app.remote.conns.filter((c) => c.host === t.host);
  const c = same.find((x) => clientName(x) === clientName(via)) || same[0];
  return c ? shortName(c) : t.host === "localhost" || t.host === LOCAL ? shortName(via) : t.host;
}
function titleOf(t: Tunnel, via: Conn): string {
  if (t.label?.trim()) return t.label.trim();
  if (t.kind === "socks") return `Navegar por la red de ${displayName(clientName(via)) || shortName(via)}`;
  return `${destName(t, via)}, puerto ${t.port}`;
}
const webPort = (p: number) => [80, 443, 8080, 8443, 9443].includes(p);

function since(s: number): string {
  if (s < 60) return "hace un momento";
  if (s < 3600) return `hace ${Math.floor(s / 60)} min`;
  return `hace ${Math.floor(s / 3600)} h`;
}

const STATE: Record<string, string> = { ok: "Funciona", wait: "Comprobando", dest: "No llega", route: "Sin conexión", port: "No se ha abierto" };

/** Enciende uno (y abre antes el equipo por el que pasa, sin encender los demás). */
async function turnOn(id: string, t: Tunnel): Promise<TunnelState | null> {
  const c = now(id);
  if (!c) return null;
  if (!app.remote.connected.has(id)) {
    const rest = (c.tunnels || []).filter((x) => keyOf(x) !== keyOf(t));
    for (const x of rest) if (!states.get(id)?.some((s) => s.key === keyOf(x) && s.ok)) await api.tunnelStop(id, keyOf(x)).catch(() => {});
  }
  if (!(await app.remote.ensureConnected(id))) {
    const e = app.remote.lastError.get(id);
    toast(e?.msg || `No se ha podido abrir ${displayName(c.name)}`, "error", 8000);
    return null;
  }
  try {
    const r = await api.tunnelStart(id, t);
    if (r?.moved) toast(`El puerto ${t.bindPort} estaba ocupado: «${titleOf(t, c)}» usa ahora el ${r.port}.`, "info", 9000);
    return r;
  } catch (e) {
    toast(errMsg(e), "error");
    return null;
  } finally {
    await readTunnels([id]);
  }
}

/** Enciende o apaga todos los de un cliente. */
export async function clientTunnels(client: string, on: boolean) {
  const list = app.remote.conns.filter((c) => clientName(c) === client && c.tunnels?.length);
  let ok = 0;
  let bad = 0;
  for (const c of list) {
    if (on && !(await app.remote.ensureConnected(c.id))) {
      bad += c.tunnels.length;
      continue;
    }
    for (const t of c.tunnels) {
      if (!on) await api.tunnelStop(c.id, keyOf(t)).catch(() => {});
      else await api.tunnelStart(c.id, t).then((r) => (r?.ok ? ok++ : bad++), () => bad++);
    }
  }
  await readTunnels(list.map((c) => c.id));
  if (!on) toast(`Túneles de ${displayName(client)} apagados`);
  else toast(bad ? `Encendidos ${ok}; ${bad} no se ${bad === 1 ? "ha podido encender" : "han podido encender"}` : `Túneles de ${displayName(client)} encendidos (${ok})`, bad ? "error" : "info", 6000);
}
export function hasTunnels(client: string): boolean {
  return app.remote.conns.some((c) => clientName(c) === client && !!c.tunnels?.length);
}

async function store(id: string, change: (l: Tunnel[]) => Tunnel[]): Promise<boolean> {
  // Sobre la conexión como está ahora, no sobre la copia de cuando se abrió la página.
  const c = now(id);
  if (!c) return false;
  try {
    await api.connSave({ ...c, tunnels: change([...(c.tunnels || [])]) });
    await app.remote.reloadConns();
    return true;
  } catch (e) {
    toast(errMsg(e), "error");
    return false;
  }
}

export class TunnelsPanel implements SidePanel {
  el: HTMLElement;
  private cuerpo = h("div.sec-lista");
  private timer = 0;
  private logs = new Set<string>();
  /** Los que se están encendiendo o probando: el botón no se puede pulsar otra vez. */
  private busy = new Map<string, string>();
  constructor() {
    this.el = h("section.side-pane.seccion.tunnels-pane", { "aria-label": "Túneles" },
      secCabeza("Túneles", secBoton(I.plus, "Nuevo túnel", "Crear un túnel", () => newTunnel())),
      h("p.sec-frase", null, "Para abrir en este PC la web o el escritorio de un equipo al que solo se llega desde la red del cliente."),
      this.cuerpo);
    onTunnels(() => this.render());
    document.addEventListener("drakode-tab", () => this.render());
    document.addEventListener("drakode-conns", () => this.render());
  }
  onShow() {
    this.render();
    readTunnels();
    clearInterval(this.timer);
    this.timer = window.setInterval(() => { if (!document.hidden && this.el.offsetParent) readTunnels(); }, 5000);
  }
  onHide() {
    clearInterval(this.timer);
  }

  render() {
    if (!this.el.isConnected) return;
    const top = this.cuerpo.scrollTop;
    // El foco no se pierde al repintar cada pocos segundos.
    const f = (document.activeElement as HTMLElement | null)?.dataset?.k;
    clear(this.cuerpo);
    const conns = app.remote.conns.filter((c) => c.tunnels?.length || states.has(c.id));
    // Los del cliente que se ve, los primeros.
    const mio = delante().cliente;
    const clients = [...new Set(conns.map(clientName))].sort((a, b) => Number(b === mio) - Number(a === mio) || a.localeCompare(b, "es"));
    if (!conns.length) this.cuerpo.append(nada("No hay túneles", "Crea uno con «Nuevo túnel» y Drakode elige el puerto de este PC."));
    for (const cl of clients) {
      const mine = conns.filter((c) => clientName(c) === cl);
      const all = mine.flatMap((c) => c.tunnels || []);
      const up = mine.flatMap((c) => states.get(c.id) || []).filter((s) => s.ok).length;
      const todos = (k: string, label: string, on: boolean) => h("button.enlace", { type: "button", "data-k": k + cl, onclick: () => clientTunnels(cl, on) }, label);
      this.cuerpo.append(h("div.grupo", null, cl ? fichaCliente(cl) : null, h("span.grow", null, displayName(cl) || "Sin cliente"),
        all.length > 1 && up < all.length ? todos("on", "Encender todos", true) : null,
        all.length > 1 && up ? todos("off", "Apagar todos", false) : null),
      ...mine.flatMap((c) => this.rows(c)));
    }
    this.cuerpo.scrollTop = top;
    if (f) [...this.cuerpo.querySelectorAll<HTMLElement>("[data-k]")].find((x) => x.dataset.k === f)?.focus({ preventScroll: true });
  }

  private rows(c: Conn): HTMLElement[] {
    const st = states.get(c.id) || [];
    const saved = c.tunnels || [];
    const known = new Set(saved.map(keyOf));
    // Los abiertos solo por esta vez también se ven.
    const loose: Tunnel[] = [];
    for (const s of st) {
      const m = /^(local|remote|socks)\|(\d+)\|(.*)\|(\d+)$/.exec(s.key);
      if (m && !known.has(s.key)) loose.push({ kind: m[1] as Tunnel["kind"], bindPort: Number(m[2]), host: m[3], port: Number(m[4]), label: "" });
    }
    return [...saved.map((t) => this.row(c, t, st.find((s) => s.key === keyOf(t)), true)), ...loose.map((t) => this.row(c, t, st.find((s) => s.key === keyOf(t)), false))];
  }

  private async mientras(id: string, label: string, fn: () => Promise<unknown>) {
    if (this.busy.has(id)) return;
    this.busy.set(id, label);
    this.render();
    try {
      await fn();
    } finally {
      this.busy.delete(id);
      this.render();
    }
  }

  private row(c: Conn, t: Tunnel, s: TunnelState | undefined, saved: boolean): HTMLElement {
    const id = `${c.id}|${keyOf(t)}`;
    const name = titleOf(t, c);
    const on = !!s && (s.ok || s.health !== "port");
    const health = s ? s.health : "off";
    const bad = health === "dest" || health === "route" || health === "port";
    const port = s?.port || t.bindPort;
    const here = `${LOCAL}:${port || "automático"}`;
    const haciendo = this.busy.get(id);
    const via = `${shortName(c)} (${c.host})`;
    const busco = destName(t, c);
    const meta = `${t.host}:${t.port}${t.kind === "local" && busco !== t.host ? ` (${busco})` : ""}`;
    const camino: [string, string][] = t.kind === "remote"
      ? [["Se abre en", `${via}, puerto ${port}`], ["Lleva a", `${meta}, desde este PC`]]
      : [["En este PC", here], ["Lleva a", t.kind === "socks" ? "Toda la red del cliente (proxy SOCKS)" : meta], ["Pasa por", via]];
    const uses = s?.active ? `, ${s.active} ${s.active === 1 ? "conexión" : "conexiones"} en uso` : "";
    const estado = haciendo || (!s ? "Apagado" : health === "ok" ? `${STATE.ok}. Abierto ${since(s.secs)}${uses}` : STATE[health] || "");
    const btn = (label: string, fn: () => void) => h("button.btn.small", { type: "button", "data-k": id + label, disabled: !!haciendo, onclick: fn }, label);
    const apaga = () => this.mientras(id, "Apagando…", async () => {
      await api.tunnelStop(c.id, keyOf(t)).catch((e) => toast(errMsg(e), "error"));
      await readTunnels([c.id]);
    });
    const enciende = () => this.mientras(id, "Encendiendo…", () => turnOn(c.id, t));
    const again = () => this.mientras(id, "Probando…", async () => {
      if (health === "port" || health === "route") await turnOn(c.id, t);
      else await api.tunnelCheck(c.id, keyOf(t)).catch((e) => toast(errMsg(e), "error"));
      await readTunnels([c.id]);
    });
    const openIt = t.kind === "local" && health === "ok"
      ? webPort(t.port) ? btn("Abrir web", () => openWeb(t, port)) : t.port === 3389 ? btn("Abrir escritorio", () => api.rdpOpen(LOCAL, port, "", name, null, false).catch((e) => toast(errMsg(e), "error"))) : null : null;
    const verLog = this.logs.has(id);
    const mas: MenuItem[] = [{ title: true, label: name }];
    if (s?.log.length) mas.push({ label: verLog ? "Ocultar registro" : "Ver registro", action: () => { verLog ? this.logs.delete(id) : this.logs.add(id); this.render(); } });
    if (!c.shared) {
      if (saved) mas.push({ label: "Cambiar…", action: () => newTunnel(c, t) }, { label: "Borrar", action: () => this.remove(c, t, on) });
      else mas.push({ label: "Guardar en la conexión", action: async () => { if (await store(c.id, (l) => [...l, t])) toast("Guardado en la conexión"); this.render(); } });
    }
    const menu = (x: number, y: number) => { if (mas.length > 1) contextMenu(x, y, mas); };
    const puntos: HTMLElement = h("button.icon-btn", { type: "button", "data-k": id + "mas", "aria-label": `Más de ${name}`, "aria-haspopup": "menu", onclick: () => { const r = puntos.getBoundingClientRect(); menu(r.left, r.bottom + 4); } }, svg(I.more));
    const sw = interruptor(`Túnel ${name}`, on, on ? apaga : enciende) as HTMLButtonElement;
    sw.disabled = !!haciendo;
    sw.dataset.k = id + "sw";
    const log = verLog && s?.log.length ? h("ol.tunel-log", null, ...s.log.map((l) => h(`li${l.bad ? ".x" : ""}`, null, h("time", null, l.at), h("span", null, l.text)))) : null;
    return h(`article.tarjeta.tunel.${s ? (bad ? "bad" : health) : "off"}`, { "aria-label": name, oncontextmenu: (e: MouseEvent) => { e.preventDefault(); menu(e.clientX, e.clientY); } },
      h("div.tarjeta-cabeza", null, h("strong", null, name), sw),
      h("dl.camino", null, ...camino.flatMap(([a, b]) => [h("dt", null, a), h("dd", null, b)]), h("dt", null, "Estado"), h("dd.tunel-estado", null, estado)),
      bad && !haciendo ? h("p.nota-mal", null, s?.error || "No se llega al destino.") : null,
      h("div.tarjeta-pie", null, bad ? btn("Probar otra vez", again) : null, openIt,
        on && t.kind !== "remote" ? btn("Copiar dirección", () => writeClip(here).then((ok) => toast(ok ? `${here} copiado` : "No se pudo copiar", ok ? "info" : "error"))) : null,
        h("span.grow"), mas.length > 1 ? puntos : null),
      log);
  }

  private async remove(c: Conn, t: Tunnel, was: boolean) {
    const i = (c.tunnels || []).findIndex((x) => keyOf(x) === keyOf(t));
    await api.tunnelStop(c.id, keyOf(t)).catch(() => {});
    if (!(await store(c.id, (l) => l.filter((x) => keyOf(x) !== keyOf(t))))) return;
    await readTunnels([c.id]);
    this.render();
    toast(`«${titleOf(t, c)}» borrado`, "info", 8000, ["Deshacer", async () => {
      await store(c.id, (l) => (l.some((x) => keyOf(x) === keyOf(t)) ? l : [...l.slice(0, i), t, ...l.slice(i)]));
      if (was) await turnOn(c.id, t);
      this.render();
    }]);
  }
}

async function openWeb(t: Tunnel, port: number) {
  const { openUrl } = await import("@tauri-apps/plugin-opener");
  await openUrl(`${t.port === 80 || t.port === 8080 ? "http" : "https"}://${LOCAL}:${port}`).catch((e) => toast(errMsg(e), "error"));
}

/** Puerto de este PC libre y que no tenga otro túnel. */
async function freePort(): Promise<number> {
  const taken = new Set(app.remote.conns.flatMap((c) => (c.tunnels || []).map((t) => t.bindPort)));
  for (let i = 0; i < 30; i++) {
    const p = await api.tunnelFreePort();
    if (!taken.has(p)) return p;
  }
  return api.tunnelFreePort();
}

/** Los que se guardan sin puerto (también en el formulario de la conexión) reciben uno libre. */
export async function withPorts(list: Tunnel[]): Promise<Tunnel[]> {
  const out: Tunnel[] = [];
  for (const t of list) {
    let p = t.bindPort;
    if (!p && t.kind !== "remote") do p = await freePort(); while (out.some((x) => x.bindPort === p));
    out.push({ ...t, bindPort: p });
  }
  return out;
}

/** Fallo en un túnel, o "". */
export function badTunnel(t: Tunnel): string {
  const okPort = (p: number) => p >= 1 && p <= 65535;
  if (t.kind !== "socks" && !t.host) return "A un túnel le falta el equipo de destino";
  if (t.kind !== "socks" && !okPort(t.port)) return "A un túnel le falta el puerto de destino (de 1 a 65535)";
  if (t.kind === "remote" && !okPort(t.bindPort)) return "El túnel hacia este PC necesita el puerto que se abre en el servidor";
  if (t.bindPort && !okPort(t.bindPort)) return "El puerto de un túnel va de 1 a 65535";
  return "";
}

/** Crear uno (o cambiar `old`, de la conexión `c`). */
function newTunnel(c?: Conn, old?: Tunnel) {
  const ssh = app.remote.conns.filter((x) => isSsh(x) && !x.shared && !x.temporary).sort((a, b) => a.name.localeCompare(b.name, "es"));
  if (!ssh.length) return toast("Hace falta una conexión SSH por la que pasar. Créala en el árbol.", "error");
  let kind: Tunnel["kind"] = old?.kind || "local";
  const via = h("select.input", { disabled: !!old, "aria-label": "Pasando por" }, ...ssh.map((x) => h("option", { value: x.id, selected: x.id === c?.id }, `${shortName(x)}${clientName(x) ? `, ${displayName(clientName(x))}` : ""}`))) as HTMLSelectElement;
  const host = h("input.input", { value: old?.host || "", placeholder: "IP o equipo del cliente", spellcheck: false, "aria-label": "Equipo de destino" }) as HTMLInputElement;
  const port = h("input.input", { value: old?.port ? String(old.port) : "", placeholder: "443", inputmode: "numeric", "aria-label": "Puerto de destino" }) as HTMLInputElement;
  const name = h("input.input", { value: old?.label || "", placeholder: "Opcional, p. ej. Web de la centralita", "aria-label": "Nombre" }) as HTMLInputElement;
  const bind = h("input.input", { value: old?.bindPort ? String(old.bindPort) : "", placeholder: "Automático", inputmode: "numeric", "aria-label": "Puerto que se abre" }) as HTMLInputElement;
  const bindLabel = h("span");
  const err = h("p.br-say.err", { role: "alert" });
  const pickHost = h("button.btn", { type: "button", onclick: () => {
    const client = clientName(now(via.value)!);
    const list = app.remote.conns.filter((x) => clientName(x) === client && x.host && x.protocol !== "cred" && x.id !== via.value);
    const r = pickHost.getBoundingClientRect();
    contextMenu(r.left, r.bottom + 4, list.length ? list.slice(0, 30).map((x) => ({ label: `${shortName(x)}  ${x.host}`, action: () => {
      host.value = x.host;
      port.value = String(x.protocol === "rdp" ? x.port || 3389 : x.protocol === "web" ? 443 : x.port || 22);
      if (!name.value) name.value = `${x.protocol === "rdp" ? "Escritorio" : x.protocol === "web" ? "Web" : "SSH"} de ${shortName(x)}`;
    } })) : [{ label: "Este cliente no tiene más equipos", disabled: true, action: () => {} }]);
  } }, "Elegir…");
  const destRow = h("div.br-row", null, h("label", null, "Equipo de destino", host), h("label.short", null, "Puerto", port), pickHost);
  const kinds: [Tunnel["kind"], string, string][] = [["local", "Un equipo del cliente", "Una web, un escritorio, una base de datos."], ["socks", "Toda su red", "Un proxy SOCKS para el navegador."], ["remote", "Traer algo a este PC", "El servidor llega a un puerto de aquí."]];
  const radios = kinds.map(([k, label, sub]) => h("label.pick-one", null, h("input", { type: "radio", name: "tkind", checked: kind === k, onchange: () => { kind = k; sync(); } }), h("span", null, h("b", null, label), h("small", null, sub))));
  const adv = h("details.tv-adv", { open: kind === "remote" }, h("summary", null, "Puerto"), h("label", null, bindLabel, bind)) as HTMLDetailsElement;
  const sync = () => {
    destRow.hidden = kind === "socks";
    pickHost.hidden = kind !== "local";
    host.placeholder = kind === "remote" ? "localhost" : "IP o equipo del cliente";
    if (kind === "remote" && !host.value) host.value = "localhost";
    bindLabel.textContent = kind === "remote" ? "Puerto que se abre en el servidor" : "Puerto en este PC (vacío: uno libre que no use nadie)";
    bind.placeholder = kind === "remote" ? "8080" : "Automático";
    if (kind === "remote") adv.open = true;
  };
  const go = h("button.btn.primary", { type: "submit" }, old ? "Guardar" : "Guardar y encender") as HTMLButtonElement;
  const submit = async () => {
    let t: Tunnel = { kind, bindPort: Number(bind.value) || 0, host: kind === "socks" ? "" : host.value.trim(), port: kind === "socks" ? 0 : Number(port.value) || 0, label: name.value.trim() };
    const id = via.value;
    const bad = badTunnel(t);
    if (bad) {
      err.textContent = `${bad}.`;
      return;
    }
    go.disabled = true;
    try {
      [t] = await withPorts([t]);
      const cur = now(id)?.tunnels || [];
      if (cur.some((x) => x.kind === t.kind && x.bindPort === t.bindPort && (!old || keyOf(x) !== keyOf(old)))) {
        err.textContent = `Ya hay un túnel en el puerto ${t.bindPort}. Déjalo vacío y Drakode elige otro.`;
        return;
      }
      const was = !!old && !!states.get(id)?.some((s) => s.key === keyOf(old));
      if (was) await api.tunnelStop(id, keyOf(old!)).catch(() => {});
      if (!(await store(id, (l) => (old ? l.map((x) => (keyOf(x) === keyOf(old) ? t : x)) : [...l, t])))) return;
      close();
      openTunnels();
      if (!old || was) await turnOn(id, t);
    } catch (e) {
      err.textContent = errMsg(e);
    } finally {
      go.disabled = false;
    }
  };
  const d = h("form.dialog.tv-new", { "aria-label": old ? "Cambiar túnel" : "Nuevo túnel", onsubmit: (e: Event) => { e.preventDefault(); submit(); } },
    h("h2", null, old ? "Cambiar túnel" : "Nuevo túnel"),
    h("div.tv-kinds", null, ...radios),
    h("label", null, "Pasando por", via), destRow, h("label", null, "Nombre", name), adv, err,
    h("div.buttons", null, h("span.grow"), h("button.btn", { type: "button", onclick: () => close() }, "Cancelar"), go));
  sync();
  const close = modal(d, () => close());
  setTimeout(() => (kind === "local" ? host : name).focus(), 0);
}

/** Enseña el panel de túneles; con una conexión que aún no tiene, además el formulario. */
export async function openTunnels(conn?: Conn) {
  await app.sidebar.setView("tunnels");
  if (conn && !conn.shared && !(now(conn.id)?.tunnels || []).length && !states.has(conn.id)) newTunnel(conn);
}
