// 2.1: panel de túneles de una conexión (desde el clic derecho de la pestaña
// SSH o Ctrl K). Los guardados en la conexión siguen abriéndose solos al
// conectar; aquí se encienden y apagan con un clic y se añaden a mano, con la
// opción de guardarlos en la conexión.
import { api, Conn, Tunnel, TunnelState } from "./api";
import { app } from "./app";
import { I } from "./icons";
import { clear, errMsg, h } from "./util";
import { iconButton, modal, toast } from "./ui";

const keyOf = (t: Tunnel) => `${t.kind}|${t.bindPort}|${t.host}|${t.port}`;

function describe(t: Tunnel): string {
  const name = t.label?.trim() ? `${t.label.trim()} · ` : "";
  if (t.kind === "socks") return `${name}SOCKS en 127.0.0.1:${t.bindPort || "auto"}`;
  if (t.kind === "remote") return `${name}Servidor:${t.bindPort} → ${t.host}:${t.port}`;
  return `${name}127.0.0.1:${t.bindPort || "auto"} → ${t.host}:${t.port}`;
}

export async function openTunnels(conn: Conn) {
  let states: TunnelState[] = [];
  const manual: Tunnel[] = [];
  const list = h("div.tp-list");
  const d = h("div.dialog.inspector.tunnels-panel");

  const refresh = async () => {
    states = await api.tunnelStates(conn.id).catch(() => []);
    // Los abiertos a mano antes de volver a abrir este panel también se enseñan.
    const known = new Set([...(conn.tunnels || []), ...manual].map(keyOf));
    for (const s of states) {
      const m = /^(local|remote|socks)\|(\d+)\|(.*)\|(\d+)$/.exec(s.key);
      if (m && s.ok && !known.has(s.key)) manual.push({ kind: m[1] as Tunnel["kind"], bindPort: Number(m[2]), host: m[3], port: Number(m[4]), label: "" });
    }
    render();
  };

  const row = (t: Tunnel, saved: boolean) => {
    const st = states.find((s) => s.key === keyOf(t));
    const on = !!st?.ok;
    const sw = h("input", { type: "checkbox", checked: on, "aria-label": "Encender o apagar" }) as HTMLInputElement;
    sw.onchange = async () => {
      sw.disabled = true;
      try {
        if (sw.checked) {
          const r = await api.tunnelStart(conn.id, t);
          if (!r.ok) toast(r.error, "error");
          else toast(`Túnel abierto en el puerto ${r.port}`, "info", 3000);
        } else await api.tunnelStop(conn.id, keyOf(t));
      } catch (e) {
        toast(errMsg(e), "error");
      }
      await refresh();
    };
    const status = st ? (st.ok ? `Abierto · puerto ${st.port}` : `Caído · ${st.error}`) : "Apagado";
    const actions: HTMLElement[] = [];
    if (!saved) actions.push(h("button.btn.small.ghost", { type: "button", title: "Guardarlo en la conexión: se abrirá solo al conectar", onclick: () => saveTunnel(t) }, "Guardar"));
    return h(`div.tp-row${on ? ".on" : st && !st.ok ? ".bad" : ""}`, null,
      h("span.tp-dot"),
      h("div.tp-text", null, h("div.tp-name", null, describe(t)), h("div.tp-meta", null, saved ? `${status} · guardado` : `${status} · a mano`)),
      ...actions, sw);
  };

  const saveTunnel = async (t: Tunnel) => {
    try {
      // Sobre la conexión como está ahora, no sobre la copia de cuando se abrió el panel.
      const cur = app.remote.conns.find((c) => c.id === conn.id) || conn;
      conn = await api.connSave({ ...cur, tunnels: [...(cur.tunnels || []), t] });
      manual.splice(manual.indexOf(t), 1);
      await app.remote.reloadConns();
      toast("Guardado en la conexión", "info", 2500);
      render();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };

  const render = () => {
    clear(list);
    const saved = conn.tunnels || [];
    saved.forEach((t) => list.append(row(t, true)));
    manual.forEach((t) => list.append(row(t, false)));
    if (!saved.length && !manual.length) list.append(h("div.side-note", null, "Esta conexión no tiene túneles. Añade uno abajo."));
  };

  // ----- añadir a mano -----
  const kind = h("select.input.small", null,
    h("option", { value: "local" }, "Local (-L)"), h("option", { value: "remote" }, "Remoto (-R)"), h("option", { value: "socks" }, "SOCKS (-D)")) as HTMLSelectElement;
  const bind = h("input.input.small", { type: "number", placeholder: "Puerto aquí (vacío: libre)", min: "0", max: "65535" }) as HTMLInputElement;
  const host = h("input.input.small", { placeholder: "Destino (p. ej. 10.1.1.5)" }) as HTMLInputElement;
  const port = h("input.input.small", { type: "number", placeholder: "Puerto destino", min: "1", max: "65535" }) as HTMLInputElement;
  const label = h("input.input.small", { placeholder: "Nombre (opcional)" }) as HTMLInputElement;
  const syncKind = () => { host.style.display = port.style.display = kind.value === "socks" ? "none" : ""; };
  kind.onchange = syncKind;
  const add = h("button.btn.primary.small", { type: "button", onclick: async () => {
    const t: Tunnel = { kind: kind.value as Tunnel["kind"], bindPort: parseInt(bind.value, 10) || 0, host: host.value.trim(), port: parseInt(port.value, 10) || 0, label: label.value.trim() };
    if (t.kind !== "socks" && (!t.host || !t.port)) return toast("Falta el destino y su puerto", "error");
    if (t.kind === "remote" && !t.bindPort) return toast("Un túnel remoto necesita el puerto del servidor", "error");
    manual.push(t);
    try {
      const r = await api.tunnelStart(conn.id, t);
      if (!r.ok) toast(r.error, "error");
    } catch (e) {
      toast(errMsg(e), "error");
    }
    bind.value = host.value = port.value = label.value = "";
    await refresh();
  } }, "Abrir");

  const close = modal(d, () => close(), { side: true });
  d.append(
    h("div.insp-head", null, h("span.insp-title", null, `Túneles · ${conn.name}`), iconButton(I.x, "Cerrar", "Esc", () => close(), "icon-btn")),
    h("p.desc", null, "Los guardados se abren solos al conectar. Aquí puedes encenderlos y apagarlos, o abrir uno a mano."),
    list,
    h("div.tp-add", null, h("div.tp-add-title", null, "Abrir un túnel a mano"), h("div.tp-add-row", null, kind, bind), h("div.tp-add-row", null, host, port), label, h("div", null, add)),
  );
  syncKind();
  render();
  refresh();
}
