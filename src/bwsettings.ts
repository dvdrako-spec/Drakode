// Ajustes › Bitwarden (1.5.4, preparación). De momento: servidor, CLI `bw`
// y una prueba del lector de nombres y de la nota «CLIENTE\CONEXIONES».
// Drakode aún no abre la bóveda ni lee contraseñas.
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api, BwNoteSection, BwStatus } from "./api";
import { settings, update } from "./settings";
import { toast } from "./ui";
import { I } from "./icons";
import { clear, errMsg, h, svg } from "./util";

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
    h("p.desc", null, "En preparación. Drakode pedirá las contraseñas a Bitwarden al conectar, solo leyendo y sin guardarlas nunca. De momento aquí se elige el servidor, se comprueba la CLI «bw» y se prueba cómo entiende Drakode tus entradas. Drakode usa su propia sesión de «bw», separada de la que abras tú en la consola."),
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

  // ----- prueba del lector -----
  body.append(h("h3", null, "Probar el lector de tus entradas"),
    h("p.desc", null, "Pega el nombre de una entrada o la nota de «CLIENTE\\CONEXIONES» y mira qué entiende Drakode. No se guarda nada y no se conecta a Bitwarden."));
  const nameIn = h("input.input", { placeholder: "DEMO LANMEDIA\\TORRE > MX-ONE - MXONE_ADMIN - SSH", style: { width: "100%" } }) as HTMLInputElement;
  const nameOut = h("div.bw-parsed");
  nameIn.oninput = async () => {
    const n = nameIn.value.trim() ? await api.bwParseName(nameIn.value).catch(() => null) : null;
    clear(nameOut);
    if (!nameIn.value.trim()) return;
    if (!n) {
      nameOut.append(h("span.err", null, "No sigue el formato «CLIENTE\\SEDE > EQUIPO - USUARIO - PROTOCOLO»."));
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
