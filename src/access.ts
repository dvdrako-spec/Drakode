// 2.4: usuario y contraseña dentro de la propia pestaña (SSH, escritorio
// remoto y web), sin pasar por Bitwarden ni por la ficha: con la VPN de un
// cliente puesta puede no haber internet. Si se entra con algo distinto de lo
// guardado, después se ofrece guardarlo en la conexión y en Bitwarden.
import { api, BwEntry, Conn } from "./api";
import { app } from "./app";
import { account, bwState, ofTeam, sync, unlock, whyManual } from "./bwkey";
import { vaultEntries } from "./connedit";
import { norm } from "./connsearch";
import { clientName, shortName } from "./route";
import { displayName } from "./names";
import { settings, update } from "./settings";
import { modal, toast } from "./ui";
import { basename, clear, errMsg, h } from "./util";

interface Host { el: HTMLElement; toggle?: (on: boolean) => void }
/** Pestañas que pueden enseñar la petición de cada conexión (la última, la de delante). */
const hosts = new Map<string, Host[]>();

/** La pestaña ofrece su sitio para pedir el acceso. Devuelve cómo dejar de hacerlo. */
export function accessHost(id: string, host: Host): () => void {
  hosts.set(id, [...(hosts.get(id) || []), host]);
  return () => hosts.set(id, (hosts.get(id) || []).filter((x) => x !== host));
}

/** Con qué se ha entrado, si no es lo guardado. */
const used = new Map<string, { user: string; item: string; typed: boolean }>();

export type Access = { user: string; password: string } | "retry" | null;

/** Otras entradas de la bóveda para ese mismo equipo. */
async function others(c: Conn): Promise<BwEntry[]> {
  if (!bwState(ofTeam(c)).unlocked) return [];
  const list = await vaultEntries(ofTeam(c)).catch(() => [] as BwEntry[]);
  const dev = norm(shortName(c));
  const client = norm(clientName(c));
  const proto = c.protocol || "ssh";
  // «CLIENTE\SEDE > EQUIPO - USUARIO - PROTOCOLO»
  const parts = (e: BwEntry) => {
    const m = /^([^\\>]+)(?:\\[^>]*)?>\s*(.+)$/.exec(e.name);
    const seg = m ? m[2].split(/\s+-\s+/) : [];
    const last = (seg[seg.length - 1] || "").trim().toLowerCase();
    return { client: m ? norm(m[1]) : "", device: norm(seg[0] || ""), proto: seg.length > 1 ? (last === "http" || last === "https" ? "web" : last) : "" };
  };
  const same = (e: BwEntry) => {
    const p = parts(e);
    if (/^(ssh|rdp|web|vpn|sql|\.exe)$/.test(p.proto) && p.proto !== proto) return false;
    return (!!e.host && e.host === c.host) || (!!client && p.client === client && !!p.device && p.device === dev);
  };
  return list.filter((e) => e.id !== c.secretRef && same(e)).slice(0, 6);
}

/** Primera vez que rechaza la de Bitwarden: puede que la cambiaran allí. */
const synced = new Map<string, number>();
export async function syncOnce(c: Conn): Promise<boolean> {
  if (c.secretSource !== "bitwarden" || !bwState(ofTeam(c)).unlocked || bwState(ofTeam(c)).offline || used.get(c.id)?.item) return false;
  if (Date.now() - (synced.get(c.id) || 0) < 60_000) return false;
  synced.set(c.id, Date.now());
  return sync(true, ofTeam(c));
}

/** Pide el acceso. `rejected`: el equipo no aceptó lo de antes. */
export async function askAccess(c: Conn, rejected: boolean, reason = ""): Promise<Access> {
  const key = (c.protocol || "ssh") === "ssh" && c.auth === "key";
  const why = key || rejected ? null : (await whyManual(c)).miss;
  const text = reason || (rejected
    ? key ? "La frase de paso no es correcta." : "El equipo ha rechazado el usuario o la contraseña."
    : key ? `Frase de paso de ${basename(c.keyPath)}.`
    : why?.code === "locked" ? `${why.message}.`
    : why ? `Bitwarden no ha dado la contraseña: ${why.message.replace(/\.$/, "")}.`
    : "");
  const host = (hosts.get(c.id) || []).filter((x) => x.el.isConnected).pop();
  return new Promise((resolve) => {
    let over = false;
    const prev = used.get(c.id);
    const user = h("input", { value: prev?.user ?? c.user, autocomplete: "off", spellcheck: false, name: "usuario" }) as HTMLInputElement;
    const pass = h("input", { type: "password", autocomplete: "off", name: "clave" }) as HTMLInputElement;
    const more = h("div.acc-more");
    const fin = (v: Access) => {
      if (over) return;
      over = true;
      pass.value = "";
      close();
      resolve(v);
    };
    const go = async () => {
      if (!pass.value) return pass.focus();
      const u = user.value.trim();
      const p = pass.value;
      if (!key) {
        // Solo cambia con qué se entra ahora; guardarlo se ofrece después.
        await api.connLogin(c.id, u === c.user ? null : u).catch(() => {});
        used.set(c.id, { user: u, item: "", typed: true });
      }
      fin({ user: u, password: p });
    };
    const pick = async (e: BwEntry) => {
      await api.connLogin(c.id, e.user, e.id).catch((x) => toast(errMsg(x), "error"));
      used.set(c.id, { user: e.user, item: e.id, typed: false });
      fin("retry");
    };
    const alt = why?.code === "locked"
      ? h("button", { type: "button", onclick: async () => { if (await unlock(ofTeam(c))) fin("retry"); } }, ofTeam(c) ? "Desbloquear la de la empresa" : "Desbloquear Bitwarden")
      : why && why.code !== "not_linked" ? h("button", { type: "button", onclick: async () => { await sync(false, ofTeam(c)); fin("retry"); } }, "Reintentar con Bitwarden") : null;
    const where = [displayName(clientName(c)), c.protocol === "web" ? c.url || c.host : c.host].filter(Boolean).join(", ");
    const form = h("form.acc", { "aria-label": `Acceso a ${displayName(c.name)}`, onsubmit: (e: Event) => { e.preventDefault(); go(); } },
      h("div", null,
        h("h1", null, shortName(c)),
        h("p.w", null, where),
        text ? h("p.y", { role: rejected ? "alert" : "status" }, text) : null,
        key ? null : h("label", null, "Usuario", user),
        h("label", null, key ? "Frase de paso" : "Contraseña", pass),
        h("div.b", null, h("button.go", { type: "submit" }, "Conectar"), alt, h("button.no", { type: "button", onclick: () => fin(null) }, "Cancelar")),
        more));
    form.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") fin(null);
    });
    let close: () => void;
    if (host) {
      host.el.append(form);
      host.toggle?.(true);
      // Si se cierra la pestaña, se deja de esperar.
      const gone = window.setInterval(() => { if (!form.isConnected) fin(null); }, 1000);
      close = () => {
        clearInterval(gone);
        form.remove();
        host.toggle?.(false);
      };
    } else {
      form.classList.add("dialog");
      close = modal(form, () => fin(null));
    }
    setTimeout(() => (user.value || key ? pass : user).focus(), 0);
    if (!key) others(c).then((list) => {
      if (over || !list.length) return;
      clear(more);
      more.append(h("p", null, rejected ? "Probar otra entrada de Bitwarden" : "También en Bitwarden"),
        ...list.map((e) => h("button", { type: "button", onclick: () => pick(e) }, h("b", null, e.user || "Sin usuario"), h("span", null, e.name.split(">").pop()!.trim()))));
    });
  });
}

/** Olvida con qué se entró a mano (se ha cambiado la conexión). */
export function forgetAccess(id: string) {
  if (!used.delete(id)) return;
  api.connLogin(id, null, "", true).catch(() => {});
}

/** Ha entrado: si no fue con lo guardado, ofrece guardarlo. */
export async function offerSave(c0: Conn, sure = true) {
  const u = used.get(c0.id);
  const c = app.remote.conns.find((x) => x.id === c0.id);
  if (!u || !c || c.shared || c.temporary || settings.demoMode || settings.noSaveAsk?.includes(c.id)) return;
  const inBw = u.typed && c.secretSource !== "ask" && !c.vault && (await account()).writable;
  const newUser = u.user !== c.user;
  if (!newUser && !u.item && !inBw) return;
  used.delete(c.id);
  const what = newUser || u.item ? `Has entrado como «${u.user || "sin usuario"}».` : "Has entrado con una contraseña escrita a mano.";
  toast(`${sure ? what : "Si has entrado bien,"} ${sure ? "¿Lo guardo" : "¿lo guardo"} ${inBw ? "en la conexión y en tu Bitwarden" : "en la conexión"}?`, "info", 25_000, [
    ["Guardar", () => save(c, u.user, u.item, inBw)],
    ["No preguntar en este equipo", () => update({ noSaveAsk: [...(settings.noSaveAsk || []), c.id] })],
  ]);
}

async function save(c0: Conn, user: string, item: string, inBw: boolean) {
  try {
    const c = app.remote.conns.find((x) => x.id === c0.id) || c0;
    if (user !== c.user || item) await api.connSave({ ...c, user, personal: true, ...(item ? { secretSource: "bitwarden", secretRef: item } : {}) });
    // La sesión sigue con la contraseña que ha funcionado.
    await api.connLogin(c.id, null, "", true);
    await app.remote.reloadConns();
    if (inBw) await saveToVault(c.id, true);
    else toast("Guardado en la conexión");
  } catch (e) {
    toast(errMsg(e), "error");
  }
}

/** Guarda en la cuenta personal de Bitwarden y dice qué ha pasado. */
export async function saveToVault(id: string, withPassword: boolean, password?: string): Promise<boolean> {
  if (!bwState().unlocked && !(await unlock())) {
    toast("Guardado en la conexión. En Bitwarden no: está bloqueado.");
    return false;
  }
  try {
    const r = await api.bwSave(id, withPassword, password);
    await app.remote.reloadConns();
    app.sidebar.connsChanged();
    if (r.state === "queued") toast("Sin conexión con Bitwarden: se guardará al volver la red. No cierres Drakode hasta entonces.", "info", 9000);
    else toast("Guardado en tu Bitwarden");
    import("./bwkey").then((m) => m.refresh());
    return true;
  } catch (e) {
    toast(`Guardado en la conexión, pero no en Bitwarden: ${errMsg(e)}`, "error", 9000);
    return false;
  }
}
