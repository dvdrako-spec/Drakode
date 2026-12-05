// Sincronizar carpetas este equipo ↔ servidor (como WinSCP), con vista previa:
// primero se compara y se enseña lo que se haría; se puede desmarcar cada
// cosa antes de copiar. Las copias van a la cola de transferencias (con
// pausa y reanudar).
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api, Conn, SyncAction, SyncPlan } from "./api";
import { I } from "./icons";
import { settings, update } from "./settings";
import { confirm, modal, toast } from "./ui";
import { clear, errMsg, fmtNum, fmtSize, h, svg } from "./util";

const REASON: Record<SyncAction["reason"], string> = { new: "Nuevo", newer: "Más reciente", size: "Tamaño distinto", extra: "Sobra en el destino" };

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
    const summary = h("div.side-note", { style: { padding: "0" } });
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
        ? `${fmtNum(plan.localFiles)} archivos aquí · ${fmtNum(plan.remoteFiles)} en el servidor · ${fmtNum(plan.same)} iguales · ${fmtNum(n)} cambios${plan.truncated ? " · se paró en 20.000 archivos: elige una carpeta más pequeña" : ""}`
        : `Ya están iguales (${fmtNum(plan.same)} archivos). No hay nada que copiar.`;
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
        const ok = await confirm(`¿Borrar ${dels.length} ${dels.length === 1 ? "archivo" : "archivos"} ${where}?`, dels.slice(0, 8).map((a) => a.rel).join("\n") + (dels.length > 8 ? `\n… y ${dels.length - 8} más` : ""), "Borrar y sincronizar", true);
        if (!ok) return;
      }
      try {
        const r = await api.syncApply(conn.id, local.value.trim(), remote.value.trim(), sel);
        toast(`Sincronización: ${r.queued} ${r.queued === 1 ? "copia" : "copias"} en la cola${r.deleted ? ` · ${r.deleted} borrados` : ""}${r.errors.length ? `\n${r.errors.slice(0, 4).join("\n")}` : ""}`, r.errors.length ? "error" : "info", 7000);
        fin();
      } catch (e) {
        clear(msg);
        msg.appendChild(h("div.err", null, errMsg(e)));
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
