// Ajustes › Bitwarden (1.5.4, preparación). De momento: servidor, CLI `bw`
// y una prueba del lector de nombres y de la nota «CLIENTE\CONEXIONES».
// Drakode aún no abre la bóveda ni lee contraseñas.
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api, BwImportPlan, BwNoteSection, BwPlannedConn, BwSkipped, BwStatus } from "./api";
import { app } from "./app";
import { writeClip } from "./clip";
import { settings, update } from "./settings";
import { confirm, prompt, toast } from "./ui";
import { I } from "./icons";
import { clear, errCode, errMsg, h, svg } from "./util";
import { vaultProblem } from "./connedit";

type Row = (label: string, desc: string, control: HTMLElement) => void;

const PRESETS: [string, string][] = [
  ["https://vault.bitwarden.com", "Bitwarden (bitwarden.com)"],
  ["https://vault.bitwarden.eu", "Bitwarden Europa (bitwarden.eu)"],
];

const STATUS: Record<string, string> = {
  unauthenticated: "Sin iniciar sesión",
  locked: "Sesión iniciada, bóveda bloqueada",
  unlocked: "Sesión iniciada, bóveda desbloqueada",
};

function validUrl(u: string) {
  return /^https?:\/\/[^\s/]+/i.test(u.trim());
}

export function bitwardenSection(body: HTMLElement, row: Row) {
  const bw = settings.bitwarden || { server: PRESETS[0][0], cli: "" };
  body.append(
    h("h2", null, "Bitwarden"),
    h("p.desc", null, "Drakode pide las contraseñas a Bitwarden al conectar, solo leyendo y sin guardarlas nunca. La llave de arriba dice el estado: verde (lista), ámbar (sin internet: usa la copia local de bw, p. ej. con una VPN que corta la red), rojo (bloqueada). Sincroniza al desbloquear y cada 10 minutos mientras está desbloqueada. Drakode usa su propia sesión de «bw», separada de la que abras tú en la consola."),
  );

  // ----- servidor -----
  const custom = !PRESETS.some(([u]) => u === bw.server);
  const urlIn = h("input.input", { value: custom ? bw.server : "", placeholder: "https://vw.tuempresa.com", style: { width: "260px", display: custom ? "" : "none" } }) as HTMLInputElement;
  const sel = h("select.input", { style: { width: "260px" } },
    ...PRESETS.map(([u, l]) => h("option", { value: u, selected: !custom && u === bw.server }, l)),
    h("option", { value: "custom", selected: custom }, "Servidor propio (Vaultwarden…)")) as HTMLSelectElement;
  const save = (server: string) => update({ bitwarden: { ...(settings.bitwarden || bw), server } });
  sel.onchange = () => {
    if (sel.value === "custom") {
      urlIn.style.display = "";
      urlIn.focus();
    } else {
      urlIn.style.display = "none";
      save(sel.value);
    }
  };
  urlIn.onchange = () => {
    const v = urlIn.value.trim().replace(/\/+$/, "");
    if (!validUrl(v)) {
      toast("La dirección tiene que empezar por https://", "error");
      return;
    }
    urlIn.value = v;
    save(v);
  };
  row("Servidor", "El de tu cuenta. Para uno propio (Vaultwarden autoalojado) escribe su dirección.", h("div", { style: { display: "flex", flexDirection: "column", gap: "6px", alignItems: "flex-end" } }, sel, urlIn));

  // ----- CLI -----
  const cliIn = h("input.input", { value: bw.cli, placeholder: "Automático (PATH, npm, winget, scoop)", style: { width: "260px" } }) as HTMLInputElement;
  cliIn.onchange = () => update({ bitwarden: { ...(settings.bitwarden || bw), cli: cliIn.value.trim() } });
  row("CLI de Bitwarden (bw)", "Déjalo vacío para que Drakode la busque sola.", h("div", { style: { display: "flex", gap: "6px" } }, cliIn, h("button.btn.small", { onclick: async () => {
    const p = await openDialog({ title: "Dónde está bw.exe", filters: [{ name: "Programa", extensions: ["exe", "cmd"] }] });
    if (typeof p === "string") {
      cliIn.value = p;
      cliIn.onchange?.(new Event("change"));
    }
  } }, "Buscar…")));

  // ----- estado -----
  const out = h("div.bw-status", null, h("span.muted", null, "Pulsa «Comprobar» para ver si la CLI está y a qué servidor apunta."));
  const check = h("button.btn.small", { onclick: async () => {
    check.setAttribute("disabled", "");
    clear(out);
    out.append(h("span.muted", null, "Comprobando…"));
    try {
      renderStatus(out, await api.bwStatus(settings.bitwarden?.server || "", settings.bitwarden?.cli || ""));
    } catch (e) {
      clear(out);
      out.append(h("span.err", null, errMsg(e)));
    } finally {
      check.removeAttribute("disabled");
    }
  } }, "Comprobar");
  row("Estado", "Solo mira; no inicia sesión ni pide la contraseña maestra.", check);
  body.append(out);

  // ----- sesión e importación (1.5.5) -----
  sessionSection(body, row);

  // ----- prueba del lector -----
  body.append(h("h3", null, "Probar el lector de tus entradas"),
    h("p.desc", null, "Pega el nombre de una entrada o la nota de «CLIENTE\\CONEXIONES» y mira qué entiende Drakode. No se guarda nada y no se conecta a Bitwarden."));
  const nameIn = h("input.input", { placeholder: "DEMO LANMEDIA\\TORRE > MX-ONE - MXONE_ADMIN - SSH", style: { width: "100%" } }) as HTMLInputElement;
  const nameOut = h("div.bw-parsed");
  nameIn.oninput = async () => {
    const r = nameIn.value.trim() ? await api.bwParseName(nameIn.value).catch(() => null) : null;
    clear(nameOut);
    if (!nameIn.value.trim()) return;
    if (r?.connections) {
      nameOut.append(h("span.ok", null, `Es la guía de conexiones del cliente «${r.connections}». Pega su nota abajo para ver qué equipos entiende Drakode.`));
      return;
    }
    const n = r?.item;
    if (!n) {
      nameOut.append(h("span.err", null, "No sigue el formato «CLIENTE\\SEDE > EQUIPO - USUARIO - PROTOCOLO» ni es «CLIENTE\\CONEXIONES»."));
      return;
    }
    nameOut.append(kv("Cliente", n.client), kv("Sede", n.site || "—"), kv("Equipo", n.device), kv("Usuario", n.user || "—"),
      kv("Protocolo", n.protocol ? `${n.protocol}${n.kind ? ` → conexión ${n.kind.toUpperCase()}` : " (no es SSH/RDP/web)"}` : "—"));
  };
  body.append(nameIn, nameOut);

  const noteIn = h("textarea.input.bw-note", { placeholder: "【VOZ】\nMX-ONE\nIP 10.129.10.10\nDEMO LANMEDIA\\TORRE > MX-ONE - MXONE_ADMIN - SSH\n-----\n…", spellcheck: "false" }) as HTMLTextAreaElement;
  const noteOut = h("div.bw-tree");
  noteIn.oninput = async () => {
    const t = noteIn.value;
    const secs = t.trim() ? await api.bwParseNote(t).catch(() => [] as BwNoteSection[]) : [];
    renderNote(noteOut, secs, !!t.trim());
  };
  body.append(noteIn, noteOut);
}

function sessionSection(body: HTMLElement, row: Row) {
  const cfg = () => settings.bitwarden || { server: PRESETS[0][0], cli: "" };
  body.append(h("h3", null, "Sesión y conexiones"),
    h("p.desc", null, "Desbloquea Bitwarden una vez y durante 30 minutos Drakode rellena solo las contraseñas al conectar (SSH, escritorio remoto y web) y puede cargar tus carpetas de Conexiones. Solo lee: nunca cambia la bóveda ni guarda contraseñas; en cada conexión se guarda únicamente qué entrada usar."));
  const email = h("input.input", { value: cfg().email || "", placeholder: "correo de la cuenta", style: { width: "260px" } }) as HTMLInputElement;
  email.onchange = () => update({ bitwarden: { ...cfg(), email: email.value.trim() } });
  row("Cuenta", "Solo hace falta la primera vez (para iniciar sesión en la CLI de Drakode).", email);
  const state = h("span.muted");
  const lockBtn = h("button.btn.small", { style: { display: "none" }, onclick: async () => {
    await api.bwLock().catch(() => {});
    paint(false, 0);
    import("./bwkey").then((m) => m.refresh());
  } }, "Bloquear");
  const paint = (on: boolean, min: number) => {
    state.textContent = on ? `Desbloqueada · quedan ${min} min` : "Bloqueada";
    state.className = on ? "ok" : "muted";
    lockBtn.style.display = on ? "" : "none";
    unlockBtn.style.display = on ? "none" : "";
    importBtn.toggleAttribute("disabled", !on);
  };
  const unlock = async (): Promise<void> => {
    const pw = await prompt("Desbloquear Bitwarden", `Contraseña maestra de ${email.value.trim() || "tu cuenta"} (no se guarda)`, "", { password: true, okLabel: "Desbloquear" });
    if (!pw) return;
    unlockBtn.setAttribute("disabled", "");
    state.textContent = "Desbloqueando…";
    try {
      let call = () => api.bwUnlock(cfg().server, cfg().cli, email.value.trim(), pw);
      // Bitwarden puede pedir un código (correo de dispositivo nuevo o dos
      // pasos). El inicio de sesión se queda esperando: se pide solo el
      // código, sin volver a pedir la contraseña.
      for (;;) {
        try {
          const st = await call();
          paint(st.unlocked, st.minutesLeft);
          if (st.unlocked) {
            toast("Bitwarden desbloqueado durante 30 minutos");
            import("./bwkey").then(async (m) => { await m.refresh(); m.sync(true); });
          }
          else toast("Bitwarden no se ha desbloqueado", "error");
          return;
        } catch (e) {
          if (errCode(e) !== "need_code") throw e;
          state.textContent = "Esperando el código…";
          const c = await prompt("Código de verificación", errMsg(e), "", { okLabel: "Seguir" });
          if (!c || !c.trim()) {
            await api.bwLoginCancel().catch(() => {});
            paint(false, 0);
            return;
          }
          state.textContent = "Comprobando el código…";
          call = () => api.bwLoginCode(c.trim());
        }
      }
    } catch (e) {
      paint(false, 0);
      toast(errMsg(e), "error");
    } finally {
      unlockBtn.removeAttribute("disabled");
    }
  };
  const unlockBtn = h("button.btn.small.primary", { onclick: () => unlock() }, "Desbloquear…");
  const importBtn = h("button.btn.small", { disabled: true, onclick: () => importPreview(out) }, "Cargar conexiones…");
  row("Estado de la bóveda", "El desbloqueo dura 30 minutos; después Drakode vuelve a pedir las contraseñas a mano.", h("div", { style: { display: "flex", gap: "8px", alignItems: "center" } }, state, lockBtn, unlockBtn));
  row("Carpetas de Conexiones", "Crea el árbol cliente › sede › equipo con las entradas «CLIENTE\\SEDE > EQUIPO - USUARIO - PROTOCOLO» y la IP de la entrada o de su «CLIENTE\\CONEXIONES». Antes de guardar enseña lo que va a hacer.", importBtn);
  const out = h("div.bw-tree");
  body.append(out);
  api.bwStatus(cfg().server, cfg().cli).then((st) => paint(st.unlocked, st.minutesLeft)).catch(() => paint(false, 0));
}

async function importPreview(out: HTMLElement) {
  clear(out);
  out.append(h("span.muted", null, "Leyendo la bóveda…"));
  let plan: BwImportPlan;
  try {
    plan = await api.bwImportPlan();
  } catch (e) {
    clear(out);
    out.append(vaultProblem(e, () => importPreview(out)));
    return;
  }
  clear(out);
  const groups = new Map<string, BwPlannedConn[]>();
  for (const c of plan.conns) groups.set(c.group, [...(groups.get(c.group) || []), c]);
  out.append(h("div", null, h("b", null, `${plan.conns.length} ${plan.conns.length === 1 ? "conexión" : "conexiones"} en ${groups.size} carpeta${groups.size === 1 ? "" : "s"}`),
    h("span.muted", null, ` · guías CONEXIONES: ${plan.guides.length ? plan.guides.join(", ") : "ninguna"}`)),
    h("div.muted", null, plan.collection ? `Leída solo la colección ${plan.collection}.` : `Tu cuenta no tiene la colección CLIENTES: con tu permiso, se ha leído la bóveda entera.${plan.ignored ? ` ${plan.ignored} ${plan.ignored === 1 ? "entrada que no parece una conexión se ha dejado" : "entradas que no parecen conexiones se han dejado"} fuera.` : ""}`));
  if (plan.conns.length) {
    out.append(h("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap" } },
      h("button.btn.small.danger", { onclick: () => apply(plan, true, out) }, "Sustituir todas mis conexiones"),
      h("button.btn.small", { onclick: () => apply(plan, false, out) }, "Añadir y actualizar (conservar las demás)")));
  }
  // 2.3: lo que hay que corregir en la bóveda, antes que la lista larga.
  const fix = plan.skipped.filter((s) => s.fix);
  const normal = plan.skipped.filter((s) => !s.fix);
  if (fix.length) {
    out.append(fold(`No se cargan · ${fix.length} por corregir`, fix.length <= 30,
      h("div.muted", null, "Corrige el nombre o la IP en Bitwarden y vuelve a pulsar «Cargar conexiones…»."),
      h("div", null, h("button.btn.small", { onclick: async () => {
        await writeClip(fix.map((s) => `${s.name}\t${s.reason}`).join("\r\n"));
        toast("Lista copiada");
      } }, "Copiar la lista")),
      ...fix.map((s) => skippedRow(s, true))));
  }
  if (plan.merged.length) {
    out.append(fold(`Carpetas unidas · ${plan.merged.length}`, false,
      h("div.muted", null, "Es la misma carpeta escrita de varias formas en Bitwarden. En Drakode queda una sola."),
      ...plan.merged.map((m) => h("div.bw-line", null, h("b", null, m.folder.split("/").join(" › ")), h("span.muted", null, `también escrita ${m.variants.map((v) => `«${v}»`).join(", ")}`)))));
  }
  for (const [g, cs] of groups) {
    const sec = h("div.bw-sec", null, h("div.bw-sec-title", null, g.split("/").join(" › ")));
    for (const c of cs) {
      sec.append(h("div.bw-dev", null,
        h("div.bw-dev-title", null, c.name, h("span.bw-tag", null, c.protocol.toUpperCase())),
        h("div.bw-line", null, h("b.mono", null, c.protocol === "web" ? c.url : `${c.user ? c.user + "@" : ""}${c.host}:${c.port}`)),
        h("div.bw-line.mono.muted", null, svg(I.key), c.itemName)));
    }
    out.append(sec);
  }
  if (normal.length) {
    out.append(fold(`No son conexiones · ${normal.length}`, false,
      h("div.muted", null, "VPN, SQL, programas y webs de dentro de un servidor. Los tienes en la página de cada cliente, con usuario, contraseña y nota."),
      ...normal.map((s) => skippedRow(s, false))));
  }
}

function fold(title: string, open: boolean, ...body: HTMLElement[]) {
  return h("details.bw-sec", { open }, h("summary.bw-sec-title", null, title), ...body);
}

function skippedRow(s: BwSkipped, link: boolean) {
  return h("div.bw-line.bw-skip", null,
    h("div.grow", null, h("div.mono", null, s.name), h("div.muted", null, s.reason)),
    link && s.id ? h("button.btn.small", { onclick: () => import("./bwkey").then((m) => m.openEntry(s.id)) }, "Abrir en Bitwarden") : null);
}

async function apply(plan: BwImportPlan, replace: boolean, out: HTMLElement) {
  if (replace) {
    const ok = await confirm("¿Sustituir todas tus conexiones?", `Se borran las conexiones que tienes ahora y quedan las ${plan.conns.length} de Bitwarden. Las que has creado tú a mano en Drakode se conservan. Haz antes una copia si la necesitas (Ajustes › Conexiones › Exportar).`, "Sustituir", true);
    if (!ok) return;
  }
  try {
    const n = await api.bwImportApply(plan.conns, replace);
    // 2.0: 【ACCESO】 de cada cliente para la ficha y el menú «Acceso del cliente».
    const saveAccess = () => import("./bwkey").then((m) => m.saveAccess(plan.access || []));
    let accessError = "";
    await saveAccess().catch((e) => (accessError = errMsg(e)));
    // 2.3: si la carpeta del cliente cambia de mayúsculas o espacios, conserva su color y su historial.
    await keepClientData(plan.conns.map((c) => c.group.split("/")[0]));
    await app.remote.reloadConns();
    app.sidebar.connsChanged();
    clear(out);
    out.append(h("span.ok", null, `Listo: ${n} conexiones cargadas desde Bitwarden. Las tienes en Conexiones (Ctrl+Mayús+K).`));
    if (accessError) {
      const row = h("div.err", null, `Los accesos de cada cliente (VPN y otros usuarios) no se han podido guardar y siguen los de antes: ${accessError} `,
        h("button.btn.small", { onclick: () => saveAccess().then(() => row.replaceWith(h("div.ok", null, "Accesos guardados.")), (e) => toast(errMsg(e), "error")) }, "Reintentar"));
      out.append(row);
    }
  } catch (e) {
    toast(errMsg(e), "error");
  }
}

async function keepClientData(clients: string[]) {
  const key = (s: string) => s.replace(/\s+/g, "").toLowerCase();
  const now = new Map(clients.map((c) => [key(c), c]));
  const colors = { ...(settings.clientColors || {}) };
  let changed = false;
  for (const [name, color] of Object.entries(colors)) {
    const to = now.get(key(name));
    if (!to || to === name) continue;
    colors[to] ||= color;
    delete colors[name];
    changed = true;
  }
  if (changed) update({ clientColors: colors });
  await import("./cmdhistory").then((m) => m.renameClients((c) => now.get(key(c)) || c));
}

function kv(k: string, v: string) {
  return h("div.bw-kv", null, h("span", null, k), h("b", null, v));
}

function renderStatus(out: HTMLElement, s: BwStatus) {
  clear(out);
  if (!s.installed) {
    out.append(h("div.err", null, "No encuentro la CLI de Bitwarden."),
      h("div.muted", null, "Instálala con «winget install Bitwarden.CLI» (o «npm install -g @bitwarden/cli») y vuelve a comprobar, o indica dónde está bw.exe."));
    return;
  }
  out.append(kv("CLI", `${s.path}${s.version ? `  (versión ${s.version})` : ""}`),
    kv("Estado", STATUS[s.status] || s.status || "Desconocido"),
    kv("Servidor", s.serverUrl || "—"),
    kv("Cuenta", s.userEmail || "—"));
  if (s.serverChanged) out.append(h("div.ok", null, "Servidor de la CLI de Drakode cambiado al de Ajustes."));
  if (s.warning) out.append(h("div.err", null, s.warning));
}

function renderNote(out: HTMLElement, secs: BwNoteSection[], typed: boolean) {
  clear(out);
  if (!typed) return;
  if (!secs.length) {
    out.append(h("span.err", null, "No he encontrado equipos en el texto."));
    return;
  }
  const devices = secs.reduce((n, s) => n + s.devices.length, 0);
  out.append(h("div.muted", null, `${secs.length} sección${secs.length === 1 ? "" : "es"} · ${devices} equipo${devices === 1 ? "" : "s"}`));
  for (const s of secs) {
    const sec = h("div.bw-sec", null, h("div.bw-sec-title", null, s.title ? `【${s.title}】` : "(sin sección)"));
    for (const d of s.devices) {
      const hosts = d.hosts.map((x) => `${x.scheme ? x.scheme + "://" : ""}${x.host}${x.port ? ":" + x.port : ""}`).join(", ");
      sec.append(h("div.bw-dev", null,
        h("div.bw-dev-title", null, d.title || "(sin título)", d.vpn ? h("span.bw-tag", null, "VPN") : null),
        hosts ? h("div.bw-line", null, "IP: ", h("b.mono", null, hosts)) : h("div.bw-line.muted", null, "Sin IP en el texto"),
        ...d.entries.map((e) => h("div.bw-line.mono", null, svg(I.key), e)),
        ...d.notes.map((n) => h("div.bw-line.muted", null, n))));
    }
    out.append(sec);
  }
}
