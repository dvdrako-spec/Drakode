// Al entrar en un equipo por SSH, abajo y hasta que se empieza a escribir:
// - «La última vez»: la carpeta donde se estaba y los últimos comandos.
// - «Cosas que mirar» (Ajustes, apagado): discos casi llenos y servicios caídos.
//   Lo mira una vez con órdenes que solo leen (df y systemctl --failed).
// Los botones escriben en la línea; nada se ejecuta sin pulsar Intro.
import { api, Conn } from "./api";
import { hhmm } from "./connstate";
import { dangerous } from "./danger";
import { settings } from "./settings";
import { cdTo, failedUnits, worthRecalling } from "./termhelp";
import { fmtSize, h, svg } from "./util";
import { I } from "./icons";

const STORE = "ultima-vez";
type Store = Record<string, { dir: string; at: number }>;
let data: Promise<Store> | null = null;
let timer = 0;

const load = (): Promise<Store> => (data ||= api.loadStore<Store>(STORE).then((s): Store => (s && typeof s === "object" && !Array.isArray(s) ? s : {})).catch((): Store => ({})));

/** Apunta dónde se está («» = en la carpeta de entrada). */
export async function rememberDir(c: Conn, dir: string) {
  if (!c.id || c.temporary) return;
  const d = await load();
  d[c.id] = { dir, at: Date.now() };
  const ids = Object.keys(d);
  if (ids.length > 500) delete d[ids.sort((a, b) => d[a].at - d[b].at)[0]];
  clearTimeout(timer);
  timer = window.setTimeout(() => api.saveStore(STORE, d).catch(() => {}), 1500);
}

export interface Last { dir: string; at: number; cmds: string[] }

export async function lastTime(c: Conn): Promise<Last | null> {
  if (settings.lastTime === false || c.temporary) return null;
  const [d, m] = await Promise.all([load(), import("./cmdhistory")]);
  const rows = await m.recentOf(c, 40);
  const cmds = worthRecalling(rows.map((r) => r.cmd), dangerous);
  const dir = d[c.id]?.dir || "";
  if (!dir && !cmds.length) return null;
  return { dir, at: Math.max(d[c.id]?.at || 0, rows[0]?.at || 0), cmds };
}

export interface Find { bad: boolean; title: string; sub: string; label: string; disk?: boolean; type?: string }

export async function lookAround(c: Conn): Promise<Find[]> {
  if (!settings.lookAround) return [];
  const [vols, units] = await Promise.all([
    api.diskVolumes(c.id).catch(() => []),
    api.sshExec(c.id, "systemctl --failed --plain --no-legend --no-pager 2>/dev/null").then((r) => failedUnits(r.output), () => []),
  ]);
  const pc = (v: { used: number; free: number }) => Math.ceil((v.used * 100) / Math.max(1, v.used + v.free));
  return [
    // Un CD siempre está «lleno».
    ...vols.filter((v) => pc(v) >= 90 && !/^\/(run\/)?media\/|cdrom/.test(v.mount)).slice(0, 2).map((v) => ({ bad: pc(v) >= 98, title: `${v.mount} está al ${pc(v)} %`, sub: v.free ? `Quedan ${fmtSize(v.free)}` : "No queda nada", label: "Ver qué lo llena", disk: true })),
    ...units.map((u) => ({ bad: true, title: `${u.replace(/\.service$/, "")} no está en marcha`, sub: "El sistema lo da por fallido", label: "Ver por qué", type: `systemctl status ${u} --no-pager` })),
  ];
}

const day = (at: number) => {
  const d = new Date(at);
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / 86_400_000);
  const when = days <= 0 ? "hoy" : days === 1 ? "ayer" : days < 7 ? `el ${d.toLocaleDateString("es-ES", { weekday: "long" })}` : `el ${d.toLocaleDateString("es-ES", { day: "numeric", month: "long" })}`;
  return `${when} a las ${hhmm(at)}`;
};

/** La ficha de abajo. `type` escribe en la línea y `disk` abre qué llena el disco. */
export function dockEl(last: Last | null, finds: Find[], act: { type: (cmd: string) => void; disk: () => void; close: () => void }): HTMLElement {
  const n = finds.length;
  return h("div.dock", { role: "region", "aria-label": "Al entrar en este equipo" },
    h("button.icon-btn.dock-x", { type: "button", "aria-label": "Cerrar", onclick: act.close }, svg(I.x)),
    ...(n ? [h("b.dock-h", null, n === 1 ? "Algo que mirar en este equipo" : `${["Dos", "Tres", "Cuatro", "Cinco"][n - 2] || n} cosas que mirar en este equipo`),
      ...finds.map((f) => h("div.dock-r", null, h(`i.dock-dot${f.bad ? ".bad" : ""}`), h("span.dock-t", null, h("b", null, f.title), f.sub),
        h("button.btn.small", { type: "button", onclick: () => (f.disk ? act.disk() : act.type(f.type!)) }, f.label)))] : []),
    ...(last ? [h("b.dock-h", null, last.at ? `La última vez, ${day(last.at)}` : "La última vez"),
      last.dir ? h("div.dock-r", null, h("span.dock-k", null, "Estabas en"), h("code", { title: last.dir }, last.dir), h("button.btn.small", { type: "button", onclick: () => act.type(cdTo(last.dir)) }, "Volver a la carpeta")) : null,
      last.cmds.length ? h("div.dock-r", null, h("span.dock-k", null, "Lo último"), ...last.cmds.map((c) => h("button.btn.small.mono", { type: "button", title: `Escribir en la línea: ${c}`, onclick: () => act.type(c) }, c))) : null] : []));
}
