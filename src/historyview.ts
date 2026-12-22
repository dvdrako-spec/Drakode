// Panel de historial local (maqueta 8): comparar y restaurar versiones.
import { api, Version } from "./api";
import { app } from "./app";
import { I } from "./icons";
import { confirm, iconButton, toast } from "./ui";
import { clear, errMsg, fmtWhen, h } from "./util";
import { TextTab } from "./workspace";

const KIND: Record<string, string> = { descargado: "descargado", subido: "subido", guardado: "guardado", abierto: "abierto" };

function countChanged(a: string, b: string): number {
  // Aproximación rápida: líneas distintas por posición.
  const x = a.split("\n"), y = b.split("\n");
  let n = Math.abs(x.length - y.length);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) n++;
  return n;
}

export function installHistoryPanel() {
  app.ws.historyPanel = (t: TextTab, parent: HTMLElement) => {
    const host = parent.querySelector(".editor-host") || parent;
    const body = h("div.sp-body");
    const panel = h("aside.side-panel", { "aria-label": "Historial local" },
      h("div.sp-head", null,
        h("h3", null, "Historial local"),
        iconButton(I.x, "Cerrar historial", "Ctrl+Mayús+H", () => app.ws.toggleHistory(t), "btn-sq.plain")),
      h("div", { style: { padding: "0 16px 8px", fontSize: "12px", color: "var(--muted)" } }, t.title()),
      body,
      h("div.side-note", { style: { borderTop: "1px solid var(--border)", padding: "10px 16px" } },
        "Se guardan las últimas 50 versiones de cada archivo en tu PC, aunque el servidor no tenga copia."),
    );
    host.appendChild(panel);
    fill(t, body);
  };
}

/** Texto de una versión, o null (y aviso) si no se puede leer. */
async function read(t: TextTab, id: Version["id"]): Promise<string | null> {
  try {
    return await api.historyRead(t.historyKey(), id);
  } catch (e) {
    toast(errMsg(e), "error");
    return null;
  }
}

async function fill(t: TextTab, body: HTMLElement) {
  let versions: Version[] = [];
  try {
    versions = await api.historyList(t.historyKey());
  } catch (e) {
    toast(errMsg(e), "error");
  }
  clear(body);
  if (t.isDirty()) {
    const latest = versions[0] ? await api.historyRead(t.historyKey(), versions[0].id).catch(() => "") : t.saved.toString();
    const n = countChanged(latest, t.state.doc.toString());
    body.appendChild(h("div.ver.sel", null,
      h("div.vt", null, "Ahora", h("span.vk.sin", null, "sin guardar")),
      h("div.vd", null, n === 1 ? "1 línea cambiada" : `${n} líneas cambiadas`)));
  }
  if (!versions.length) body.appendChild(h("div.side-note", null, "Aún no hay versiones guardadas de este archivo."));
  versions.forEach((v, i) => {
    const desc = v.label || (i === versions.length - 1 ? "Primera vez que lo abriste" : v.linesChanged ? `${v.linesChanged} ${v.linesChanged === 1 ? "línea cambiada" : "líneas cambiadas"}` : "");
    body.appendChild(h("div.ver", null,
      h("div.vt", null, fmtWhen(v.ts), h(`span.vk.${v.kind}`, null, KIND[v.kind] || v.kind)),
      desc ? h("div.vd", null, desc) : null,
      h("div.vb", null,
        h("button.btn.small", { onclick: async () => {
          const text = await read(t, v.id);
          if (text === null) return;
          const m = await import("./compare");
          m.compareWithVersion(t, text, v.ts, KIND[v.kind] || v.kind);
        } }, "Comparar"),
        h("button.btn.small", { onclick: async () => {
          const ok = await confirm("¿Restaurar esta versión?", "Se sustituye el contenido del editor (puedes deshacerlo con Ctrl+Z). No se sube ni se guarda hasta que pulses Guardar.", "Restaurar");
          if (!ok) return;
          const text = await read(t, v.id);
          if (text === null) return;
          app.ws.replaceContent(t, text);
          toast("Versión restaurada en el editor. Guarda para aplicarla.");
        } }, "Restaurar"),
      ),
    ));
  });
}
