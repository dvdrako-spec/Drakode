// 2.4: la máquina virtual como puente («Mi MV»). La VPN del cliente se conecta
// en ella, y desde este PC Drakode entra por SSH y llega al cliente a través de
// su VPN: SSH, escritorio remoto y web, sin ver el escritorio de la máquina.
import { api, Conn, emptyConn } from "./api";
import { app } from "./app";
import { saveToVault } from "./access";
import { account } from "./bwkey";
import { writeClip } from "./clip";
import { hostPort } from "./connparse";
import { displayName } from "./names";
import { bridges, clientHop, clientName, setBridge, setClientHop, whyNot } from "./route";
import { confirm, modal, toast } from "./ui";
import { errCode, errMsg, h } from "./util";

const USER = "drakode";

/** `client`: el que se marca de entrada. */
export async function openBridge(client = "") {
  const cur: Conn | undefined = bridges()[0];
  const clients = [...new Set(app.remote.conns.map(clientName).filter(Boolean))].sort((a, b) => a.localeCompare(b, "es"));
  const addr = h("input.input", { value: cur ? `${cur.host}${cur.port === 22 ? "" : ":" + cur.port}` : "", placeholder: "192.168.1.50", spellcheck: false, "aria-label": "IP de la máquina virtual" }) as HTMLInputElement;
  const pass = h("input.input", { type: "password", autocomplete: "off", "aria-label": "Contraseña del puente" }) as HTMLInputElement;
  const say = h("p.br-say", { role: "status" });
  const boxes = clients.map((c) => h("input", { type: "checkbox", value: c, checked: c === client || (!!cur && clientHop(c) === cur.id) }) as HTMLInputElement);
  let tested = "";

  const make = (): Conn | null => {
    const at = hostPort(addr.value.trim());
    if (!at) {
      say.className = "br-say err";
      say.textContent = "Escribe la IP de la máquina virtual.";
      addr.focus();
      return null;
    }
    return { ...(cur || { ...emptyConn(), name: "Mi MV" }), host: at.host, port: at.port || 22, user: USER, personal: true, protocol: "ssh", auth: "password", jump: "" };
  };
  const test = async (): Promise<boolean> => {
    const conn = make();
    if (!conn) return false;
    say.className = "br-say";
    say.textContent = "Probando…";
    let accept: string | undefined;
    for (let i = 0; i < 4; i++) {
      try {
        await api.sftpTest(conn, pass.value || undefined, accept);
        say.className = "br-say ok";
        say.textContent = "Funciona. Ya puedes pasar por esta máquina.";
        tested = addr.value.trim() + pass.value;
        return true;
      } catch (e) {
        const code = errCode(e);
        say.className = "br-say err";
        if (code === "hostkey_unknown" || code === "hostkey_changed") {
          const [fp, old] = errMsg(e).split("|");
          if (!(await app.remote.askHostKey(conn, fp, code === "hostkey_changed" ? old : undefined))) {
            say.textContent = "No se ha aceptado la huella de la máquina.";
            return false;
          }
          accept = fp;
          continue;
        }
        say.textContent = code === "auth_failed" ? "La máquina responde, pero la contraseña no es la que pusiste al prepararla."
          : code === "need_secret" ? "Escribe la contraseña que pusiste al prepararla."
          : `La máquina no responde en ${conn.host}. Comprueba que está encendida, que la IP es la suya y que has pegado el texto en ella. (${errMsg(e)})`;
        return false;
      }
    }
    return false;
  };
  const save = async (btn: HTMLButtonElement) => {
    btn.disabled = true;
    try {
      if (tested !== addr.value.trim() + pass.value && !(await test())) return;
      const conn = make();
      if (!conn) return;
      const saved = await api.connSave(conn);
      await app.remote.reloadConns();
      await setBridge(saved.id, true);
      for (const b of boxes) {
        const on = clientHop(b.value) === saved.id;
        if (b.checked !== on) await setClientHop(b.value, b.checked ? saved.id : "");
      }
      const typed = pass.value;
      close();
      if (typed) {
        if ((await account()).writable) await saveToVault(saved.id, true, typed);
        await app.remote.disconnect(saved.id);
        await app.remote.connect(saved.id, typed);
      }
      const n = boxes.filter((b) => b.checked).length;
      toast(n ? `${n === 1 ? "Un cliente pasa" : `${n} clientes pasan`} ahora por ${displayName(saved.name)}. Conecta su VPN en ella antes de entrar.` : "Máquina virtual guardada", "info", 7000);
    } catch (e) {
      say.className = "br-say err";
      say.textContent = errMsg(e);
    } finally {
      btn.disabled = false;
    }
  };
  const copy = async () => {
    try {
      const ok = await writeClip(await api.bridgeScript());
      toast(ok ? "Copiado. Pégalo en PowerShell como administrador, dentro de la máquina virtual." : "No se pudo copiar", ok ? "info" : "error", 6000);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const saveBtn = h("button.btn.primary", { type: "submit" }, "Guardar") as HTMLButtonElement;
  const step = (n: string, title: string, ...body: (HTMLElement | null)[]) => h("section.br-step", null, h("h3", null, h("span", null, n), title), ...body);
  const d = h("form.dialog.bridge", { "aria-label": "Mi máquina virtual", onsubmit: (e: Event) => { e.preventDefault(); save(saveBtn); } },
    h("h2", null, "Mi máquina virtual"),
    h("p", null, "Conectas la VPN del cliente en la máquina virtual y trabajas desde aquí: SSH, escritorio remoto y web pasan por ella."),
    step("1", cur ? "Prepararla otra vez (solo si la cambias)" : "Prepárala una sola vez",
      h("p", null, "Sin la VPN puesta, abre en ella PowerShell como administrador y pega este texto. Activa el SSH de Windows con un usuario que solo sirve para pasar por ahí, y te pide que inventes una contraseña."),
      h("button.btn", { type: "button", onclick: copy }, "Copiar el texto")),
    step("2", "Dónde está",
      h("div.br-row", null, h("label", null, "IP de la máquina", addr), h("label", null, cur ? "Contraseña (vacía: la de antes)" : "La contraseña que inventaste", pass), h("button.btn", { type: "button", onclick: test }, "Probar")),
      say),
    step("3", "Qué clientes pasan por ella",
      clients.length ? h("div.br-clients", null, ...clients.map((c, i) => h("label", null, boxes[i], displayName(c)))) : h("p", null, "Aún no hay clientes en el árbol.")),
    h("div.buttons", null,
      cur ? h("button.btn.ghost", { type: "button", onclick: async () => {
        if (!(await confirm("¿Dejar de usar esta máquina?", "Sus clientes volverán a ir directos. En la máquina se quita con: Prepare-Bridge -Remove (después de pegar el mismo texto).", "Quitar", true))) return;
        await setBridge(cur.id, false);
        await app.remote.disconnect(cur.id);
        await api.connDelete(cur.id).catch((e) => toast(errMsg(e), "error"));
        await app.remote.reloadConns();
        app.sidebar.connsChanged();
        close();
      } }, "Quitar") : null,
      h("span.grow"), h("button.btn", { type: "button", onclick: () => close() }, "Cancelar"), saveBtn));
  const close = modal(d, () => close());
  if (cur) {
    const e = app.remote.lastError.get(cur.id);
    if (app.remote.connected.has(cur.id)) {
      say.className = "br-say ok";
      say.textContent = "Conectada.";
    } else if (e) {
      say.className = "br-say err";
      say.textContent = whyNot(cur, e.code, e.msg);
    }
  } else setTimeout(() => (d.querySelector("button.btn") as HTMLElement)?.focus(), 0);
}
