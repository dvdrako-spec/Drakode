// 2.5: qué llena el disco de un servidor: los discos, lo que ocupa cada carpeta
// (entrando en ellas) y los archivos más grandes. Solo mira: borrar, en Archivos.
import { api, Conn, Heavy, Volume } from "./api";
import { app } from "./app";
import { asAdmin, baseId, canAdmin, denied, isAdmin } from "./admin";
import { I } from "./icons";
import { displayName } from "./names";
import { toast } from "./ui";
import { clear, errMsg, fmtSize, h, remoteParent, svg } from "./util";
import { CustomTab } from "./workspace";

export class DiskTab extends CustomTab {
  type = "panel" as const;
  private vols = h("div.dk-vols");
  private head = h("div.dk-head");
  private list = h("div.dk-list", { "aria-live": "polite" });
  el = h("div.dk-tab", null, h("div.dk-in", null, this.vols, this.head, this.list));
  private cid: string;
  private path = "/";
  private mode: "tree" | "big" = "tree";
  private seq = 0;

  constructor(public conn: Conn) {
    super();
    this.cid = conn.id;
    this.start();
  }
  title = () => `Disco · ${displayName(this.conn.name)}`;
  icon = () => I.servers;
  key = () => `disk:${baseId(this.conn.id)}`;
  tabConn = () => this.conn;
  dispose() {
    this.seq++;
  }

  private async start() {
    this.list.replaceChildren(h("p.meta", null, "Conectando…"));
    if (!(await app.remote.ensureConnected(this.cid))) return this.list.replaceChildren(h("p.meta", null, "No se ha conectado."), h("button.btn.small", { onclick: () => this.start() }, "Reintentar"));
    try {
      const v = await api.diskVolumes(this.cid);
      this.paintVols(v);
      await this.go(v[0]?.mount || "/");
    } catch (e) {
      this.list.replaceChildren(h("p.meta", null, errMsg(e)));
    }
  }

  private paintVols(v: Volume[]) {
    clear(this.vols);
    for (const x of v.slice(0, 8)) {
      const pc = Math.round((x.used * 100) / x.total);
      this.vols.append(h(`button.dk-vol${pc >= 90 ? ".bad" : pc >= 75 ? ".warn" : ""}`, { type: "button", onclick: () => this.go(x.mount) },
        h("b", null, x.mount), h("span", null, `${pc} % · quedan ${fmtSize(x.free)}`), h("i", null, h("i", { style: { width: `${pc}%` } }))));
    }
  }

  async go(path: string, mode: "tree" | "big" = "tree") {
    const seq = ++this.seq;
    this.path = path;
    this.mode = mode;
    this.paintHead();
    this.list.replaceChildren(h("p.meta", null, mode === "big" ? "Buscando los archivos más grandes… En un disco grande puede tardar un par de minutos." : "Contando lo que ocupa cada carpeta… En un disco grande puede tardar un par de minutos."));
    try {
      const r = mode === "big" ? { items: await api.diskBiggest(this.cid, path), partial: false, total: 0 } : await api.diskUsage(this.cid, path);
      if (seq !== this.seq) return;
      this.paintList(r.items, r.total, r.partial);
    } catch (e) {
      if (seq !== this.seq) return;
      this.list.replaceChildren(h("p.meta", null, errMsg(e)), denied(e) && canAdmin(this.cid) ? this.adminBtn() : "");
    }
  }

  private adminBtn = () => h("button.btn.small", { onclick: async () => {
    const a = await asAdmin(this.cid);
    if (!a) return;
    this.cid = a;
    this.go(this.path, this.mode);
  } }, "Contar como administrador");

  private paintHead() {
    const parts = this.path.split("/").filter(Boolean);
    const crumbs = [h("button", { type: "button", onclick: () => this.go("/") }, "/"), ...parts.map((p, i) => h("button", { type: "button", onclick: () => this.go("/" + parts.slice(0, i + 1).join("/")) }, p))];
    this.head.replaceChildren(h("div.dk-crumbs", null, ...crumbs), h("span.grow"),
      isAdmin(this.cid) ? h("span.meta", null, "como administrador") : "",
      h("button.btn.small", { onclick: () => this.go(this.path, this.mode === "big" ? "tree" : "big") }, this.mode === "big" ? "Ver por carpetas" : "Archivos más grandes de aquí"),
      h("button.btn.small", { onclick: () => this.show(this.path) }, "Abrir en Archivos"));
  }

  private paintList(items: Heavy[], total: number, partial: boolean) {
    clear(this.list);
    if (partial) this.list.append(h("p.dk-part", null, "Hay carpetas que tu usuario no puede leer: lo que falta no está contado.", canAdmin(this.cid) ? this.adminBtn() : null));
    const top = items[0]?.size || 1;
    if (this.mode === "tree" && total) this.list.append(h("p.meta", null, `${this.path} ocupa ${fmtSize(total)}`));
    if (!items.length) this.list.append(h("p.meta", null, this.mode === "big" ? "No hay archivos de más de 20 MB." : "Aquí no hay nada que ocupe."));
    const base = this.path === "/" ? "/" : this.path + "/";
    for (const x of items) {
      const name = x.path.startsWith(base) ? x.path.slice(base.length) : x.path;
      this.list.append(h("button.dk-row", { type: "button", title: x.path, onclick: () => (x.dir ? this.go(x.path) : this.show(remoteParent(x.path), x.path)) },
        svg(x.dir ? I.folder : I.log), h("span.dk-name", null, name), h("span.dk-bar", null, h("i", { style: { width: `${Math.max(1, (x.size * 100) / top)}%` } })), h("span.dk-size", null, fmtSize(x.size))));
    }
  }

  private async show(dir: string, file = "") {
    await (await import("./filestab")).openFiles(this.cid);
    await app.remote.goRemote(dir, file).catch((e) => toast(errMsg(e), "error"));
  }
}

export function openDisk(c: Conn, path = "") {
  const t = app.ws.find(`disk:${baseId(c.id)}`) as DiskTab | undefined;
  if (t) {
    app.ws.activate(t);
    if (path) t.go(path);
    return;
  }
  app.ws.addTab(new DiskTab(c));
}
