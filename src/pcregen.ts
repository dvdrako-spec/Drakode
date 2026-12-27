// PC-Regen de una MX-ONE con un clic: lanza en la centralita los scripts que
// genera el PC-Regen de Mitel, en segundo plano, y baja el zip al terminar.
// La parte del servidor, en pcregen.rs. Solo recoge: cargar datos no se hace aquí.
import { api, Conn, RegenLook, RegenSet } from "./api";
import { app } from "./app";
import { closeIsla } from "./isla";
import { displayName } from "./names";
import { lasted } from "./notify";
import { settings, update } from "./settings";
import { endTask, setTask } from "./tasks";
import { ask, confirm, modal, prompt, toast } from "./ui";
import { baseId, errCode, errMsg, fmtNum, fmtSize, h } from "./util";

export const TASK = "pcregen-";
const EVERY = 3000;
/** Cuánto se espera a que vuelva la conexión antes de dejarlo para otra vez. */
const PATIENCE = 10 * 60_000;

export const isMxOne = (c: Conn) => (c.protocol || "ssh") === "ssh" && (c.kind === "mxone" || /\bmx[\s_-]?one\b/i.test(c.name));

/** Centralitas con una recogida que se está siguiendo desde esta ventana. */
const following = new Set<string>();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const version = (s: string) => /\d{1,2}\.\d{1,2}/.exec(s)?.[0] || "";

/** El juego cuyo nombre lleva la misma versión que dice la centralita. */
export function guessSet(sets: RegenSet[], about: string): string {
  const v = version(about);
  const same = v ? sets.filter((s) => version(s.name) === v) : [];
  return same.length === 1 ? same[0].name : "";
}

/** Guarda en Drakode los scripts de una carpeta. Devuelve el nombre, o "" si se cancela. */
async function addSet(about: string): Promise<string> {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const folder = await open({ directory: true, title: "Carpeta con data_gen.batch" });
  if (typeof folder !== "string") return "";
  const name = await prompt("¿Para qué versión son estos scripts?", "Versión de la MX-ONE de origen, por ejemplo 7.2", version(about), { okLabel: "Guardar" });
  if (!name?.trim()) return "";
  try {
    return (await api.pcregenAdd(name, folder)).name;
  } catch (e) {
    toast(errMsg(e), "error", 9000);
    return "";
  }
}

/** Con qué scripts se recoge. "" si se cancela. */
async function chooseSet(c: Conn, about: string): Promise<string> {
  for (let picked = ""; ;) {
    const sets = await api.pcregenSets();
    if (!sets.length) {
      const go = await ask("Faltan los scripts de PC-Regen", "En el PC donde tienes PC-Regen-compact, elige las versiones de origen y destino y genera los scripts. Copia aquí su carpeta «source» (data_gen.batch y los demás .batch) y elígela. Se guardan para las próximas veces.", [
        { label: "Cancelar", value: false }, { label: "Elegir carpeta…", value: true, primary: true }], false);
      if (!go || !(picked = await addSet(about))) return "";
      continue;
    }
    const sel = h("select.input", { "aria-label": "Scripts" }, ...sets.map((s) => h("option", { value: s.name }, s.name))) as HTMLSelectElement;
    sel.value = picked || guessSet(sets, about) || settings.pcregen?.[baseId(c.id)]?.set || sets[0].name;
    if (!sel.value) sel.value = sets[0].name;
    const r = await new Promise<"go" | "add" | "">((done) => {
      const end = (v: "go" | "add" | "") => { close(); done(v); };
      const close = modal(h("div.dialog.small.pcregen", { role: "dialog", "aria-label": "PC-Regen" },
        h("h2", null, `PC-Regen de ${displayName(c.name)}`),
        h("p", null, about ? `La centralita dice: ${about}` : "No se ha podido leer la versión de la centralita. Elige los scripts que le tocan."),
        h("label.field-label", null, "Scripts", sel),
        h("p", null, "Se lanzan en segundo plano y el zip se baja solo a las copias del cliente. Mientras tanto, en la centralita se usa la carpeta .drakode-pcregen del usuario, que se borra al terminar. La próxima vez no se pregunta, salvo que cambie la versión."),
        h("div.buttons", null, h("button.btn", { onclick: () => end("add") }, "Añadir otra versión…"), h("span.grow"),
          h("button.btn", { onclick: () => end("") }, "Cancelar"), h("button.btn.primary", { onclick: () => end("go") }, "Recoger"))), () => end(""));
    });
    if (r === "add") {
      picked = (await addSet(about)) || sel.value;
      continue;
    }
    return r && sel.value;
  }
}

/** El botón. `other`: volver a elegir los scripts aunque ya se sepan. */
export async function pcRegen(c: Conn, other = false) {
  const id = c.id;
  if (following.has(id)) return toast("Ya se está recogiendo el PC-Regen de esta centralita. Te aviso al terminar.");
  following.add(id);
  try {
    if (!(await app.remote.ensureConnected(id))) return;
    const k = await api.pcregenLook(id, true);
    if (k.state === "running") return await follow(c);
    if (k.state === "done" && k.zip && k.files) {
      const get = await ask("Hay un PC-Regen terminado sin bajar", `Sigue en ${displayName(c.name)}: ${count(k)}, ${fmtSize(k.zip)}.`, [
        { label: "Cancelar", value: "" }, { label: "Recoger otra vez", value: "new" }, { label: "Bajarlo", value: "get", primary: true }], "");
      if (!get) return;
      if (get === "get") return await finish(c, k);
    }
    const mine = settings.pcregen?.[baseId(id)];
    const known = !other && mine && mine.version === k.version && (await api.pcregenSets()).some((s) => s.name === mine.set);
    const set = known ? mine.set : await chooseSet(c, k.version);
    if (!set) return;
    if (c.production && !(await confirm(`¿Lanzar PC-Regen en ${displayName(c.name)}?`, `Está marcada como EN PRODUCCIÓN. Se lanzan los scripts «${set}» con poca prioridad para no quitarle recursos.`, "Lanzar"))) return;
    await api.pcregenStart(id, set);
    update({ pcregen: { ...settings.pcregen, [baseId(id)]: { set, version: k.version } } });
    toast(`PC-Regen en marcha en ${displayName(c.name)}. Puedes seguir trabajando.`);
    await follow(c);
  } catch (e) {
    toast(errMsg(e), "error", 9000);
  } finally {
    following.delete(id);
    endTask(TASK + id);
  }
}

const count = (k: RegenLook) => `${fmtNum(k.files)} ${k.files === 1 ? "archivo" : "archivos"} de datos`;

async function follow(c: Conn) {
  let stop = false;
  let down = 0;
  const show = (detail: string) => setTask({ id: TASK + c.id, label: `PC-Regen de ${displayName(c.name)}`, detail, progress: null, cancel: async () => {
    closeIsla();
    if (await confirm("¿Parar el PC-Regen?", "Se para en la centralita y se borra lo recogido hasta ahora.", "Parar", true)) stop = true;
  } });
  show("Empezando");
  for (;;) {
    if (stop) {
      await api.pcregenStop(c.id);
      return toast("PC-Regen parado. No queda nada en la centralita.");
    }
    try {
      const k = await api.pcregenLook(c.id, false);
      down = 0;
      if (k.state === "running") show(`${count(k)} · ${lasted(k.secs * 1000)}`);
      else if (k.state === "done") return await finish(c, k);
      else return toast(k.state === "broken" ? "El PC-Regen se paró a medias en la centralita. Vuelve a lanzarlo." : "El PC-Regen ya no está en la centralita: lo han parado o bajado desde otro sitio.", "error", 10_000);
    } catch (e) {
      if (!["not_connected", "timeout"].includes(errCode(e)) && app.remote.connected.has(c.id)) throw e;
      down ||= Date.now();
      if (Date.now() - down > PATIENCE) return toast(`Sin conexión con ${displayName(c.name)}. El PC-Regen sigue allí: pulsa el botón cuando vuelvas a entrar y se baja.`, "error", 15_000);
      show("Sin conexión. Sigue en la centralita");
    }
    for (let t = 0; t < EVERY && !stop; t += 250) await wait(250);
  }
}

async function finish(c: Conn, k: RegenLook) {
  const name = displayName(c.name);
  if (!k.files || !k.zip) {
    await ask(`El PC-Regen de ${name} no ha recogido nada`, `${k.tail || "El registro está vacío."}\n\nSuele ser que el usuario ${c.user} no tiene permiso o que los scripts son de otra versión.`, [{ label: "Cerrar", value: true, primary: true }], true);
    return;
  }
  setTask({ id: TASK + c.id, label: `PC-Regen de ${name}`, detail: `Bajando el zip (${fmtSize(k.zip)})`, progress: null, cancel: undefined });
  const z = await api.pcregenFetch(c.id, settings.backupDir || "", c.group || "", c.name);
  const notes = [
    k.errors ? `${k.errors} ${k.errors === 1 ? "línea del registro parece un error" : "líneas del registro parecen errores"}: revisa logFile.txt.` : "",
    k.empty ? `${k.empty} ${k.empty === 1 ? "archivo está vacío" : "archivos están vacíos"}.` : "",
    z.cleaned ? "" : "No se ha podido borrar la carpeta .drakode-pcregen de la centralita.",
  ].filter(Boolean);
  const title = `PC-Regen de ${name} ${notes.length ? "bajado, con avisos" : "listo"}`;
  toast([title, `${count(k)}, ${fmtSize(z.bytes)}`, ...notes].join("\n"), notes.length ? "error" : "info", 20_000, ["Abrir la carpeta", () => api.openWithSystem(z.dir).catch(() => toast(z.dir))]);
  if (!document.hasFocus()) api.notify(title, z.dir, "").catch(() => {});
}
