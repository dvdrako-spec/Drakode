// 1.7: papelera de conexiones. Lo que se borra del árbol personal se guarda
// aquí 30 días (sin contraseñas: las conexiones nunca las llevan) y se puede
// recuperar desde el menú ⋯ o el + de Conexiones.
import { api, Conn } from "./api";
import { app } from "./app";
import { addConns } from "./connstore";
import { confirm, modal, toast } from "./ui";
import { errMsg, h } from "./util";

interface Item {
  conn: Conn;
  at: number;
}

const KEEP_DAYS = 30;

async function load(): Promise<Item[]> {
  const l = await api.loadStore<Item[]>("papelera").catch(() => null);
  const limit = Date.now() - KEEP_DAYS * 864e5;
  return Array.isArray(l) ? l.filter((x) => x && x.conn && x.at > limit) : [];
}

async function save(l: Item[]) {
  await api.saveStore("papelera", l);
}

/** Guarda en la papelera lo que se va a borrar. Si no se puede, falla (y no se debe borrar). */
export async function toTrash(list: Conn[]) {
  const l = await load();
  const at = Date.now();
  const ids = new Set(list.map((c) => c.id));
  await save([...list.filter((c) => !c.shared && !c.temporary).map((conn) => ({ conn, at })), ...l.filter((x) => !ids.has(x.conn.id))].slice(0, 500));
}

/** Vuelve a poner conexiones de la papelera en el árbol. */
async function restore(items: Item[]) {
  const have = new Set(app.remote.conns.map((c) => c.id));
  // Si alguna falla, no se toca la papelera.
  const r = await addConns(items.map((x) => x.conn), have);
  const n = r.ids.size;
  if (!r.failed.length) {
    const ids = new Set(items.map((x) => x.conn.id));
    await save((await load()).filter((x) => !ids.has(x.conn.id))).catch(() => {});
  }
  await app.remote.reloadConns();
  app.sidebar.connsChanged();
  toast(`${n} ${n === 1 ? "conexión recuperada" : "conexiones recuperadas"}${r.failed.length ? `; ${r.failed.length} no se han podido guardar y siguen en la papelera` : ""}`, r.failed.length ? "error" : "info");
}

function when(at: number) {
  const d = new Date(at);
  const p = (x: number) => String(x).padStart(2, "0");
  return `${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export async function openTrash() {
  const items = (await load()).sort((a, b) => b.at - a.at);
  const boxes = items.map((it) => {
    const cb = h("input", { type: "checkbox" }) as HTMLInputElement;
    const c = it.conn;
    return { it, cb, row: h("label.pick-row", null, cb,
      h("span.grow", null, c.name, h("span.muted", null, c.group ? `  ·  ${c.group.split("/").join(" › ")}` : "")),
      h("span.meta", null, `${c.protocol === "web" ? (c.url || c.host).replace(/^https?:\/\//, "") : c.host} · borrada ${when(it.at)}`)) };
  });
  const pick = () => boxes.filter((b) => b.cb.checked).map((b) => b.it);
  const d = h("div.dialog", { role: "dialog", "aria-label": "Papelera de conexiones" },
    h("h2", null, "Papelera de conexiones"),
    h("p.muted", null, `Las conexiones borradas se guardan ${KEEP_DAYS} días. Marca las que quieras recuperar.`),
    items.length ? h("div.pick-list", null, ...boxes.map((b) => b.row)) : h("div.side-note", null, "La papelera está vacía."),
    h("div.buttons", null,
      items.length ? h("button.btn", { onclick: async () => {
        if (!(await confirm("¿Vaciar la papelera?", "Las conexiones de la papelera se borran del todo.", "Vaciar", true))) return;
        try {
          await save([]);
        } catch (e) {
          return toast(errMsg(e), "error");
        }
        close();
        toast("Papelera vacía");
      } }, "Vaciar") : null,
      h("span.grow"),
      h("button.btn", { onclick: () => close() }, "Cerrar"),
      items.length ? h("button.btn.primary", { onclick: async () => {
        const sel = pick();
        if (!sel.length) return toast("Marca alguna conexión");
        close();
        await restore(sel);
      } }, "Recuperar") : null));
  const close = modal(d, () => close());
}
