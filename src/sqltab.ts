// 2.5: consultas de solo lectura a SQL Server (la base de MiCC y compañía),
// directas o por el SSH del cliente. Aquí no se puede cambiar nada: ver sql.rs.
import { accessHost, askAccess, offerSave } from "./access";
import { api, Conn, SqlOpened, SqlRows, SqlTable } from "./api";
import { app } from "./app";
import { writeClip } from "./clip";
import { markFailed, markOk } from "./connstate";
import { displayName } from "./names";
import { hopOf, openHop } from "./route";
import { contextMenu, toast } from "./ui";
import { clear, errCode, errMsg, h } from "./util";
import { CustomTab, StatusItem } from "./workspace";
import { kindSvg } from "./conntype";

/** Filas que se pintan; las demás llegan igual a la copia y al CSV. */
const PAINT = 1000;
const q = (n: string) => `[${n.replace(/]/g, "]]")}]`;

/** Para Excel: tabuladores entre columnas; los de dentro de un dato, espacios. */
export function toTsv(r: SqlRows): string {
  const clean = (v: string | null) => (v ?? "").replace(/[\t\r\n]+/g, " ");
  return [r.columns.map((c) => clean(c.name)), ...r.rows.map((x) => x.map(clean))].map((x) => x.join("\t")).join("\r\n");
}

/** CSV como lo abre Excel en español: separado por «;». */
export function toCsv(r: SqlRows): string {
  // Un dato que empieza por = + - @ Excel lo ejecutaría como fórmula.
  const cell = (v: string | null, num = false) => {
    let t = v ?? "";
    if (!num && /^[=+\-@\t\r]/.test(t)) t = `'${t}`;
    return /[;"\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  return [r.columns.map((c) => cell(c.name)), ...r.rows.map((x) => x.map((v, i) => cell(v, r.columns[i]?.num)))].map((x) => x.join(";")).join("\r\n") + "\r\n";
}

export class SqlTab extends CustomTab {
  type = "sql" as const;
  el: HTMLElement;
  private body = h("div.sql-main");
  private cover = h("div.sql-cover");
  private dbs = h("select.input", { "aria-label": "Base de datos" }) as HTMLSelectElement;
  private filter = h("input.input", { placeholder: "Buscar tabla", spellcheck: false, "aria-label": "Buscar tabla" }) as HTMLInputElement;
  private list = h("div.sql-tables", { role: "listbox", "aria-label": "Tablas" });
  private text = h("textarea.sql-text", { spellcheck: false, "aria-label": "Consulta", placeholder: "SELECT TOP 100 * FROM …   (Ctrl+Intro para ejecutar)" }) as HTMLTextAreaElement;
  private go = h("button.btn.small.primary", { type: "button", onclick: () => this.run() }, "Ejecutar");
  private info = h("span.meta.grow", { role: "status" });
  private grid = h("div.sql-grid", { tabindex: "0" });
  private open: SqlOpened | null = null;
  private tables: SqlTable[] = [];
  private rows: SqlRows | null = null;
  private busy = false;
  private seq = 0;
  private closed = false;
  private state: "connecting" | "open" | "closed" = "connecting";
  private unhost: () => void;

  constructor(public conn: Conn) {
    super();
    const copy = h("button.btn.small", { type: "button", onclick: () => this.copy() }, "Copiar para Excel");
    const save = h("button.btn.small", { type: "button", onclick: () => this.save() }, "Guardar CSV…");
    this.body.append(
      h("div.sql-side", null, this.dbs, this.filter, this.list),
      h("div.sql-right", null, this.text, h("div.sql-bar", null, this.go, h("span.sql-ro", { "data-tip": "Drakode solo manda consultas (SELECT) y las deshace siempre: desde aquí no se puede cambiar ni bloquear nada" }, "Solo lectura"), this.info, copy, save), this.grid));
    this.el = h("div.sql-tab", null, this.body, this.cover);
    this.unhost = accessHost(conn.id, { el: this.el, toggle: (on) => { if (on) this.cover.hidden = true; } });
    this.dbs.addEventListener("change", () => this.loadTables());
    this.filter.addEventListener("input", () => this.paintTables());
    this.text.addEventListener("keydown", (e) => {
      if ((e.ctrlKey && e.key === "Enter") || e.key === "F5") {
        e.preventDefault();
        e.stopPropagation();
        this.run();
      }
    });
    this.connect();
  }
  title = () => this.conn.name;
  icon = () => kindSvg("sql");
  key = () => `sql:${this.conn.id}`;
  color = () => (this.state === "open" ? "#c98a2b" : "#9a9aa0");
  connKindOf = () => "sql" as const;
  tabConn = () => this.conn;
  live = () => this.state === "open";
  connecting = () => this.state === "connecting";
  where = () => `${this.conn.user ? this.conn.user + "@" : ""}${this.conn.host}${hopOf(this.conn) ? " · túnel SSH" : ""}`;
  reconnect() {
    if (this.state === "closed") this.connect();
  }
  status(): StatusItem[] {
    return [{ text: this.open ? `${this.open.version} · solo lectura` : this.state === "connecting" ? "Conectando…" : "Desconectado" }];
  }
  onShow() {
    if (this.state === "open") setTimeout(() => this.text.focus(), 0);
  }
  dispose() {
    this.closed = true;
    this.unhost();
    if (this.open) api.sqlClose(this.open.id).catch(() => {});
  }

  private paint() {
    this.group?.renderTabs();
    app.ws.renderStatus();
    app.ws.changed();
  }
  private say(text: string, retry = true) {
    clear(this.cover);
    this.cover.append(h("div.sql-msg", null, h("p", null, text), retry ? h("button.btn.small.primary", { onclick: () => this.connect() }, "Volver a conectar") : null));
    this.cover.hidden = false;
  }
  private fail(why: string) {
    this.state = "closed";
    this.open = null;
    this.say(why);
    this.paint();
  }

  async connect(password?: string): Promise<void> {
    const seq = ++this.seq;
    const stale = () => this.closed || seq !== this.seq;
    this.state = "connecting";
    this.say(`Conectando con ${displayName(this.conn.name)}…`, false);
    this.paint();
    const way = await openHop(this.conn);
    if (stale()) return;
    if (way.why) return this.fail(way.why);
    try {
      const o = await api.sqlOpen(this.conn.id, password ?? null);
      if (stale()) return void api.sqlClose(o.id).catch(() => {});
      const db = this.dbs.value;
      this.open = o;
      this.state = "open";
      this.cover.hidden = true;
      this.dbs.replaceChildren(...o.databases.map((d) => h("option", { value: d }, d)));
      // La suya de antes; si no, la primera que no sea del propio SQL Server.
      this.dbs.value = o.databases.includes(db) ? db : o.database !== "master" && o.databases.includes(o.database) ? o.database : o.databases[0] || "";
      markOk(this.conn.id);
      offerSave(this.conn);
      this.paint();
      await this.loadTables();
      this.text.focus();
    } catch (e) {
      if (stale()) return;
      const code = errCode(e);
      if (code === "need_secret" || code === "auth_failed") {
        const a = await askAccess(this.conn, code === "auth_failed", code === "auth_failed" ? errMsg(e) : "");
        if (stale()) return;
        if (a) return this.connect(a === "retry" ? undefined : a.password);
        return this.fail("Sin contraseña no se puede consultar.");
      }
      markFailed(this.conn.id, errMsg(e));
      this.fail(errMsg(e));
    }
  }

  private async loadTables() {
    if (!this.open) return;
    try {
      this.tables = await api.sqlTables(this.open.id, this.dbs.value);
    } catch (e) {
      this.tables = [];
      this.lost(e);
    }
    this.paintTables();
  }
  private paintTables() {
    const f = this.filter.value.trim().toLowerCase();
    const l = this.tables.filter((t) => !f || `${t.schema}.${t.name}`.toLowerCase().includes(f));
    this.list.replaceChildren(...l.map((t) => h("button.sql-table", { type: "button", role: "option", title: `${t.schema}.${t.name}`, onclick: () => this.see(t),
      oncontextmenu: (e: MouseEvent) => {
        e.preventDefault();
        contextMenu(e.clientX, e.clientY, [
          { label: "Ver las primeras 100", action: () => this.see(t) },
          { label: "Sus columnas", action: () => this.runText(`SELECT c.name AS Columna, y.name AS Tipo, c.max_length AS Bytes, c.is_nullable AS Vacía\nFROM sys.columns c JOIN sys.types y ON y.user_type_id = c.user_type_id\nWHERE c.object_id = OBJECT_ID(N'${`${q(t.schema)}.${q(t.name)}`.replace(/'/g, "''")}')\nORDER BY c.column_id`) },
          { label: "Copiar el nombre", action: () => writeClip(`${q(t.schema)}.${q(t.name)}`) },
        ]);
      } }, h("span.grow", null, t.schema === "dbo" ? t.name : `${t.schema}.${t.name}`), h("span.meta", null, t.view ? "vista" : t.rows.toLocaleString("es")))));
    if (!l.length) this.list.append(h("p.meta.sql-none", null, this.tables.length ? "Ninguna tabla con ese nombre" : "No hay tablas que este usuario pueda ver"));
  }
  private see(t: SqlTable) {
    return this.runText(`SELECT TOP 100 *\nFROM ${q(t.schema)}.${q(t.name)}`);
  }
  private runText(sql: string) {
    this.text.value = sql;
    return this.run();
  }

  /** La consulta entera o, si hay algo marcado, solo eso. */
  async run() {
    if (!this.open || this.busy) return;
    const { selectionStart: a, selectionEnd: b, value } = this.text;
    const sql = (a !== b ? value.slice(a, b) : value).trim();
    if (!sql) return this.text.focus();
    this.busy = true;
    this.go.toggleAttribute("disabled", true);
    this.info.textContent = "Consultando…";
    try {
      this.rows = await api.sqlQuery(this.open.id, this.dbs.value, sql);
      this.paintRows();
    } catch (e) {
      this.rows = null;
      clear(this.grid);
      this.grid.append(h("p.sql-err", { role: "alert" }, errMsg(e)));
      this.info.textContent = "";
      this.lost(e);
    } finally {
      this.busy = false;
      this.go.toggleAttribute("disabled", false);
    }
  }
  /** Si se ha cortado, se vuelve a conectar sola con lo que ya se sabe. */
  private lost(e: unknown) {
    if (/^(not_connected|connect|timeout)$/.test(errCode(e)) && !this.closed) this.connect();
  }
  private paintRows() {
    const r = this.rows!;
    const secs = r.ms < 1000 ? `${r.ms} ms` : `${(r.ms / 1000).toFixed(1).replace(".", ",")} s`;
    this.info.textContent = `${r.more ? `Las primeras ${r.rows.length.toLocaleString("es")} filas` : r.rows.length === 1 ? "1 fila" : `${r.rows.length} filas`} · ${secs}`;
    const head = h("tr", null, ...r.columns.map((c) => h("th", { class: c.num ? "num" : "" }, c.name || "(sin nombre)")));
    const rows = r.rows.slice(0, PAINT).map((x) => h("tr", null, ...x.map((v, i) => v === null ? h("td.null", null, "NULL") : h("td", { class: r.columns[i]?.num ? "num" : "", title: v.length > 60 ? v : undefined }, v))));
    this.grid.replaceChildren(h("table", null, h("thead", null, head), h("tbody", null, ...rows)));
    this.grid.scrollTop = this.grid.scrollLeft = 0;
  }
  private async copy() {
    if (!this.rows?.columns.length) return toast("Todavía no hay resultado");
    if (await writeClip(toTsv(this.rows))) toast(`Copiado: ${this.rows.rows.length} filas. Pégalo en Excel.`);
  }
  private async save() {
    if (!this.rows?.columns.length) return toast("Todavía no hay resultado");
    const { save } = await import("@tauri-apps/plugin-dialog");
    const p = await save({ title: "Guardar el resultado", defaultPath: "consulta.csv", filters: [{ name: "CSV", extensions: ["csv"] }] });
    if (!p) return;
    try {
      await api.writeText(p, toCsv(this.rows), "utf-8-bom", "CRLF");
      toast(`Guardado en ${p}`);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }
}

export function openSql(c: Conn) {
  const t = app.ws.find(`sql:${c.id}`);
  if (t) return app.ws.activate(t);
  app.ws.addTab(new SqlTab(c));
}

/** «Consultas SQL…» de un servidor Windows: la misma máquina, por el mismo camino. */
export async function openSqlOf(c: Conn) {
  const id = `sql-${c.id}`;
  const had = app.remote.conns.find((x) => x.id === id);
  if (had) return openSql(had);
  const t = await api.connTemp({ ...c, id, name: `${c.name} · SQL`, port: 1433, user: "", protocol: "sql", via: hopOf(c), jump: "", secretSource: "", secretRef: "", tunnels: [], commands: [], shared: false, inner: undefined });
  await app.remote.reloadConns();
  openSql(app.remote.conns.find((x) => x.id === id) || t);
}
