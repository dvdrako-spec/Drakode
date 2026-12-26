// Trazas: comprobar un hallazgo desde el servidor, por una conexión SSH del
// árbol. Las pruebas y lo que demuestran son de Rust (trazas_probe.rs).
import { api, Probe, ProbeResult } from "./api";
import { app } from "./app";
import { displayName } from "./names";
import { modal } from "./ui";
import { errMsg, h } from "./util";

export interface Probed { result: ProbeResult; name: string; other: boolean }

/** Pregunta desde dónde, enseña lo que hará y lo hace. `null`: se ha cancelado. */
export function askProbe(p: Probe): Promise<Probed | null> {
  return new Promise((resolve) => {
    const conns = [...app.remote.sshConns()].sort((a, b) => Number(b.host === p.from) - Number(a.host === p.from) || displayName(a.name).localeCompare(displayName(b.name), "es"));
    const own = conns[0]?.host === p.from;
    const pick = h("select.input", null, own ? null : h("option", { value: "" }, "Elige una conexión SSH"),
      ...conns.map((c) => h("option", { value: c.id }, `${displayName(c.name)} · ${c.host}`))) as HTMLSelectElement;
    const note = h("p.test-note");
    const err = h("div.err", { role: "alert" });
    const go = h("button.btn.primary", { type: "button" }, "Comprobar") as HTMLButtonElement;
    const chosen = () => conns.find((c) => c.id === pick.value);
    const paint = () => {
      const c = chosen();
      go.disabled = !c;
      note.textContent = !conns.length ? `No hay ninguna conexión SSH guardada. Añade la de ${p.from} al árbol de conexiones.`
        : c && c.host === p.from ? "Es el equipo que mandó el mensaje: la mejor prueba."
        : `El mensaje salió de ${p.from}. Desde otro equipo el camino por la red puede ser distinto.`;
    };
    pick.addEventListener("change", paint);
    const code = h("pre");
    const more = h("details", null, h("summary", null, "Ver lo que se ejecuta"), code);
    more.addEventListener("toggle", () => {
      if (!code.textContent) api.traceProbeScript(p).then((t) => { code.textContent = t; }, (e) => { code.textContent = errMsg(e); });
    }, { once: true });
    let gone = false;
    const end = (r: Probed | null) => { gone = true; close(); resolve(r); };
    const cancel = h("button.btn", { type: "button", onclick: () => end(null) }, "Cancelar");
    const what = [`ping a ${p.ip}`, p.port ? `una pregunta SIP (OPTIONS) al puerto ${p.port}` : ""].filter(Boolean).join(" y ");
    const d = h("div.dialog.tz-probe", { role: "dialog", "aria-label": `Comprobar ${p.ip}` },
      h("h2", null, `Comprobar ${p.ip}`),
      h("p", null, `Se entra por SSH y se manda ${what}${p.bytes ? `, primero en pequeño y luego con ${p.bytes + 28} bytes, como el mensaje que no llegó` : ""}. No instala ni cambia nada, y no hace sonar el teléfono.`),
      h("label.field-label", null, "Desde", pick), note, more, err,
      h("div.buttons", null, h("span.grow"), cancel, go));
    go.addEventListener("click", async () => {
      const c = chosen();
      if (!c) return;
      go.disabled = pick.disabled = true;
      go.textContent = "Comprobando…";
      err.textContent = "";
      try {
        if (!(await app.remote.ensureConnected(c.id))) throw new Error("No se ha podido conectar por SSH");
        if (gone) return;
        const result = await api.traceProbe(c.id, p);
        if (!gone) end({ result, name: displayName(c.name), other: c.host !== p.from });
      } catch (e) {
        err.textContent = errMsg(e);
        go.textContent = "Comprobar";
        go.disabled = pick.disabled = false;
      }
    });
    const close = modal(d, () => end(null));
    paint();
  });
}
