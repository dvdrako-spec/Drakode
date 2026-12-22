// Sincronizar carpetas este equipo ↔ servidor (como WinSCP), con vista previa:
// primero se compara y se enseña lo que se haría; se puede desmarcar cada
// cosa antes de copiar. Las copias van a la cola de transferencias (con
// pausa y reanudar). Lo que sobra se borra al final, y solo si todo ha llegado
// bien (2.3.1).
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api, Conn, SyncAction, SyncPlan, SyncProgress } from "./api";
import { app } from "./app";
import { I } from "./icons";
import { settings, update } from "./settings";
import { endTask, setTask } from "./tasks";
import { confirm, modal, toast } from "./ui";
import { clear, errCode, errMsg, fmtNum, fmtSize, h, svg } from "./util";

const REASON: Record<SyncAction["reason"], string> = { new: "Nuevo", newer: "Más reciente", size: "Tamaño distinto", extra: "Sobra en el destino" };

const STATE: Record<SyncProgress["state"], string> = {
  copying: "Copiando…",
  checking: "Comprobando las dos carpetas antes de borrar…",
  deleting: "Borrando lo que sobra…",
  done: "Sincronización terminada",
  stopped: "Sincronización terminada sin borrar todo lo pedido",
};

function syncText(p: SyncProgress): string {
  const n = (v: number, one: string, many: string) => (v ? `${fmtNum(v)} ${v === 1 ? one : many}` : "");
  const parts = [
    n(p.queued, "en cola", "en cola"),
    n(p.copied, "copiado", "copiados"),
    n(p.failed, "fallido", "fallidos"),
    n(p.cancelled, "cancelado", "cancelados"),
    n(p.deleted, "borrado", "borrados"),
    n(p.kept, p.state === "stopped" ? "sin borrar" : "por borrar al final", p.state === "stopped" ? "sin borrar" : "por borrar al final"),
    n(p.skipped, "omitido", "omitidos"),
  ].filter(Boolean);
  const end = p.state === "done" && (p.failed || p.cancelled) ? "Sincronización terminada con fallos" : STATE[p.state];
  return `${end}${parts.length ? `\n${parts.join(" · ")}` : ""}${p.errors.length ? `\n${p.errors.slice(0, 4).join("\n")}` : ""}`;
}

const ended = (p: SyncProgress) => p.state === "done" || p.state === "stopped";

/** Aplica el plan y cuenta cómo va hasta el final, aunque se cierre la ventana. */
async function start(plan: SyncPlan, chosen: number[], name: string, show: (p: SyncProgress) => void) {
  const task = `sync:${plan.id}`;
  const un = await listen<SyncProgress>("sync", ({ payload: p }) => {
    if (p.id !== plan.id) return;
    show(p);
    if (!ended(p)) {
      const all = p.queued + p.copied + p.failed + p.cancelled;
      return setTask({ id: task, label: `Sincronizando con ${name}`, detail: syncText(p), progress: p.state === "copying" && all ? 1 - p.queued / all : null });
    }
    un();
    endTask(task);
    toast(syncText(p), p.state === "stopped" || p.failed ? "error" : "info", 9000);
    app.remote.refreshPanes().catch(() => {});
  });
  try {
    show(await api.syncApply(plan.id, chosen));
  } catch (e) {
    un();
    throw e;
  }
}

export function syncDialog(conn: Conn, localPath: string, remotePath: string): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const fin = () => {
      if (done) return;
      done = true;
      close();
      resolve();
    };
    const inp = (v: string) => h("input.input.mono", { value: v, spellcheck: false }) as HTMLInputElement;
    const local = inp(localPath);
    const remote = inp(remotePath);
    const exclude = h("input.input.mono", { value: settings.syncExclude ?? "", spellcheck: false, placeholder: "p. ej. *.log, core.*, tmp/*" }) as HTMLInputElement;
    let dir: "up" | "down" = "up";
    const upBtn = h("button", { type: "button", role: "radio" }, "Subir: este equipo → servidor");
    const downBtn = h("button", { type: "button", role: "radio" }, "Bajar: servidor → este equipo");
    const syncDir = () => {
      upBtn.setAttribute("aria-checked", String(dir === "up"));
      downBtn.setAttribute("aria-checked", String(dir === "down"));
      delLabel.textContent = dir === "up" ? "Borrar en el servidor lo que no está en este equipo" : "Borrar en este equipo lo que no está en el servidor (a la Papelera)";
      plan = null;
      renderPlan();
    };
    upBtn.onclick = () => { dir = "up"; syncDir(); };
    downBtn.onclick = () => { dir = "down"; syncDir(); };
    const del = h("input", { type: "checkbox", style: { width: "16px", height: "16px", accentColor: "var(--danger)", margin: "0" } }) as HTMLInputElement;
    const delLabel = h("span");
    del.onchange = () => { plan = null; renderPlan(); };

    let plan: SyncPlan | null = null;
    let chosen = new Set<number>();
    const list = h("div.sync-list");
    const summary = h("div.side-note", { style: { padding: "0", whiteSpace: "pre-line" } });
    const msg = h("div");
    const goBtn = h("button.btn.primary", { onclick: () => apply() }, "Sincronizar") as HTMLButtonElement;
    const cmpBtn = h("button.btn", { onclick: () => compare() }, "Comparar") as HTMLButtonElement;

    const renderPlan = () => {
      clear(list);
      clear(summary);
      goBtn.disabled = !plan || !chosen.size;
      if (!plan) {
        list.style.display = "none";
        summary.textContent = "Pulsa «Comparar» para ver qué se copiaría. No se toca nada hasta que pulses «Sincronizar».";
        goBtn.textContent = "Sincronizar";
        return;
      }
      list.style.display = "";
      const n = plan.actions.length;
      summary.textContent = n
        ? `${fmtNum(plan.localFiles)} archivos aquí · ${fmtNum(plan.remoteFiles)} en el servidor · ${fmtNum(plan.same)} iguales · ${fmtNum(n)} cambios${plan.truncated ? " · se paró en 20.000 archivos: elige una carpeta más pequeña" : ""}${plan.noDelete ? `\n${plan.noDelete}` : ""}`
        : `Ya están iguales (${fmtNum(plan.same)} archivos). No hay nada que copiar.${plan.noDelete ? `\n${plan.noDelete}` : ""}`;
      plan.actions.forEach((a, i) => {
        const isDel = a.action === "deleteRemote" || a.action === "deleteLocal";
        const cb = h("input", { type: "checkbox", checked: chosen.has(i), style: { margin: "0", accentColor: isDel ? "var(--danger)" : "var(--accent)" } }) as HTMLInputElement;
        cb.onchange = () => {
          cb.checked ? chosen.add(i) : chosen.delete(i);
          renderCount();
        };
        const icon = isDel ? I.trash : a.action === "upload" ? I.upload : I.download;
        list.appendChild(h(`label.sync-row${isDel ? ".del" : ""}`, null, cb, svg(icon), h("span.sync-rel", { title: a.rel }, a.rel), h("span.sync-why", null, REASON[a.reason]), h("span.sync-size", null, fmtSize(a.size))));
      });
      renderCount();
    };
    const renderCount = () => {
      if (!plan) return;
      const sel = plan.actions.filter((_, i) => chosen.has(i));
      const copies = sel.filter((a) => a.action === "upload" || a.action === "download");
      const dels = sel.length - copies.length;
      goBtn.disabled = !sel.length;
      goBtn.textContent = sel.length ? `Sincronizar (${copies.length} ${copies.length === 1 ? "copia" : "copias"}, ${fmtSize(copies.reduce((s, a) => s + a.size, 0))}${dels ? `, ${dels} ${dels === 1 ? "borrado" : "borrados"}` : ""})` : "Sincronizar";
    };

    const excludes = () => exclude.value.split(",").map((x) => x.trim()).filter(Boolean);

    const compare = async () => {
      clear(msg);
      cmpBtn.disabled = true;
      cmpBtn.textContent = "Comparando…";
      try {
        update({ syncExclude: exclude.value });
        plan = await api.syncPlan(conn.id, local.value.trim(), remote.value.trim(), dir, del.checked, excludes());
        chosen = new Set(plan.actions.map((_, i) => i));
      } catch (e) {
        plan = null;
        msg.appendChild(h("div.err", null, errMsg(e)));
      }
      cmpBtn.disabled = false;
      cmpBtn.textContent = "Comparar otra vez";
      renderPlan();
    };

    const apply = async () => {
      if (!plan) return;
      const sel = plan.actions.filter((_, i) => chosen.has(i));
      const dels = sel.filter((a) => a.action === "deleteRemote" || a.action === "deleteLocal");
      if (dels.length) {
        const where = dir === "up" ? `del servidor ${conn.name}` : "de este equipo (a la Papelera)";
        const ok = await confirm(`¿Borrar ${dels.length} ${dels.length === 1 ? "archivo" : "archivos"} ${where}?`, dels.slice(0, 8).map((a) => a.rel).join("\n") + (dels.length > 8 ? `\n… y ${dels.length - 8} más` : "") + "\n\nSe borra al final, solo si todas las copias llegan bien y nada ha cambiado.", "Borrar y sincronizar", true);
        if (!ok) return;
      }
      clear(msg);
      try {
        goBtn.disabled = cmpBtn.disabled = true;
        goBtn.textContent = dels.length ? "Comprobando…" : "Empezando…";
        // `sync_apply` contesta después de comprobar: el evento final puede llegar antes.
        let over = false;
        await start(plan, [...chosen], conn.name, (p) => {
          if (over) return;
          over = ended(p);
          list.style.display = "none";
          summary.textContent = syncText(p) + (over ? "" : "\nPuedes cerrar esta ventana: sigue en segundo plano.");
          goBtn.textContent = "Sincronizar";
          if (over) cmpBtn.disabled = false;
        });
      } catch (e) {
        // La carpeta ha cambiado desde que se comparó: se vuelve a enseñar.
        const stale = errCode(e) === "stale_plan";
        await compare();
        clear(msg);
        msg.appendChild(h("div.err", null, stale ? `No se ha tocado nada: ${errMsg(e)}. Esta es la comparación nueva.` : errMsg(e)));
      }
    };

    const d = h("div.dialog", { style: { width: "720px" } },
      h("div.head", null, h("span.badge-ic", null, svg(I.sync)), h("h2", null, `Sincronizar con ${conn.name}`)),
      h("div.segmented.full", { role: "radiogroup", "aria-label": "Sentido" }, upBtn, downBtn),
      h("div.frow2", null,
        h("label.field-label", { style: { flexGrow: "1", minWidth: "0" } }, "Carpeta de este equipo", h("div", { style: { display: "flex", gap: "6px" } }, local,
          h("button.btn", { type: "button", onclick: async () => {
            const p = await openDialog({ directory: true, defaultPath: local.value || undefined });
            if (typeof p === "string") { local.value = p; plan = null; renderPlan(); }
          } }, "Examinar…"))),
      ),
      h("label.field-label", null, `Carpeta del servidor (${conn.host})`, remote),
      h("label.field-label", null, "Dejar fuera (separados por comas)", exclude),
      h("label", { style: { display: "flex", gap: "8px", alignItems: "center", cursor: "pointer" } }, del, delLabel),
      summary,
      list,
      msg,
      h("div.buttons", null, h("span.grow"), h("button.btn", { onclick: () => fin() }, "Cerrar"), cmpBtn, goBtn),
    );
    [local, remote].forEach((x) => x.addEventListener("input", () => { plan = null; renderPlan(); }));
    syncDir();
    const close = modal(d, () => fin());
  });
}
