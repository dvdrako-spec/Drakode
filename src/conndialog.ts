// Diálogo de conexión (1.2): SSH, Escritorio remoto, Web y Credenciales;
// túneles, bastión, «pasar por el SSH del cliente» y generar clave.
import { writeClip } from "./clip";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api, BwEntry, Conn, connLegacy, normConn, Protocol, Tunnel } from "./api";
import { app } from "./app";
import { I } from "./icons";
import { settings } from "./settings";
import { bwState, unlock } from "./bwkey";
import { pickEntry, vaultEntries, vaultProblem } from "./connedit";
import { isBwName, parsePasted } from "./connparse";
import { forgetAccess, saveToVault } from "./access";
import { clientHop, hopConn } from "./route";
import { badTunnel, withPorts } from "./tunnelspanel";
import { norm } from "./connsearch";
import { confirm, iconButton, modal, prompt, toast } from "./ui";
import { basename, clear, errCode, errMsg, h, joinLocal, svg } from "./util";

export const KIND_LABEL: Record<Conn["kind"], string> = { generic: "Servidor genérico", mxone: "Mitel MX-ONE", micollab: "Mitel MiCollab", micc: "Mitel MiContact Center" };
export const PROTO_LABEL: Record<Protocol, string> = { ssh: "SSH", rdp: "Escritorio remoto", web: "Web", sql: "SQL", cred: "Credencial" };

/** Carpetas existentes del árbol («CLIENTE», «CLIENTE/MX-ONE»…). */
export function folderPaths(conns: Conn[]): string[] {
  const set = new Set<string>();
  for (const c of conns) {
    const parts = (c.group || "").split("/").map((x) => x.trim()).filter(Boolean);
    for (let i = 1; i <= parts.length; i++) set.add(parts.slice(0, i).join("/"));
  }
  return [...set].sort((a, b) => a.localeCompare(b, "es"));
}

export function editConnectionDialog(existing?: Conn, preset?: Partial<Conn>): Promise<Conn | null> {
  const rv = app.remote;
  // En el modo demo la lista enseña datos ficticios: guardarlos pisaría los de verdad.
  if (existing && settings.demoMode) {
    toast("En el modo demo no se pueden editar conexiones (los datos que ves son ficticios). Quítalo en Ajustes.");
    return Promise.resolve(null);
  }
  const c: Conn = existing ? normConn({ ...existing }) : normConn({ ...preset });
  if (!existing && c.protocol === "rdp" && !preset?.port) c.port = 3389;
  return new Promise((resolve) => {
    let done = false;
    const fin = (v: Conn | null) => {
      if (done) return;
      done = true;
      close();
      resolve(v);
    };
    const inp = (value: string | number, mono = false, type = "text", ph = "") =>
      h(`input.input${mono ? ".mono" : ""}`, { value: String(value), type, spellcheck: false, placeholder: ph }) as HTMLInputElement;
    const field = (label: string | HTMLElement, el: HTMLElement, width?: string) =>
      h("label.field-label", { style: width ? { width, flex: "none" } : { flexGrow: "1", minWidth: "0" } }, label, el);
    const row = (...els: HTMLElement[]) => h("div.frow2", null, ...els);

    let proto: Protocol = c.protocol;
    const name = inp(c.name);
    const group = inp(c.group || "", false, "text", "Cliente o Cliente/Sede");
    group.setAttribute("list", "drakode-groups");
    const groupList = h("datalist", { id: "drakode-groups" }, ...folderPaths(rv.conns).map((g) => h("option", { value: g })));
    const host = inp(c.host, true);
    const port = inp(c.port, false, "number");
    const user = inp(c.user);
    const keyPath = inp(c.keyPath, true);
    const secret = inp("", false, "password", "Solo para probar o conectar ahora; no se guarda");
    const remoteDir = inp(c.remoteDir, true);
    const url = inp(c.url, true, "text", "https://10.0.0.5:8443");
    const notes = h("textarea.input", { rows: 2, spellcheck: false, style: { height: "auto", padding: "8px 10px" }, placeholder: "Sin contraseñas: para eso, tu gestor" }) as HTMLTextAreaElement;
    notes.value = c.notes || "";
    const cmds = h("textarea.input.mono", { rows: 3, spellcheck: false, style: { height: "auto", padding: "8px 10px" } }) as HTMLTextAreaElement;
    cmds.value = (c.commands || []).join("\n");
    cmds.placeholder = "Uno por línea, p. ej.:\nstatus -system\nalarm";
    const kind = h("select.input", null, ...Object.entries(KIND_LABEL).map(([k, v]) => h("option", { value: k, selected: k === c.kind }, v))) as HTMLSelectElement;
    // Usuario por defecto según el tipo de equipo (se rellena solo si está vacío).
    const fillUser = () => {
      const u = settings.userByKind?.[kind.value];
      if (u && !user.value.trim()) user.value = u;
    };
    kind.addEventListener("change", fillUser);
    if (!existing) fillUser();

    // Algoritmos SSH antiguos (SHA1/CBC): solo si se marca. Las conexiones
    // nuevas empiezan sin marcar; las guardadas con la 1.2 conservan lo que
    // usaban (las MX-ONE, marcadas).
    const legacy = h("input", { type: "checkbox", checked: existing ? connLegacy(c) : !!c.legacyAlgorithms, style: { width: "16px", height: "16px", accentColor: "var(--accent)", margin: "0" } }) as HTMLInputElement;
    const legacyRow = h("label", { style: { display: "flex", gap: "8px", alignItems: "center", cursor: "pointer" }, "data-tip": "Para equipos viejos (p. ej. MX-ONE antiguas) que solo tienen SHA1 o CBC. Son menos seguros: márcalo solo si no conecta sin ello." },
      legacy, h("span", null, "Servidor antiguo (permite algoritmos SHA1 y CBC)"));

    // Equipo en producción: la terminal confirma los comandos peligrosos.
    const prod = h("input", { type: "checkbox", checked: !!c.production, style: { width: "16px", height: "16px", accentColor: "var(--danger)", margin: "0" } }) as HTMLInputElement;
    const prodRow = h("label", { style: { display: "flex", gap: "8px", alignItems: "center", cursor: "pointer" }, "data-tip": "La terminal pide confirmación antes de reboot, rm, kill… (la lista está en Ajustes › Conexiones) y la pestaña se ve en rojo." },
      prod, h("span", null, "Equipo en producción (confirmar antes de comandos peligrosos)"));

    const sshConns = rv.conns.filter((x) => x.protocol === "ssh" && !x.elevated && x.id !== c.id);
    const connSelect = (value: string, none: string) =>
      h("select.input", null, h("option", { value: "" }, none), ...sshConns.map((x) => h("option", { value: x.id, selected: x.id === value }, `${x.name} · ${x.host}`))) as HTMLSelectElement;
    const jump = connSelect(c.jump, "Directo");
    // 1.7: keepalive propio de esta conexión (vacío = el de Ajustes).
    const ka = h("select.input", null,
      ...([["", `Como en Ajustes (${settings.keepAlive ? `cada ${settings.keepAlive} s` : "no"})`], ["0", "No mandar"], ["10", "Cada 10 s"], ["15", "Cada 15 s"], ["30", "Cada 30 s"], ["60", "Cada minuto"], ["120", "Cada 2 minutos"], ["300", "Cada 5 minutos"]] as [string, string][])
        .map(([v, l]) => h("option", { value: v, selected: v === (c.keepAlive === undefined || c.keepAlive === null ? "" : String(c.keepAlive)) }, l))) as HTMLSelectElement;
    const via = connSelect(c.via, "Directo (sin túnel)");

    // ----- autenticación -----
    let auth = c.auth;
    let ready = false;
    const authPw = h("button", { type: "button", role: "radio" }, "Contraseña");
    const authKey = h("button", { type: "button", role: "radio" }, "Clave SSH");
    const authAgent = h("button", { type: "button", role: "radio", "data-tip": "Usa las claves del agente de OpenSSH de Windows (ssh-add) o de Pageant, sin escribir nada" }, "Agente SSH");
    const agentInfo = h("div.side-note", { style: { padding: "0" } });
    const fwd = h("input", { type: "checkbox", checked: !!c.agentForward, style: { width: "16px", height: "16px", accentColor: "var(--accent)", margin: "0" } }) as HTMLInputElement;
    const fwdRow = h("label", { style: { display: "flex", gap: "8px", alignItems: "center", cursor: "pointer" }, "data-tip": "Como ssh -A: desde este servidor puedes saltar a otros con tus claves sin copiarlas allí. Márcalo solo en equipos de confianza." },
      fwd, h("span", null, "Reenviar el agente SSH (ssh -A)"));
    const keyRow = h("div", { style: { display: "flex", gap: "8px", alignItems: "flex-end" } },
      field("Archivo de clave", keyPath),
      h("button.btn", { type: "button", onclick: async () => {
        const home = await api.homeDir();
        const p = await openDialog({ title: "Clave privada", defaultPath: joinLocal(home, ".ssh") });
        if (typeof p === "string") keyPath.value = p;
      } }, "Examinar…"),
      h("button.btn", { type: "button", "data-tip": "Crea una clave Ed25519 nueva", onclick: async () => {
        const made = await generateKey(name.value.trim() || host.value.trim());
        if (made) keyPath.value = made;
      } }, "Generar…"),
    );
    const secretLabel = h("span");
    const syncAuth = () => {
      authPw.setAttribute("aria-checked", String(auth === "password"));
      authKey.setAttribute("aria-checked", String(auth === "key"));
      authAgent.setAttribute("aria-checked", String(auth === "agent"));
      keyRow.style.display = auth === "key" ? "flex" : "none";
      agentInfo.hidden = auth !== "agent";
      if (auth === "agent") {
        agentInfo.textContent = "Buscando el agente…";
        api.sshAgentKeys().then((k) => (agentInfo.textContent = k.length ? `Claves en el agente: ${k.join(" · ")}` : "El agente no tiene claves: añádelas con ssh-add."))
          .catch((e) => (agentInfo.textContent = errMsg(e)));
      }
      secretLabel.textContent = auth === "key" ? "Frase de paso de la clave (si tiene)" : "Contraseña";
      if (ready) renderLink();
    };
    authPw.onclick = () => { auth = "password"; syncAuth(); };
    authKey.onclick = () => { auth = "key"; syncAuth(); };
    authAgent.onclick = () => { auth = "agent"; syncAuth(); };

    // Cadena de saltos (1.5): se ve por dónde pasa (A → B → C → este).
    const chainInfo = h("div.side-note", { style: { padding: "0" } });
    const syncChain = () => {
      const names: string[] = [];
      const seen = new Set<string>([c.id]);
      let j = jump.value;
      while (j && names.length < 10) {
        if (seen.has(j)) {
          names.push("⚠ vuelve a empezar (bucle)");
          break;
        }
        seen.add(j);
        const x = rv.conns.find((k) => k.id === j);
        if (!x) break;
        names.unshift(x.name);
        j = x.jump;
      }
      chainInfo.textContent = names.length ? `Ruta: ${names.join(" → ")} → ${name.value.trim() || "este equipo"}. Al conectar se abren todos solos, en orden, y este va DENTRO de esa sesión SSH (sin abrir otra conexión): es la vía más rápida y, si se cae, se reconecta todo junto.` : "";
    };
    jump.addEventListener("change", syncChain);

    // ----- túneles -----
    const tunnels: Tunnel[] = (c.tunnels || []).map((t) => ({ ...t }));
    const tunList = h("div.tun-list");
    const renderTunnels = () => {
      clear(tunList);
      tunnels.forEach((t, i) => {
        const kindSel = h("select.input.small", null,
          ...([["local", "Local (-L)"], ["remote", "Remoto (-R)"], ["socks", "SOCKS (-D)"]] as const).map(([k, l]) => h("option", { value: k, selected: t.kind === k }, l))) as HTMLSelectElement;
        const bind = inp(t.bindPort || "", true, "number", "Puerto");
        const th = inp(t.host, true, "text", t.kind === "remote" ? "Equipo de aquí" : "Destino");
        const tp = inp(t.port || "", true, "number", "Puerto");
        const sync = () => {
          t.kind = kindSel.value as Tunnel["kind"];
          t.bindPort = parseInt(bind.value, 10) || 0;
          t.host = th.value.trim();
          t.port = parseInt(tp.value, 10) || 0;
          th.style.visibility = tp.style.visibility = t.kind === "socks" ? "hidden" : "";
          th.placeholder = t.kind === "remote" ? "Equipo de aquí" : "Destino";
        };
        [kindSel, bind, th, tp].forEach((x) => x.addEventListener("input", sync));
        kindSel.addEventListener("change", sync);
        sync();
        tunList.appendChild(h("div.tun-row", null, kindSel, bind, h("span.tun-arrow", null, "→"), th, tp,
          iconButton(I.x, "Quitar el túnel", null, () => { tunnels.splice(i, 1); renderTunnels(); }, "icon-btn")));
      });
      if (!tunnels.length) tunList.appendChild(h("div.side-note", { style: { padding: "0" } }, "Sin túneles. Se abren al conectar y se cierran al desconectar."));
    };
    renderTunnels();
    const addTunnel = h("button.btn.small", { type: "button", onclick: () => { tunnels.push({ kind: "local", bindPort: 0, host: "127.0.0.1", port: 0, label: "" }); renderTunnels(); } }, "Añadir túnel");

    // ----- 2.3: contraseña desde Bitwarden -----
    let ref = c.secretSource === "bitwarden" ? c.secretRef || "" : "";
    // Una copia de «Equipo» sigue usando la bóveda de la empresa hasta que se elija otra entrada.
    let vault = ref ? c.vault || "" : "";
    let refName = "";
    const link = h("div.bw-link");
    const setLink = (e: BwEntry | null) => {
      ref = e?.id || "";
      vault = "";
      refName = e?.name || "";
      if (e) {
        if (!user.value.trim() || user.dataset.auto) {
          user.value = e.user;
          user.dataset.auto = "1";
        }
        if (e.host && !host.value.trim()) host.value = e.host;
        if (e.port && e.host === host.value) port.value = String(e.port);
        if (e.url && !url.value.trim() && proto === "web") url.value = e.url;
      }
      renderLink();
      syncVault();
      checkPort();
      // En el inspector cada cambio se guarda solo.
      if (existing) d.dispatchEvent(new Event("change"));
    };
    const choose = async () => {
      const e = await pickEntry([group.value.split("/")[0], name.value].join(" ").trim() || host.value.trim());
      if (e) setLink(e);
    };
    const renderLink = () => {
      clear(link);
      secretField.hidden = !!ref || proto !== "ssh" || auth === "agent";
      if (proto === "cred" || (proto === "ssh" && auth !== "password")) return;
      const small = (label: string, fn: () => void) => h("button.btn.small", { type: "button", onclick: fn }, label);
      if (ref) link.append(h("span.fstate.ok", null, vault ? "Contraseña de la empresa" : "Contraseña de Bitwarden"), h("span.bw-name", { title: refName }, refName), small("Cambiar…", choose), small("Quitar", () => setLink(null)));
      else link.append(h("span.muted", null, proto === "ssh" ? "O que la ponga Bitwarden:" : "La contraseña se pide al conectar, o la pone Bitwarden:"), small("Elegir entrada…", choose));
    };
    if (ref && bwState(!!vault).unlocked) vaultEntries(!!vault).then((l) => {
      const e = l.find((x) => x.id === ref);
      if (e && existing) {
        refName = e.name;
        renderLink();
      } else if (e) setLink(e);
    }).catch(() => {});

    // ----- 2.3: ¿el cliente ya existe? -----
    const groupState = h("span.fstate");
    /** La carpeta que ya hay con ese nombre (sin mirar mayúsculas, tildes ni espacios). */
    const sameFolder = (path: string) => {
      const flat = (x: string) => norm(x).replace(/\s+/g, " ").replace(/\s*\/\s*/g, "/").trim();
      return folderPaths(rv.conns.filter((x) => !x.shared)).find((g) => flat(g) === flat(path));
    };
    const syncGroup = () => {
      const g = group.value.trim();
      const top = g.split("/")[0].trim();
      groupState.textContent = !g ? "" : sameFolder(g) || sameFolder(top) ? "ya existe" : "cliente nuevo";
      groupState.className = `fstate${groupState.textContent === "ya existe" ? ".ok" : ""}`.replace(".", " ");
    };
    group.addEventListener("input", syncGroup);
    group.addEventListener("change", () => {
      const g = sameFolder(group.value);
      if (g) group.value = g;
      syncGroup();
    });

    // ----- 2.3: ¿responde el puerto? (solo mira si está abierto) -----
    const portState = h("span.fstate");
    let portTimer = 0;
    let portSeq = 0;
    const checkPort = () => {
      clearTimeout(portTimer);
      const seq = ++portSeq;
      portState.textContent = "";
      const target = host.value.trim();
      const n = parseInt(port.value, 10);
      // Por túnel o bastión no se llega directamente: no se puede saber desde aquí.
      if (existing || !target || !n || (proto !== "ssh" && proto !== "rdp") || (proto === "ssh" ? jump.value : via.value) || clientHop(group.value.split("/")[0])) return;
      if (!/^(\d{1,3}\.){3}\d{1,3}$|[a-z]/i.test(target)) return;
      portTimer = window.setTimeout(async () => {
        portState.className = "fstate";
        portState.textContent = "comprobando…";
        const r = await api.testProbe(target, n).catch(() => null);
        if (seq !== portSeq || done) return;
        portState.className = `fstate ${r?.ok ? "ok" : "warn"}`;
        portState.textContent = r?.ok ? `responde en ${n}` : `no responde en ${n}: ¿VPN o IP?`;
      }, 700);
    };
    for (const x of [host, port]) x.addEventListener("input", checkPort);
    for (const x of [jump, via]) x.addEventListener("change", checkPort);
    user.addEventListener("input", () => delete user.dataset.auto);

    // ----- 2.3: un solo campo para pegar -----
    const smart = inp("", true, "text", "Pega la IP, usuario@ip, una web o la entrada de Bitwarden");
    smart.classList.add("smart");
    smart.setAttribute("aria-label", "Pegar los datos de la conexión");
    const smartMsg = h("div.smart-msg");
    let smartSeq = 0;
    const readSmart = async (text: string) => {
      const seq = ++smartSeq;
      clear(smartMsg);
      const t = text.trim();
      if (!t) return;
      if (isBwName(t)) {
        const r = await api.bwParseName(t).catch(() => null);
        if (seq !== smartSeq || done || !r?.item) return;
        const it = r.item;
        const path = [it.client, it.site].filter(Boolean).join("/");
        group.value = sameFolder(path) || [sameFolder(it.client) || it.client, it.site].filter(Boolean).join("/");
        name.value = it.device;
        user.value = it.user;
        user.dataset.auto = "1";
        if (it.kind) proto = it.kind;
        syncGroup();
        syncProto();
        const entry = async () => {
          const flat = (x: string) => norm(x).replace(/\s+/g, " ").trim();
          let list: BwEntry[] = [];
          try {
            list = await vaultEntries();
          } catch (err) {
            if (seq !== smartSeq || done) return;
            clear(smartMsg);
            smartMsg.append(vaultProblem(err, entry));
            return;
          }
          if (seq !== smartSeq || done) return;
          const e = list.find((x) => flat(x.name) === flat(t));
          clear(smartMsg);
          if (e) setLink(e);
          smartMsg.append(e ? h("span.fstate.ok", null, `Encontrada en Bitwarden${e.host ? "" : ", pero sin IP: escríbela abajo"}`) : h("span.fstate.warn", null, "No encuentro esa entrada en Bitwarden: revisa la IP y elige la entrada a mano"));
        };
        if (bwState().unlocked) {
          smartMsg.append(h("span.muted", null, "Buscando la entrada en Bitwarden…"));
          await entry();
        } else {
          smartMsg.append(h("span.muted", null, "Desbloquea Bitwarden y traigo la IP y la contraseña. "), h("button.btn.small", { type: "button", onclick: async () => { if (await unlock()) await entry(); } }, "Desbloquear…"));
        }
        return;
      }
      const p = parsePasted(t);
      if (!p) return;
      if (p.protocol) proto = p.protocol;
      if (p.host) host.value = p.host;
      if (p.url) url.value = p.url;
      if (p.port) port.value = String(p.port);
      if (p.user) {
        user.value = p.user;
        delete user.dataset.auto;
      }
      syncProto();
      checkPort();
      // Con la IP y la bóveda abierta: si solo hay una entrada de ese equipo, se propone.
      if (!ref && p.host && bwState().unlocked) {
        const list = await vaultEntries().catch(() => [] as BwEntry[]);
        if (seq !== smartSeq || done || ref) return;
        const same = list.filter((e) => e.host === p.host);
        if (same.length === 1) smartMsg.append(h("span.muted", null, `En Bitwarden: ${same[0].name} `), h("button.btn.small", { type: "button", onclick: () => {
          clear(smartMsg);
          setLink(same[0]);
          if (!name.value.trim() || !group.value.trim()) fromName(same[0].name);
        } }, "Usarla"));
      }
    };
    /** Cliente y equipo a partir del nombre de la entrada, solo en lo que esté vacío. */
    const fromName = async (n: string) => {
      const r = await api.bwParseName(n).catch(() => null);
      if (!r?.item || done) return;
      if (!name.value.trim()) name.value = r.item.device;
      if (!group.value.trim()) {
        const path = [r.item.client, r.item.site].filter(Boolean).join("/");
        group.value = sameFolder(path) || path;
        syncGroup();
      }
    };
    let smartTimer = 0;
    smart.addEventListener("input", () => {
      clearTimeout(smartTimer);
      smartTimer = window.setTimeout(() => readSmart(smart.value), 250);
    });
    // Varias líneas pegadas («IP: … Usuario: …»): un campo de una línea las juntaría.
    smart.addEventListener("paste", (e) => {
      const t = e.clipboardData?.getData("text") || "";
      if (!t.includes("\n")) return;
      e.preventDefault();
      const p = parsePasted(t);
      smart.value = p ? p.url || `${p.user ? p.user + "@" : ""}${p.host}${p.port ? ":" + p.port : ""}` : "";
      readSmart(t);
    });

    // ----- tipo de conexión -----
    const protoBtns = (Object.keys(PROTO_LABEL) as Protocol[]).map((p) => h("button", { type: "button", role: "radio", onclick: () => { proto = p; syncProto(); } }, PROTO_LABEL[p]));
    const secretField = field(secretLabel, secret);
    const sshOnly = h("div.fsec", null,
      h("div.field-label", null, h("span", null, "Autenticación"),
        h("div.segmented.full", { role: "radiogroup", "aria-label": "Autenticación" }, authPw, authKey, authAgent)),
      keyRow,
      agentInfo,
      row(field("Carpeta remota inicial", remoteDir), field("Tipo de equipo", kind, "190px")),
      legacyRow,
      prodRow,
      field("Pasar por el SSH de (bastión o el SSH del cliente)", jump),
      chainInfo,
      fwdRow,
      h("div.field-label", null, h("span", null, "Túneles"), tunList, h("div", null, addTunnel)),
      field("Comandos guardados para la terminal", cmds),
      field("Mantener viva la sesión (keepalive)", ka, "260px"),
    );
    syncAuth();
    syncChain();
    syncGroup();
    const viaRow = field("Pasar por el SSH del cliente (túnel automático)", via);
    const urlLabel = h("span", null, "Dirección");
    const urlRow = field(urlLabel, url);
    const hostRow = row(field(h("span", null, "IP o nombre del equipo ", portState), host), field("Puerto", port, "90px"));
    const userRow = field("Usuario", user);
    // La web de gestión de un equipo SSH es de lo avanzado; en las web es LA dirección.
    const moreUrl = h("div");
    const note = h("div.side-note", { style: { padding: "0" } });
    const syncProto = () => {
      protoBtns.forEach((b, i) => b.setAttribute("aria-checked", String((Object.keys(PROTO_LABEL) as Protocol[])[i] === proto)));
      sshOnly.style.display = proto === "ssh" ? "" : "none";
      hostRow.style.display = proto === "ssh" || proto === "rdp" || proto === "sql" ? "" : "none";
      urlRow.style.display = proto === "web" || proto === "ssh" ? "" : "none";
      urlLabel.textContent = proto === "ssh" ? "Web del equipo (opcional: se abre por el túnel de esta conexión)" : "Dirección";
      url.placeholder = proto === "ssh" ? "https://127.0.0.1:443 o la del SBC, p. ej. https://10.0.0.5" : "https://10.0.0.5:8443";
      if (proto === "ssh") moreUrl.append(urlRow);
      else userRow.before(urlRow);
      syncVault();
      viaRow.style.display = proto === "rdp" || proto === "web" || proto === "sql" ? "" : "none";
      renderLink();
      connectBtn.style.display = existing || proto === "cred" ? "none" : "";
      testBtn.style.display = proto === "ssh" ? "" : "none";
      // El puerto de siempre de cada tipo, si no se ha escrito otro.
      const usual: Partial<Record<Protocol, string>> = { ssh: "22", rdp: "3389", sql: "1433" };
      if (usual[proto] && (!port.value || Object.values(usual).includes(port.value))) port.value = usual[proto]!;
      note.textContent = proto === "ssh"
        ? "La contraseña nunca se guarda en Drakode."
        : proto === "rdp" ? "Se abre en una pestaña de Drakode (o con mstsc, según los ajustes). La contraseña nunca se guarda en Drakode."
        : proto === "web" ? `Se abre en ${settings.webMode === "browser" ? "tu navegador" : "una pestaña de Drakode"}. Si pasa por el SSH del cliente, Drakode abre el túnel y cambia la dirección.`
        : proto === "sql" ? "Consultas de solo lectura a SQL Server: desde aquí no se puede cambiar nada. Usuario de SQL (sa) o de Windows (DOMINIO\\usuario)."
        : "Guarda un usuario y una nota para tenerlos a mano (copiar con clic derecho). Nunca la contraseña.";
      submitBtn.classList.toggle("primary", !!existing || proto === "cred");
    };

    const collect = (base: Conn = c): Conn => ({
      ...base,
      protocol: proto,
      name: name.value.trim() || host.value.trim() || url.value.trim(),
      host: host.value.trim(),
      port: parseInt(port.value, 10) || (proto === "rdp" ? 3389 : proto === "sql" ? 1433 : 22),
      user: user.value.trim(),
      auth,
      keyPath: keyPath.value.trim(),
      remoteDir: remoteDir.value.trim(),
      kind: kind.value as Conn["kind"],
      group: group.value.split("/").map((x) => x.trim()).filter(Boolean).join("/"),
      commands: cmds.value.split("\n").map((x) => x.trim()).filter(Boolean),
      tunnels: tunnels.map((t) => ({ ...t })),
      jump: proto === "ssh" ? jump.value : "",
      via: proto === "rdp" || proto === "web" || proto === "sql" ? via.value : "",
      url: url.value.trim(),
      notes: notes.value,
      legacyAlgorithms: legacy.checked,
      production: proto === "ssh" && prod.checked,
      agentForward: proto === "ssh" && fwd.checked,
      keepAlive: ka.value === "" ? undefined : Number(ka.value),
      secretSource: ref ? "bitwarden" : c.secretSource === "bitwarden" ? "" : c.secretSource,
      secretRef: ref,
      vault,
      // Enlazada (o desenlazada) a mano: no se pierde al volver a cargar el árbol.
      personal: c.personal || ref !== (c.secretSource === "bitwarden" ? c.secretRef || "" : "") || undefined,
    });

    const msg = h("div");
    /** Fallo en lo escrito, o "" si se puede usar. */
    const badPort = (conn: Conn): string => {
      if (proto !== "ssh" && proto !== "rdp" && proto !== "sql") return "";
      return conn.port >= 1 && conn.port <= 65535 ? "" : "El puerto va de 1 a 65535";
    };
    const say = (cls: "ok" | "err", text: string) => msg.replaceChildren(h(`div.${cls}`, null, text));
    const test = async () => {
      const conn = collect();
      const bad = conn.host ? badPort(conn) : "Falta el servidor";
      if (bad) return say("err", bad);
      clear(msg);
      msg.appendChild(h("div.ok", null, "Probando…"));
      const hop = conn.jump || hopConn(conn)?.id;
      if (hop && !(await rv.ensureConnected(hop))) {
        clear(msg);
        msg.appendChild(h("div.err", null, "No se pudo abrir el bastión."));
        return;
      }
      let pw = secret.value || undefined;
      let accept: string | undefined;
      // Como al conectar: pregunta por la huella (nueva o cambiada) y la contraseña.
      for (let i = 0; i < 6; i++) {
        try {
          const home = await api.sftpTest(conn, pw, accept);
          return say("ok", `Conexión correcta. Carpeta de inicio: ${home}`);
        } catch (e) {
          const code = errCode(e);
          if (code === "hostkey_unknown" || code === "hostkey_changed") {
            const [fp, old, other] = errMsg(e).split("|");
            if (!(await rv.askHostKey(conn, fp, old, other))) return say("err", "No se aceptó la huella del servidor.");
            accept = fp;
          } else if (code === "need_secret") {
            const v = await prompt("Probar la conexión", conn.auth === "key" ? "Frase de paso de la clave (no se guarda)" : `Contraseña de ${conn.user ? conn.user + "@" : ""}${conn.host} (no se guarda)`, "", { password: true, okLabel: "Probar" });
            if (!v) return say("err", "Hace falta la contraseña para probar.");
            pw = v;
          } else return say("err", errMsg(e));
        }
      }
      say("err", "No se pudo probar la conexión.");
    };

    const submit = async (andConnect = false) => {
      const conn = collect();
      const needHost = proto === "ssh" || proto === "rdp" || proto === "sql";
      if ((needHost && !conn.host) || (proto === "web" && !conn.url) || !conn.name) {
        clear(msg);
        msg.appendChild(h("div.err", null, proto === "web" ? "Falta la dirección" : needHost ? "Falta el servidor" : "Falta el nombre"));
        return;
      }
      const bad = badPort(conn);
      if (bad) return say("err", bad);
      const badT = conn.tunnels.map(badTunnel).find(Boolean);
      if (badT) return say("err", badT);
      try {
        // 2.4: sin puerto escrito, uno libre que no use nadie.
        conn.tunnels = await withPorts(conn.tunnels);
        // Sin host (web/credencial) el backend lo exige: se usa la URL o el nombre.
        if (!conn.host) conn.host = conn.url || conn.name;
        // 2.0: las creadas a mano (y las que no vienen de Bitwarden) son personales:
        // se conservan al volver a cargar el árbol desde Bitwarden.
        if (!existing || conn.secretSource !== "bitwarden") conn.personal = true;
        const saved = await api.connSave(conn);
        await rv.reloadConns();
        app.sidebar.connsChanged();
        fin(saved);
        // 2.4: también en la cuenta personal de Bitwarden, si está marcado.
        const pw = proto === "ssh" && !ref ? secret.value : !ref ? vaultPw.value : "";
        if (inVault.checked && !vaultRow.hidden && pw) await saveToVault(saved.id, true, pw);
        if (!andConnect) return;
        const typed = proto === "ssh" && !ref ? secret.value : "";
        if (typed && !(await rv.connect(saved.id, typed))) return;
        const now = rv.conns.find((x) => x.id === saved.id) || saved;
        await import("./connections").then((m) => m.openConn(now));
      } catch (e) {
        clear(msg);
        msg.appendChild(h("div.err", null, errMsg(e)));
      }
    };

    // ----- 2.4: guardar también en Bitwarden (solo en la cuenta personal) -----
    const inVault = h("input", { type: "checkbox" }) as HTMLInputElement;
    const vaultPw = inp("", false, "password", "Contraseña del equipo");
    const vaultPwField = field("Contraseña (se guarda solo en Bitwarden)", vaultPw);
    const vaultRow = h("div.vault-row", { hidden: true }, h("label", null, inVault, h("span", null, "Guardar usuario y contraseña también en mi Bitwarden")), vaultPwField);
    const syncVault = () => {
      vaultRow.hidden = !canVault || !!ref || proto === "cred" || (proto === "ssh" && auth !== "password");
      vaultPwField.hidden = !inVault.checked || proto === "ssh";
    };
    let canVault = false;
    inVault.onchange = syncVault;
    if (!existing) import("./bwkey").then((m) => m.account()).then((a) => {
      canVault = a.writable;
      inVault.checked = canVault;
      syncVault();
    });

    const importLink = h("a", { href: "#", style: { fontSize: "12px", textDecoration: "none" }, onclick: async (e: Event) => {
      e.preventDefault();
      const hostSel = await rv.pickSshHost();
      if (!hostSel) return;
      name.value = hostSel.alias;
      host.value = hostSel.host;
      port.value = String(hostSel.port);
      user.value = hostSel.user;
      if (hostSel.identity_file) {
        auth = "key";
        keyPath.value = hostSel.identity_file;
        syncAuth();
      }
    } }, "Importar de .ssh\\config");

    const testBtn = h("button.btn", { type: "button", onclick: test }, "Probar");
    const submitBtn = h("button.btn", { type: existing ? "submit" : "button", onclick: existing ? undefined : () => submit() }, "Guardar");
    const connectBtn = h("button.btn.primary", { type: "submit" }, "Guardar y conectar");
    const more = h("details.conn-more", null,
      h("summary", null, "Más opciones ", h("span.muted", null, "túneles, bastión, clave SSH, nota…")),
      h("div.fsec", null, viaRow, moreUrl, sshOnly, field("Nota", notes))) as HTMLDetailsElement;
    // Al editar, se abre si hay algo puesto dentro.
    more.open = !!existing && !!(c.via || c.jump || c.tunnels.length || c.auth !== "password" || c.notes || c.commands.length || (proto === "ssh" && c.url));
    const d = h("form.dialog.conn-dialog", { role: "dialog", "aria-label": "Conexión", onsubmit: (e: Event) => { e.preventDefault(); submit(!existing && proto !== "cred"); } },
      h("div.head", null,
        h("span.badge-ic", null, svg(I.servers)),
        h("h2", null, existing ? "Editar conexión" : "Nueva conexión"),
        importLink),
      existing ? null : h("div.smart-wrap", null, smart, smartMsg),
      row(field(h("span", null, "Cliente ", groupState), h("span", null, group, groupList)), field("Equipo", name)),
      h("div.segmented.full", { role: "radiogroup", "aria-label": "Tipo de conexión" }, ...protoBtns),
      hostRow,
      userRow,
      secretField,
      link,
      vaultRow,
      more,
      note,
      msg,
      h("div.buttons", null,
        testBtn,
        existing ? h("button.btn.danger", { type: "button", onclick: async () => {
          if (await confirm(`¿Borrar la conexión «${c.name}»?`, "Va a la papelera 30 días. No afecta al servidor.", "Borrar", true)) {
            try {
              await (await import("./trash")).toTrash([c]);
              await rv.disconnect(c.id);
              await api.connDelete(c.id);
            } catch (e) {
              return say("err", errMsg(e));
            }
            await rv.reloadConns();
            if (rv.current?.id === c.id) rv.current = null;
            rv.render();
            fin(null);
          }
        } }, "Borrar") : null,
        h("span.grow"),
        h("button.btn.btn-cancel", { type: "button", onclick: () => fin(null) }, "Cancelar"),
        submitBtn,
        connectBtn),
    );
    ready = true;
    syncProto();
    checkPort();
    (group as HTMLInputElement).style.width = "100%";
    // 2.0: editar una conexión abre un inspector a la derecha, encima de la sesión
    // (no la redimensiona), y cada campo se guarda al salir de él.
    const inspector = !!existing && !existing.shared && !existing.temporary;
    let saveQuiet = async (_last = false) => {};
    if (inspector) {
      d.classList.add("inspector");
      let turn: Promise<void> = Promise.resolve();
      // De uno en uno: si no, un guardado viejo podía llegar después del nuevo.
      saveQuiet = (last = false) => (turn = turn.then(() => saveNow(last)));
      const saveNow = async (last: boolean) => {
        // Encima de la conexión como está ahora (puede haberse enlazado a Bitwarden mientras).
        const conn = collect(rv.conns.find((x) => x.id === c.id) || c);
        if (!conn.name || (!conn.host && !conn.url)) return;
        // Un túnel a medio escribir no se guarda, pero se dice.
        const badT = conn.tunnels.map(badTunnel).find(Boolean) || "";
        const bad = badPort(conn) || badT;
        if (bad) {
          if (last) toast(`No se ha guardado: ${bad.toLowerCase()}`, "error");
          else say("err", bad);
          return;
        }
        if (!conn.host) conn.host = conn.url || conn.name;
        try {
          conn.tunnels = await withPorts(conn.tunnels);
          await api.connSave(conn);
          await rv.reloadConns();
          forgetAccess(conn.id);
          app.sidebar.connsChanged?.();
          saved.textContent = "Guardado";
          clear(msg);
          setTimeout(() => (saved.textContent = ""), 1500);
        } catch (e) {
          if (last) toast(errMsg(e), "error");
          clear(msg);
          msg.appendChild(h("div.err", null, errMsg(e)));
        }
      };
      const saved = h("span.insp-saved", { "aria-live": "polite" });
      d.prepend(h("div.insp-head", null, h("span.insp-title", null, "Se guarda al salir de cada campo"), saved, iconButton(I.x, "Cerrar", "Esc", () => saveQuiet(true).then(() => fin(collect())), "icon-btn")));
      d.addEventListener("change", (e) => {
        if ((e.target as HTMLElement).closest("input[type=password]")) return;
        saveQuiet();
      });
    }
    const close = modal(d, () => (inspector ? saveQuiet(true).then(() => fin(collect())) : fin(null)), { side: inspector });
    setTimeout(() => (existing ? name : preset?.host ? user : smart).focus(), 0);
  });
}

/** Genera una clave Ed25519 (con frase de paso opcional) y devuelve su ruta. */
export async function generateKey(hint: string): Promise<string | null> {
  const home = await api.homeDir();
  const safe = (hint || "drakode").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "drakode";
  const path = await saveDialog({ title: "Guardar la clave privada", defaultPath: joinLocal(joinLocal(home, ".ssh"), `id_ed25519_${safe}`) });
  if (!path) return null;
  const pass = await prompt("Frase de paso", "Opcional pero recomendable. Vacía = sin frase.", "", { password: true, okLabel: "Generar" });
  if (pass === null) return null;
  try {
    const k = await api.sshKeygen(path, pass, `${settings.userName || "drakode"}@${safe}`);
    await writeClip(k.public).catch(() => {});
    toast(`Clave creada: ${basename(k.privatePath)}. La pública está copiada: pégala en authorized_keys (o usa «Instalar mi clave» en la conexión).`, "info", 8000);
    return k.privatePath;
  } catch (e) {
    toast(errMsg(e), "error");
    return null;
  }
}

/** Añade la clave pública de la conexión al authorized_keys del servidor. */
export async function installPublicKey(c: Conn) {
  let keyFile = c.auth === "key" ? c.keyPath : "";
  if (!keyFile) {
    const home = await api.homeDir();
    const p = await openDialog({ title: "Clave privada cuya pública se instala", defaultPath: joinLocal(home, ".ssh") });
    if (typeof p !== "string") return;
    keyFile = p;
  }
  let pub: string;
  try {
    pub = await api.sshPubkey(keyFile);
  } catch (e) {
    toast(errMsg(e), "error");
    return;
  }
  if (!(await confirm(`¿Instalar la clave en ${c.name}?`, `Se añade «${pub.slice(0, 40)}…» a ~/.ssh/authorized_keys de ${c.user || "tu usuario"}@${c.host}.`, "Instalar"))) return;
  if (!(await app.remote.ensureConnected(c.id))) return;
  const q = pub.replace(/'/g, "'\\''");
  const cmd = `umask 077; mkdir -p ~/.ssh && touch ~/.ssh/authorized_keys && (grep -qxF '${q}' ~/.ssh/authorized_keys || echo '${q}' >> ~/.ssh/authorized_keys) && chmod 700 ~/.ssh && chmod 600 ~/.ssh/authorized_keys && echo DRAKODE-OK`;
  try {
    const r = await api.sshExec(c.id, cmd);
    if (r.timedOut && !r.output.includes("DRAKODE-OK")) {
      toast(`${c.name} no respondió en 30 s; no se sabe si la clave quedó instalada.`, "error");
    } else if (r.output.includes("DRAKODE-OK")) {
      toast(`Clave instalada en ${c.name}. La próxima vez puedes entrar con la clave.`);
      if (c.auth !== "key" && (await confirm("¿Usar la clave en esta conexión?", "A partir de ahora Drakode entrará con la clave en vez de la contraseña.", "Usar la clave"))) {
        await api.connSave({ ...c, auth: "key", keyPath: keyFile });
        await app.remote.reloadConns();
      }
    } else toast(`El servidor respondió: ${r.output.trim() || "sin respuesta"}`, "error");
  } catch (e) {
    toast(errMsg(e), "error");
  }
}
