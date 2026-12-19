// 2.2: borrador de informe de intervención.
// Drakode apunta cuándo se abre la primera sesión de un cliente (SSH, RDP, web
// o Archivos) y qué equipos se tocan. Al cerrar la última pestaña de ese
// cliente, el aviso de «Cerrada» trae un botón «Informe» que abre un borrador
// con el cliente, la fecha, la hora de inicio y fin, los equipos y los
// comandos escritos en las terminales (del historial por cliente). Se puede
// retocar, copiar o guardar en .txt. No se guarda nada por su cuenta.
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api, Conn } from "./api";
import { clientKey, since } from "./cmdhistory";
import { writeClip } from "./clip";
import { KIND_LABEL, connKind } from "./conntype";
import { modal, toast } from "./ui";
import { basename, errMsg, h, joinLocal } from "./util";

export interface Visit {
  client: string;
  start: number;
  end: number;
  hosts: Map<string, Conn>;
}

const open = new Map<string, Visit>();

/** Una pestaña con conexión se ha abierto. */
export function noteOpen(c: Conn) {
  if (c.temporary) return;
  const client = clientKey(c);
  let v = open.get(client);
  if (!v) open.set(client, (v = { client, start: Date.now(), end: 0, hosts: new Map() }));
  v.hosts.set(c.id, c);
}

/**
 * Se ha cerrado una pestaña con conexión. Si ya no queda ninguna de ese
 * cliente (`stillOpen` = conexiones abiertas que quedan), devuelve la visita.
 */
export function noteClose(c: Conn, stillOpen: Conn[]): Visit | null {
  const client = clientKey(c);
  const v = open.get(client);
  if (!v || stillOpen.some((o) => clientKey(o) === client)) return null;
  open.delete(client);
  v.end = Date.now();
  // Menos de un minuto: no merece informe (abrir y cerrar por error).
  return v.end - v.start < 60_000 ? null : v;
}

const hhmm = (t: number) => new Date(t).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });

function duration(ms: number): string {
  const m = Math.round(ms / 60000);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;
}

export async function draft(v: Visit): Promise<string> {
  const cmds = (await since(v.client, v.start)).filter((e) => e.at <= v.end + 1000).reverse();
  const hosts = [...v.hosts.values()].map((c) => `  - ${c.name} (${c.host}${c.port ? ":" + c.port : ""}, ${KIND_LABEL[connKind(c)]})`);
  const lines = [
    "INFORME DE INTERVENCIÓN",
    "",
    `Cliente: ${v.client}`,
    `Fecha: ${new Date(v.start).toLocaleDateString("es-ES")}`,
    `Hora: ${hhmm(v.start)} – ${hhmm(v.end)} (${duration(v.end - v.start)})`,
    "",
    "Equipos:",
    ...hosts,
    "",
    "Motivo:",
    "  - ",
    "",
    "Trabajo realizado:",
    "  - ",
    "",
    "Resultado:",
    "  - ",
  ];
  if (cmds.length) {
    lines.push("", `Comandos (${cmds.length}):`);
    for (const e of cmds.slice(0, 200)) lines.push(`  ${hhmm(e.at)}  ${e.host}  ${e.cmd}`);
    if (cmds.length > 200) lines.push(`  … y ${cmds.length - 200} más`);
  }
  return lines.join("\n") + "\n";
}

export async function openReport(v: Visit) {
  const text = await draft(v);
  const area = h("textarea.input.ir-text", { spellcheck: "true", "aria-label": "Borrador del informe" }) as HTMLTextAreaElement;
  area.value = text;
  const close = modal(
    h("div.dialog.ir", null,
      h("h2", null, `Informe de intervención · ${v.client}`),
      h("p.desc", null, "Borrador para retocar. No se guarda si no lo guardas tú."),
      area,
      h("div.buttons", null,
        h("button.btn.btn-cancel", { onclick: () => close() }, "Cerrar"),
        h("button.btn", {
          onclick: async () => {
            const safe = v.client.replace(/[\\/:*?"<>|]+/g, "_");
            const d = new Date(v.start);
            const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
            const dir = joinLocal(await api.documentsDir(), "Drakode");
            await api.createDir(dir).catch(() => {});
            const path = await saveDialog({ title: "Guardar el informe", defaultPath: joinLocal(dir, `Informe_${safe}_${stamp}.txt`) });
            if (!path) return;
            try {
              await api.writeText(path, area.value, "utf-8", "CRLF");
              toast(`Informe guardado en ${basename(path)}`);
            } catch (e) {
              toast(errMsg(e), "error");
            }
          },
        }, "Guardar .txt"),
        h("button.btn.primary", {
          onclick: async () => {
            if (await writeClip(area.value)) toast("Informe copiado");
          },
        }, "Copiar"),
      ),
    ),
  );
}
