// 2.3: corregir la IP o el usuario de una conexión sin abrir el formulario
// (ficha y lista del cliente) y enlazarla con su entrada de Bitwarden.
import { api, BwEntry, Conn } from "./api";
import { app } from "./app";
import { bwState, onBwChange, unlock } from "./bwkey";
import { hostPort, parsePasted } from "./connparse";
import { forgetAccess } from "./access";
import { norm, words } from "./connsearch";
import { settings } from "./settings";
import { modal, toast } from "./ui";
import { clear, errCode, errMsg, h } from "./util";

/** ¿Se puede cambiar? (el árbol común es de solo lectura y el modo demo enseña datos falsos). */
export function editable(c: Conn): boolean {
  return !c.shared && !c.temporary && !settings.demoMode;
}

async function store(c: Conn, change: Partial<Conn>): Promise<boolean> {
  // Siempre sobre lo último guardado: la ficha puede llevar un rato abierta.
  const now = app.remote.conns.find((x) => x.id === c.id);
  if (!now || !editable(now)) return false;
  try {
    await api.connSave({ ...now, ...change });
    await app.remote.reloadConns();
    app.sidebar.connsChanged();
    forgetAccess(now.id);
    if (("user" in change || "host" in change || "url" in change) && now.secretSource === "bitwarden" && now.secretRef && !now.vault) toVault(now.id);
    return true;
  } catch (e) {
    toast(errMsg(e), "error");
    return false;
  }
}

/** 2.4: el mismo cambio en la entrada de Bitwarden, si es de la cuenta personal. */
async function toVault(id: string) {
  const { account } = await import("./bwkey");
  if (!(await account()).writable) return;
  if (bwState().unlocked) return void (await import("./access")).saveToVault(id, false);
  toast("Guardado en Drakode. En Bitwarden no, porque está bloqueado.", "info", 9000, ["Desbloquear y guardar", async () => (await import("./access")).saveToVault(id, false)]);
}

/** La dirección tal como se enseña y se corrige: URL en las web, IP[:puerto] en las demás. */
export function addressOf(c: Conn): string {
  if (c.protocol === "web") return c.url || c.host;
  const usual = c.protocol === "rdp" ? 3389 : 22;
  return `${c.host}${c.port && c.port !== usual ? ":" + c.port : ""}`;
}

export async function saveAddress(c: Conn, text: string): Promise<boolean> {
  const v = text.trim();
  if (v === addressOf(c)) return true;
  if (c.protocol === "web") {
    const p = /\s/.test(v) || !v ? null : parsePasted(/^https?:\/\//i.test(v) ? v : `https://${v}`);
    if (!p?.url || !p.host) {
      toast("La dirección web no es válida", "error");
      return false;
    }
    return store(c, { url: p.url, host: p.host, port: p.port || 443 });
  }
  const hp = hostPort(v);
  if (!hp) {
    toast("La IP o el nombre del equipo no es válido", "error");
    return false;
  }
  return store(c, { host: hp.host, port: hp.port || (c.protocol === "rdp" ? 3389 : 22) });
}

export async function saveUser(c: Conn, text: string): Promise<boolean> {
  const v = text.trim();
  return v === c.user ? true : store(c, { user: v });
}

/**
 * Cambia un texto por un campo para corregirlo ahí mismo. Intro o salir
 * guarda; Esc lo deja como estaba. `done` repinta.
 */
export function editInPlace(cell: HTMLElement, value: string, label: string, save: (v: string) => Promise<boolean>, done: () => void) {
  if (cell.querySelector("input")) return;
  const input = h("input.input.mono.inline-edit", { value, spellcheck: false, "aria-label": label }) as HTMLInputElement;
  let over = false;
  const finish = async (keep: boolean) => {
    if (over) return;
    over = true;
    if (keep && !(await save(input.value))) {
      // Dato no válido: se sigue editando.
      over = false;
      if (input.isConnected) input.focus();
      return;
    }
    input.remove();
    done();
  };
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") {
      e.preventDefault();
      finish(true);
    } else if (e.key === "Escape") {
      e.preventDefault();
      finish(false);
    }
  });
  input.addEventListener("blur", () => {
    // Al salir con un dato no válido se descarta, para no quedarse atrapado.
    if (over) return;
    over = true;
    save(input.value).finally(() => {
      input.remove();
      done();
    });
  });
  input.addEventListener("click", (e) => e.stopPropagation());
  clear(cell);
  cell.append(input);
  input.focus();
  input.select();
}

// ---------- entradas de Bitwarden (nombre, usuario e IP; nunca la contraseña) ----------

const caches = new Map<boolean, { at: number; list: Promise<BwEntry[]> }>();
onBwChange(() => {
  for (const team of [false, true]) if (!bwState(team).unlocked) caches.delete(team);
});

/** Las entradas de la bóveda (se recuerdan 5 min mientras esté desbloqueada). */
export function vaultEntries(team = false): Promise<BwEntry[]> {
  if (!bwState(team).unlocked) return Promise.resolve([]);
  const old = caches.get(team);
  if (old && Date.now() - old.at <= 5 * 60 * 1000) return old.list;
  const mine = { at: Date.now(), list: api.bwEntries(team) };
  caches.set(team, mine);
  mine.list.catch(() => {
    if (caches.get(team) === mine) caches.delete(team);
  });
  return mine.list;
}

/**
 * 2.3.1: por qué no se han leído las entradas y cómo seguir. Sin la colección
 * CLIENTES (cuenta personal), leer la bóveda entera se pide aquí; `retry`
 * vuelve a intentarlo.
 */
export function vaultProblem(e: unknown, retry: () => void): HTMLElement {
  const code = errCode(e);
  const run = (label: string, fn: () => Promise<unknown>) => {
    const b = h("button.btn.small", { type: "button", onclick: async () => {
      b.setAttribute("disabled", "");
      try {
        await fn();
        retry();
      } catch (err) {
        b.removeAttribute("disabled");
        toast(errMsg(err), "error");
      }
    } }, label);
    return b;
  };
  if (code === "bw_no_collection") {
    return h("div.vault-ask", { role: "alert" },
      h("b", null, "Tu cuenta no tiene la colección CLIENTES"),
      h("div", null, "Para seguir hay que leer la bóveda entera, también lo que no sea de clientes. Las contraseñas no se enseñan ni se guardan. El permiso vale hasta que cierres Drakode o cambies de cuenta."),
      h("div.muted", null, "¿Es la cuenta de la empresa? Entonces no lo des: sincroniza Bitwarden o pide acceso a la colección."),
      run("Leer la bóveda entera", () => api.bwAllowWholeVault()));
  }
  return h("div.vault-ask", { role: "alert" }, h("div.err", null, errMsg(e)), run("Reintentar", async () => {}));
}

/** Lista con buscador para elegir una entrada de la bóveda. */
export async function pickEntry(query = ""): Promise<BwEntry | null> {
  if (!bwState().unlocked && !(await unlock())) return null;
  return new Promise((resolve) => {
    let over = false;
    let all: BwEntry[] = [];
    const fin = (e: BwEntry | null) => {
      if (over) return;
      over = true;
      close();
      resolve(e);
    };
    const input = h("input.input", { value: query, placeholder: "Cliente, equipo, usuario o IP", spellcheck: false, "aria-label": "Buscar en Bitwarden" }) as HTMLInputElement;
    const list = h("div.pick-entries", { role: "listbox" }, h("div.side-note", null, "Leyendo la bóveda…"));
    const render = () => {
      const qs = words(input.value);
      const hay = (e: BwEntry) => norm(`${e.name} ${e.user} ${e.host}`);
      const hits = all.filter((e) => qs.every((q) => hay(e).includes(q)));
      clear(list);
      for (const e of hits.slice(0, 80)) {
        list.append(h("button.pick-entry", { type: "button", role: "option", onclick: () => fin(e) },
          h("span.pe-name", null, e.name), h("span.pe-sub", null, [e.user, e.host].filter(Boolean).join(" · ") || "Sin usuario ni IP")));
      }
      if (!hits.length) list.append(h("div.side-note", null, all.length ? "Ninguna entrada coincide" : "La bóveda está vacía"));
      else if (hits.length > 80) list.append(h("div.side-note", null, `Y ${hits.length - 80} más: escribe algo para acotar`));
    };
    // Mientras no haya lista (leyendo, o falta el permiso) no se borra lo que dice.
    input.addEventListener("input", () => all.length && render());
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      e.stopPropagation();
      list.querySelector<HTMLButtonElement>(".pick-entry")?.click();
    });
    const d = h("div.dialog", { role: "dialog", "aria-label": "Elegir entrada de Bitwarden" },
      h("h2", null, "Elegir entrada de Bitwarden"),
      h("p.muted", null, "Drakode recuerda cuál es, nunca la contraseña."),
      input, list,
      h("div.buttons", null, h("span.grow"), h("button.btn", { type: "button", onclick: () => fin(null) }, "Cancelar")));
    const close = modal(d, () => fin(null));
    const read = () => vaultEntries().then((l) => {
      all = l;
      // Sin nada para lo que se propuso buscar: mejor la lista entera que un vacío.
      const qs = words(query);
      if (input.value === query && !l.some((e) => qs.every((q) => norm(`${e.name} ${e.user} ${e.host}`).includes(q)))) input.value = "";
      if (!over) render();
    }).catch((e) => {
      clear(list);
      list.append(vaultProblem(e, () => {
        clear(list);
        list.append(h("div.side-note", null, "Leyendo la bóveda…"));
        read();
      }));
    });
    read();
  });
}

/** Elige la entrada de una conexión y la deja enlazada (y con usuario, si no tenía). */
export async function linkEntry(c: Conn): Promise<boolean> {
  const e = await pickEntry(c.host && c.protocol !== "web" ? c.host : c.name);
  if (!e) return false;
  // Enlazada a mano: es personal, para que no se pierda al volver a cargar el árbol.
  const ok = await store(c, { secretSource: "bitwarden", secretRef: e.id, vault: "", user: c.user || e.user, personal: true });
  if (ok) toast(`«${c.name}» usa ahora la entrada «${e.name}»`);
  return ok;
}
