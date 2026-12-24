// 2.5: lo guardado de cada cliente (capturas, grabaciones, salidas, informes y
// registros) junto en su página.
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { api, Material } from "./api";
import { app } from "./app";
import { whenText } from "./connstate";
import { settings } from "./settings";
import { contextMenu, modal, toast } from "./ui";
import { clear, errMsg, fmtSize, h, joinLocal } from "./util";

const KINDS: [Material["kind"], string, string][] = [
  ["captura", "Captura", "Capturas"], ["grabacion", "Grabación", "Grabaciones"], ["salida", "Salida", "Salidas"], ["informe", "Informe", "Informes"], ["registro", "Registro", "Registros"],
];
const one = (k: string) => KINDS.find((x) => x[0] === k)?.[1] || k;

/** Documentos\Drakode\<tipo>\<cliente>: dónde se proponen guardar las salidas y los informes. */
export async function clientDir(kind: "salidas" | "informes", client: string): Promise<string> {
  const safe = client.replace(/[\\/:*?"<>|]+/g, "_").trim().replace(/\.+$/, "") || "Sin cliente";
  let dir = await api.documentsDir();
  for (const x of ["Drakode", kind, safe]) {
    dir = joinLocal(dir, x);
    await api.createDir(dir).catch(() => {});
  }
  return dir;
}

export async function materialOf(client: string): Promise<Material[]> {
  // Los nombres de los archivos llevan clientes y equipos de verdad.
  if (settings.demoMode) return [];
  const names = app.remote.conns.filter((c) => (c.group || "").split("/")[0].trim() === client).map((c) => c.name);
  const logs = await import("./terminal").then((m) => m.sessionLogDir()).catch(() => "");
  return api.clientMaterial(client, names, logs).then((l) => l || []).catch(() => []);
}

const open = (m: Material) => (m.kind === "captura" ? api.openWithSystem(m.path) : app.ws.openLocal(m.path, m.kind === "grabacion" ? undefined : { asText: true }));

function row(m: Material, done?: () => void): HTMLElement {
  const go = async () => {
    try {
      done?.();
      await open(m);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  return h("button.cp-mat", {
    onclick: go,
    title: `${m.path} · ${fmtSize(m.size)}`,
    oncontextmenu: (e: MouseEvent) => {
      e.preventDefault();
      contextMenu(e.clientX, e.clientY, [
        { label: "Abrir", action: go },
        { label: "Enseñar en su carpeta", action: () => revealItemInDir(m.path).catch((x) => toast(errMsg(x), "error")) },
      ]);
    },
  }, h("span.k", null, one(m.kind)), h("span.n", null, m.name), h("span.w", null, whenText(m.at * 1000)));
}

/** Lo último, en la página del cliente. Vacío si no hay nada. */
export function materialSection(client: string, list: Material[]): HTMLElement[] {
  if (!list.length) return [];
  return [
    h("div.cp-sec", null, "Material", list.length > 5 ? h("button.cp-all", { onclick: () => showAll(client, list) }, `Ver todo (${list.length})`) : null),
    h("div.cp-mats", null, ...list.slice(0, 5).map((m) => row(m))),
  ];
}

function showAll(client: string, list: Material[]) {
  let kind = "";
  const find = h("input.input", { placeholder: "Filtrar por nombre", spellcheck: false, "aria-label": "Filtrar por nombre" }) as HTMLInputElement;
  const chips = h("div.mat-chips");
  const body = h("div.cp-mats.mat-list");
  const render = () => {
    const q = find.value.trim().toLowerCase();
    clear(chips);
    const chip = (k: string, label: string) => h("button.chip", { type: "button", "aria-pressed": String(kind === k), onclick: () => { kind = k; render(); } }, label);
    chips.append(chip("", `Todo (${list.length})`), ...KINDS.filter(([k]) => list.some((m) => m.kind === k)).map(([k, , many]) => chip(k, `${many} (${list.filter((m) => m.kind === k).length})`)));
    clear(body);
    const show = list.filter((m) => (!kind || m.kind === kind) && m.name.toLowerCase().includes(q));
    body.append(...show.slice(0, 300).map((m) => row(m, () => close())));
    if (!show.length) body.append(h("div.side-note", null, "Nada con ese nombre."));
    else if (show.length > 300) body.append(h("div.side-note", null, "Se ven los 300 más recientes. Filtra para encontrar el resto."));
  };
  find.addEventListener("input", render);
  const close = modal(h("div.dialog.wide.mat", { role: "dialog", "aria-label": `Material de ${client}` },
    h("h2", null, `Material de ${client}`), h("div.mat-top", null, chips, find), body,
    h("div.buttons", null, h("span.grow"), h("button.btn", { onclick: () => close() }, "Cerrar"))), () => close());
  render();
  find.focus();
}
