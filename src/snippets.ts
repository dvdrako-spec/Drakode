// Fragmentos y plantillas (maqueta 17). Se guardan como archivos normales en
// una carpeta portátil (por defecto Documentos\drakode-fragmentos): cada
// subcarpeta es un grupo y cada archivo un fragmento.
//
// En el texto:  ${1:hueco}  → se rellena y Tab salta al siguiente
//               {{fecha}} {{hora}} {{fechahora}} {{nombre}} {{archivo}} → se ponen solos
import { snippet } from "@codemirror/autocomplete";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api, Entry } from "./api";
import { app } from "./app";
import { I } from "./icons";
import { settings, update } from "./settings";
import { SidePanel } from "./sidebar";
import { confirm, contextMenu, iconButton, prompt, toast } from "./ui";
import { basename, clear, errMsg, h, joinLocal } from "./util";
import { TextTab } from "./workspace";

interface Snip { name: string; group: string; path: string }

const DEFAULTS: Record<string, Record<string, string>> = {
  Notas: {
    "Informe de incidencia.md": `# Incidencia · \${1:Cliente}

**Fecha:** {{fechahora}} · **Abierta por:** {{nombre}}
**Equipo:** \${2:nombre o IP}

## Síntoma
\${3:qué falla y desde cuándo}

## Pruebas realizadas
- [ ] \${4:primera prueba}

## Causa

## Solución
`,
    "Acta de reunión.md": `# Reunión · \${1:tema}

**Fecha:** {{fecha}} · **Asistentes:** \${2:nombres}

## Puntos tratados
- \${3:punto}

## Acuerdos
- [ ] \${4:acuerdo} · responsable: \${5:quién}
`,
    "Cambio programado.md": `# Cambio programado · \${1:equipo}

**Fecha prevista:** \${2:{{fecha}}} · **Ventana:** \${3:22:00–23:00}
**Preparado por:** {{nombre}}

## Qué se cambia
\${4:descripción}

## Copia de seguridad antes del cambio
- [ ] \${5:qué se respalda y dónde}

## Pasos
1. \${6:paso}

## Vuelta atrás
\${7:cómo deshacerlo}
`,
  },
  PowerShell: {
    "Cabecera de script.ps1": `<#
.SYNOPSIS
    \${1:Qué hace el script}
.NOTES
    Autor: {{nombre}} · {{fecha}}
#>
param(
    [string]$\${2:Ruta} = "\${3:C:\\Temp}"
)
$ErrorActionPreference = "Stop"
`,
    "Comprobar un puerto.ps1": `Test-NetConnection -ComputerName \${1:10.0.0.1} -Port \${2:22} | Select-Object ComputerName, RemotePort, TcpTestSucceeded
`,
    "Bucle con registro en archivo.ps1": `$log = "\${1:C:\\Temp\\registro.log}"
foreach ($item in \${2:$lista}) {
    try {
        \${3:# trabajo}
        Add-Content $log "$(Get-Date -Format s) OK $item"
    } catch {
        Add-Content $log "$(Get-Date -Format s) ERROR $item $($_.Exception.Message)"
    }
}
`,
  },
  Python: {
    "Leer un CSV.py": `import csv
from pathlib import Path

ruta = Path(r"\${1:datos.csv}")
with ruta.open(encoding="utf-8", newline="") as f:
    for fila in csv.DictReader(f\${2:, delimiter=";"}):
        \${3:print(fila)}
`,
    "Argumentos de línea de comandos.py": `import argparse

p = argparse.ArgumentParser(description="\${1:Qué hace}")
p.add_argument("\${2:entrada}", help="\${3:archivo de entrada}")
p.add_argument("--verbose", action="store_true")
args = p.parse_args()
`,
  },
  "Mis comandos": {
    "Comandos de revisión MX-ONE.txt": `# Revisión MX-ONE · {{fechahora}} · {{nombre}}
# Ejemplo: comprueba la sintaxis en el manual de tu versión antes de usarlo.
alarm
\${1:siguiente comando}
`,
  },
};

export async function snippetsDir(): Promise<string> {
  if (settings.snippetsDir) return settings.snippetsDir;
  const docs = await api.documentsDir();
  return joinLocal(docs, "drakode-fragmentos");
}

async function ensureDefaults(dir: string) {
  const st = await api.stat(dir);
  if (st.exists) return;
  await api.createDir(dir);
  for (const [group, files] of Object.entries(DEFAULTS)) {
    const gd = joinLocal(dir, group);
    await api.createDir(gd);
    for (const [name, text] of Object.entries(files)) {
      await api.writeText(joinLocal(gd, name), text, "utf-8", "CRLF").catch(() => {});
    }
  }
}

async function userName(): Promise<string> {
  if (settings.userName) return settings.userName;
  const home = await api.homeDir().catch(() => "");
  return basename(home) || "";
}

/** Sustituye las variables {{…}}. */
export async function expandVars(text: string, fileName = ""): Promise<string> {
  const now = new Date();
  const p2 = (n: number) => String(n).padStart(2, "0");
  const fecha = `${p2(now.getDate())}/${p2(now.getMonth() + 1)}/${now.getFullYear()}`;
  const hora = `${p2(now.getHours())}:${p2(now.getMinutes())}`;
  const nombre = await userName();
  return text
    .replace(/\{\{\s*fechahora\s*\}\}/gi, `${fecha} ${hora}`)
    .replace(/\{\{\s*fecha\s*\}\}/gi, fecha)
    .replace(/\{\{\s*hora\s*\}\}/gi, hora)
    .replace(/\{\{\s*nombre\s*\}\}/gi, nombre)
    .replace(/\{\{\s*archivo\s*\}\}/gi, fileName);
}

export class SnippetsPanel implements SidePanel {
  el: HTMLElement;
  private list: HTMLElement;
  private filter: HTMLInputElement;
  private foot: HTMLElement;
  private snips: Snip[] = [];
  private dir = "";

  constructor() {
    this.filter = h("input.side-filter", { placeholder: "Buscar fragmento", "aria-label": "Buscar fragmento", style: { display: "" } }) as HTMLInputElement;
    this.filter.addEventListener("input", () => this.render());
    this.list = h("nav.tree", { "aria-label": "Fragmentos" });
    this.foot = h("div.side-note");
    this.el = h("div.side-pane", null,
      h("div.side-head", null, h("div.side-title", null, "Fragmentos"),
        iconButton(I.refresh, "Actualizar", null, () => this.load(), "icon-btn"),
        iconButton(I.folder, "Abrir la carpeta de fragmentos", null, () => this.openFolder(), "icon-btn")),
      this.filter, this.list,
      h("button.side-action", { onclick: () => saveSelectionAsSnippet() }, h("span", null, "Guardar la selección como fragmento")),
      this.foot);
  }

  onShow() {
    this.load();
  }

  async load() {
    try {
      this.dir = await snippetsDir();
      await ensureDefaults(this.dir);
      const groups = (await api.listDir(this.dir)).filter((e) => e.dir);
      const snips: Snip[] = [];
      const add = (e: Entry, group: string) => snips.push({ name: e.name.replace(/\.[^.]+$/, ""), group, path: e.path });
      for (const e of await api.listDir(this.dir)) if (!e.dir) add(e, "");
      for (const g of groups) for (const e of await api.listDir(g.path)) if (!e.dir) add(e, g.name);
      this.snips = snips;
    } catch (e) {
      this.snips = [];
      toast(errMsg(e), "error");
    }
    this.render();
  }

  private render() {
    clear(this.list);
    const q = this.filter.value.trim().toLowerCase();
    const groups = new Map<string, Snip[]>();
    for (const s of this.snips) {
      if (q && !`${s.name} ${s.group}`.toLowerCase().includes(q)) continue;
      if (!groups.has(s.group)) groups.set(s.group, []);
      groups.get(s.group)!.push(s);
    }
    for (const [g, list] of groups) {
      if (g) this.list.appendChild(h("div.side-section", null, g));
      for (const s of list) {
        this.list.appendChild(h("div.node", {
          title: `${s.path}\nClic: insertar en el editor`,
          onclick: () => insertSnippet(s.path),
          oncontextmenu: (e: MouseEvent) => {
            e.preventDefault();
            contextMenu(e.clientX, e.clientY, [
              { label: "Insertar", action: () => insertSnippet(s.path) },
              { label: "Nuevo archivo con este fragmento", action: () => { app.ws.newFile(); setTimeout(() => insertSnippet(s.path), 50); } },
              { label: "Editar el fragmento", action: () => app.ws.openLocal(s.path, { asText: true }) },
              { label: "Borrar", action: async () => {
                if (await confirm(`¿Borrar «${s.name}»?`, "Se envía a la Papelera de reciclaje.", "Borrar", true)) {
                  await api.remove(s.path).catch((er) => toast(errMsg(er), "error"));
                  this.load();
                }
              } },
            ]);
          },
        }, h("span.chev"), h("span.label", null, s.name)));
      }
    }
    if (!this.list.childElementCount) this.list.appendChild(h("div.side-note", null, q ? "Sin coincidencias" : "No hay fragmentos"));
    clear(this.foot);
    this.foot.append("Guardados en ", h("span.mono", null, this.dir), " (puedes llevarlos a tus VMs). ",
      h("a", { href: "#", onclick: async (e: Event) => {
        e.preventDefault();
        const d = await openDialog({ directory: true, title: "Carpeta de fragmentos", defaultPath: this.dir });
        if (typeof d === "string") {
          update({ snippetsDir: d });
          this.load();
        }
      } }, "Cambiar carpeta…"));
  }

  private openFolder() {
    api.openWithSystem(this.dir).catch((e) => toast(errMsg(e), "error"));
  }
}

/** Inserta el fragmento en el cursor; Tab va saltando por los huecos. */
export async function insertSnippet(path: string) {
  let t = app.ws.active;
  if (!(t instanceof TextTab) || t.readonly) {
    app.ws.newFile();
    t = app.ws.active;
  }
  const v = app.ws.view;
  if (!(t instanceof TextTab) || !v) return;
  try {
    const doc = await api.readText(path);
    const text = await expandVars(doc.text.replace(/\r\n/g, "\n"), t.title());
    const sel = v.state.selection.main;
    snippet(text)(v, null, sel.from, sel.to);
    v.focus();
    const holes = new Set([...text.matchAll(/\$\{(\d+)/g)].map((m) => m[1])).size;
    if (holes) toast(`Tab salta al siguiente hueco para rellenar (${holes}). Esc para terminar.`);
    if (t.lang.id === "text" && /\.md$/i.test(path) && t.source.kind === "untitled") {
      const { byId } = await import("./languages");
      app.ws.setLanguage(t, byId("markdown"));
    }
  } catch (e) {
    toast(errMsg(e), "error");
  }
}

export async function saveSelectionAsSnippet() {
  const v = app.ws.view;
  const t = app.ws.active;
  if (!v || !(t instanceof TextTab)) return toast("Selecciona texto en el editor primero");
  const sel = v.state.sliceDoc(v.state.selection.main.from, v.state.selection.main.to);
  if (!sel.trim()) return toast("Selecciona texto en el editor primero");
  const dir = await snippetsDir();
  await ensureDefaults(dir);
  const groups = (await api.listDir(dir)).filter((e) => e.dir).map((e) => e.name);
  const group = await prompt("Guardar como fragmento", `Grupo (${groups.join(", ")} u otro nuevo)`, groups.includes("Mis comandos") ? "Mis comandos" : groups[0] || "", { okLabel: "Siguiente" });
  if (group === null) return;
  const name = await prompt("Guardar como fragmento", "Nombre del fragmento", "", { okLabel: "Guardar" });
  if (!name) return;
  const ext = t.source.kind !== "untitled" ? (t.title().match(/\.[^.]+$/)?.[0] || ".txt") : ".txt";
  // Solo un nombre de carpeta: nada de «..» ni rutas.
  const safe = group.replace(/[\\/:*?"<>|]/g, "-").replace(/^\.+/, "").trim();
  const gd = safe ? joinLocal(dir, safe) : dir;
  try {
    await api.createDir(gd);
    await api.writeText(joinLocal(gd, name.replace(/[\\/:*?"<>|]/g, "-") + ext), sel, "utf-8", "CRLF");
    toast(`Guardado en ${basename(gd)}. Usa \${1:texto} para dejar huecos y {{fecha}} o {{nombre}} para que se pongan solos.`, "info", 6000);
    if (app.sidebar.view === "snippets") app.sidebar.setView("snippets");
  } catch (e) {
    toast(errMsg(e), "error");
  }
}
