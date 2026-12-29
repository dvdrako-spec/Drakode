// Ajustes (Ctrl+,) y editor de perfiles de logs (maqueta 13).
import { clientLabel } from "./route";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { DEFAULT_DANGEROUS } from "./danger";
import { backupCfg } from "./backupcfg";
import { api, Group, Profile, slowCalls } from "./api";
import { app } from "./app";
import { startupTimes } from "./chrome";
import { invalidateProfiles, LogTab } from "./logview";
import { extra, EXTRAS, settings, update } from "./settings";
import { refreshChrome } from "./chrome";
import { ask, confirm, toast } from "./ui";
import { I } from "./icons";
import { clear, errMsg, fmtNum, h, svg } from "./util";
import { CustomTab, StatusItem } from "./workspace";
import { KIND_LABEL, PROTO_LABEL } from "./conndialog";

const SEVERITIES = ["Crítica", "Mayor", "Menor", "Aviso"];

class SettingsTab extends CustomTab {
  type = "settings" as const;
  el: HTMLElement;
  private nav: HTMLElement;
  private body: HTMLElement;
  section = "general";
  private profiles: Profile[] = [];
  private selProfile = 0;
  private dirtyProfiles = false;
  path = "";

  constructor() {
    super();
    this.nav = h("nav.snav");
    this.body = h("div.sbody");
    this.el = h("div.settings", null, this.nav, this.body);
  }
  title() {
    return this.section === "perfiles" ? "Ajustes — Perfiles de logs" : "Ajustes";
  }
  key() {
    return "settings";
  }
  color() {
    return "#6e6e73";
  }
  isDirty() {
    return this.dirtyProfiles;
  }
  status(): StatusItem[] {
    return [];
  }

  async beforeClose() {
    if (!this.dirtyProfiles) return true;
    return confirm("Hay cambios en los perfiles sin guardar", "Si cierras, se pierden.", "Cerrar sin guardar", true);
  }

  async show(section?: string) {
    if (section) this.section = section;
    if (this.section === "perfiles" && !this.profiles.length) {
      this.profiles = await api.profilesLoad().catch(() => []);
    }
    this.render();
  }

  /** 2.3.1: un ajuste ha cambiado sin tocarlo aquí: se vuelve a pintar lo que se ve. */
  settingsReset(keys: string[]) {
    if (!this.query && (["perfiles", "pruebas", "acerca"].includes(this.section) || (this.section === "bitwarden" && !keys.includes("bitwarden")))) return;
    this.render();
  }

  /** 2.0: buscador de Ajustes (filtra las opciones de todas las secciones). */
  private query = "";
  private searchInput: HTMLInputElement | null = null;

  private render() {
    clear(this.nav);
    if (!this.searchInput) {
      this.searchInput = h("input.input.s-search", { type: "search", placeholder: "Buscar en Ajustes", "aria-label": "Buscar en Ajustes", spellcheck: false }) as HTMLInputElement;
      this.searchInput.addEventListener("input", () => {
        this.query = this.searchInput!.value.trim();
        this.render();
        this.searchInput!.focus();
      });
    }
    this.nav.appendChild(this.searchInput);
    const icons: Record<string, string> = { general: I.theme, presentar: I.present, editor: I.code, conexiones: I.servers, perfiles: I.log, bitwarden: I.key, avanzado: I.settings, copia: I.backup, pruebas: I.target, acerca: I.info };
    const item = (id: string, label: string) =>
      this.nav.appendChild(h(`button.conn-item.s-nav${this.section === id && !this.query ? ".active" : ""}`, { onclick: () => { this.query = ""; if (this.searchInput) this.searchInput.value = ""; this.show(id); } }, h("span.s-ic", null, svg(icons[id] || I.settings)), h("span.cn", null, h("span", null, label))));
    item("general", "General");
    item("presentar", "Presentar");
    item("editor", "Editor");
    item("conexiones", "Conexiones");
    item("perfiles", "Perfiles de logs");
    item("bitwarden", "Bitwarden");
    item("avanzado", "Avanzado");
    item("copia", "Copia y errores");
    item("pruebas", "Pruebas");
    item("acerca", "Acerca de Drakode");
    if (this.query) {
      clear(this.body);
      this.general();
      this.presentSection();
      this.editorSection();
      this.connections();
      this.advanced();
      this.backupSection();
      this.filterRows(this.query);
      this.group?.renderTabs();
      return;
    }
    if (this.section === "perfiles") {
      this.nav.appendChild(h("div.side-section", null, "Perfiles"));
      this.profiles.forEach((p, i) => {
        const verified = p.groups.filter((g) => g.origin === "Manual").length;
        const meta = p.groups.length ? `${p.groups.length} grupos · ${verified} verificados` : p.description.split(".")[0];
        this.nav.appendChild(h(`button.conn-item${i === this.selProfile ? ".active" : ""}`, { onclick: () => { this.selProfile = i; this.render(); } },
          h("span.cn", null, h("span", null, p.name), h("span.meta", null, meta))));
      });
      this.nav.appendChild(h("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap", padding: "10px 4px" } },
        h("button.btn.small", { onclick: () => this.newProfile() }, "Nuevo perfil"),
        h("button.btn.small", { onclick: () => this.importProfiles() }, "Importar"),
        h("button.btn.small", { onclick: () => this.exportProfiles() }, "Exportar")));
    }
    clear(this.body);
    if (this.section === "general") this.general();
    else if (this.section === "presentar") this.presentSection();
    else if (this.section === "editor") this.editorSection();
    else if (this.section === "conexiones") {
      this.connections();
      this.knownHosts();
    }
    else if (this.section === "perfiles") this.profileEditor();
    else if (this.section === "pruebas") this.tests();
    else if (this.section === "avanzado") this.advanced();
    else if (this.section === "copia") this.backupSection();
    else if (this.section === "bitwarden") import("./bwsettings").then((m) => {
      if (this.section === "bitwarden" && !this.body.childElementCount) m.bitwardenSection(this.body, (l, d, c) => this.row(l, d, c));
    });
    else this.about();
    this.group?.renderTabs();
  }

  /** Deja a la vista solo las opciones que contienen lo buscado (y el título de su sección). */
  private filterRows(q: string) {
    const norm = (t: string) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    const want = norm(q);
    let h2: HTMLElement | null = null;
    let h3: HTMLElement | null = null;
    let any = 0;
    for (const el of Array.from(this.body.children) as HTMLElement[]) {
      const tag = el.tagName;
      if (tag === "H2") {
        h2 = el;
        h3 = null;
        el.style.display = "none";
      } else if (tag === "H3") {
        h3 = el;
        el.style.display = "none";
      } else if (el.classList.contains("srow")) {
        const ok = norm(el.textContent || "").includes(want);
        el.style.display = ok ? "" : "none";
        if (ok) {
          any++;
          if (h2) h2.style.display = "";
          if (h3) h3.style.display = "";
        }
      } else el.style.display = "none";
    }
    if (!any) this.body.appendChild(h("p.desc", null, `Nada en Ajustes contiene «${q}».`));
  }

  /** 2.5: recuadro que aprende el atajo que se pulsa. */
  private keyField(): HTMLElement {
    const show = () => (settings.globalKey ?? "Ctrl+Alt+K") || "Ninguno";
    const b = h("button.btn.small.mono", { type: "button", "aria-label": "Atajo para traer Drakode" }, show());
    const set = async (k: string) => {
      const { setGlobalKey } = await import("./tray");
      const old = settings.globalKey;
      try {
        await setGlobalKey(k);
        update({ globalKey: k });
      } catch (e) {
        toast(errMsg(e), "error", 7000);
        setGlobalKey(old ?? "Ctrl+Alt+K").catch(() => {});
      }
      b.textContent = show();
      b.blur();
    };
    b.addEventListener("focus", () => (b.textContent = "Pulsa las teclas…"));
    b.addEventListener("blur", () => (b.textContent = show()));
    b.addEventListener("keydown", (e) => {
      if (e.key === "Tab") return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") return b.blur();
      if (e.key === "Delete" || e.key === "Backspace") return void set("");
      const m = /^(?:Key([A-Z])|Digit(\d)|(F\d{1,2})|(Space))$/.exec(e.code);
      if (!m) return;
      const mods = [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift"].filter(Boolean);
      // Sin Ctrl ni Alt dejaría esa tecla sin usar en todo Windows.
      if (!e.ctrlKey && !e.altKey) return toast("Tiene que llevar Ctrl o Alt");
      set([...mods, m[1] || m[2] || m[3] || m[4]].join("+"));
    });
    return b;
  }

  private row(label: string, desc: string, control: HTMLElement) {
    this.body.appendChild(h("div.srow", null, h("div.sl", null, h("b", null, label), desc ? h("span", null, desc) : null), control));
  }

  private select<T extends string | number>(value: T, options: [T, string][], onChange: (v: T) => void) {
    const s = h("select.input", { style: { width: "200px" } }, ...options.map(([v, l]) => h("option", { value: String(v), selected: v === value }, l))) as HTMLSelectElement;
    s.onchange = () => onChange((typeof value === "number" ? Number(s.value) : s.value) as T);
    return s;
  }

  /** 2.9: el tema se elige por su dibujo. */
  private themePicker() {
    const win = (side: string, main: string) => h("span.tw", { "aria-hidden": "true" }, ...[side, main].map((c) => h(`i.${c}`, null, h("u"), h("u"), h("u"))));
    const one = (v: typeof settings.theme, label: string, side: string, main: string) =>
      h("label", null, h("input", { type: "radio", name: "tema", value: v, checked: settings.theme === v, onchange: () => update({ theme: v }) }), win(side, main), label);
    return h("div.pick-theme", { role: "radiogroup", "aria-label": "Tema" }, one("dark", "Oscuro", "d1", "d2"), one("light", "Claro", "l1", "l2"), one("system", "Como Windows", "d1", "l2"));
  }

  /** 2.9: la letra de la terminal, a su tamaño de verdad. */
  private sizePicker() {
    const sizes = [...new Set([12, 13, 14, 15, 16, 18, 20, 24, settings.termFontSize])].sort((a, b) => a - b);
    return h("div.pick-size", { role: "radiogroup", "aria-label": "Letra de la terminal" }, ...sizes.map((n) => {
      const name = n === 15 ? "15 px (normal)" : `${n} px`;
      return h("label", { title: name }, h("input", { type: "radio", name: "letra", value: String(n), "aria-label": name, checked: settings.termFontSize === n, onchange: () => update({ termFontSize: n }) }), h("span", { "aria-hidden": "true", style: { fontSize: `${n}px` } }, "Ag"));
    }));
  }

  private toggle(value: boolean, onChange: (v: boolean) => void) {
    const c = h("input", { type: "checkbox", checked: value, role: "switch" }) as HTMLInputElement;
    c.onchange = () => onChange(c.checked);
    return c;
  }

  /** 2.3: qué hace el modo Presentar. */
  private presentSection() {
    const set = (patch: Partial<typeof settings.present>) => update({ present: { ...settings.present, ...patch } });
    const c = settings.present;
    this.body.append(h("h2", null, "Presentar"), h("p.desc", null, "Para reuniones y formaciones. Empieza y termina con F9 o con el botón de arriba."));
    this.row("Datos ficticios", "Cambia clientes, IP, equipos y usuarios en el árbol, las pestañas y la terminal, también lo que ya estaba en pantalla. En webs, escritorios remotos y archivos se ve lo real.", this.toggle(c.demo, (v) => set({ demo: v })));
    this.row("Callar los avisos de Drakode", "Se guardan en la campana y se enseñan al terminar.", this.toggle(c.quiet, (v) => set({ quiet: v })));
    this.row("Esconder el árbol de conexiones", "Vuelve como estaba al terminar.", this.toggle(c.hideTree, (v) => set({ hideTree: v })));
    this.row("Mostrar las teclas que pulso", "Lo que escribes solo sale si el equipo lo repite en pantalla, así que las contraseñas no se ven nunca. En webs y escritorios remotos no salen.", this.toggle(c.keys, (v) => set({ keys: v })));
    this.row("Tema claro para proyector", "Para salas con luz.", this.toggle(c.light, (v) => set({ light: v })));
    this.row("Tamaño de la letra", "Cuánto crece al presentar. También con los botones A de la barra.", this.select(c.zoom, [...new Set([1.15, 1.3, 1.45, 1.6, 1.75, 1.9, 2.2, c.zoom])].sort((a, b) => a - b).map((n) => [n, `${Math.round((settings.termFontSize || 15) * n)} px en la terminal`] as [number, string]), (v) => set({ zoom: v })));
    this.row("Pausa del telón", "Con cuánto empieza la cuenta atrás.", this.select(c.breakMin, [[5, "5 minutos"], [10, "10 minutos"], [15, "15 minutos"], [20, "20 minutos"], [30, "30 minutos"]], (v) => set({ breakMin: v })));
    this.body.append(h("div.pres-start", { style: { marginTop: "20px" } }, h("button.btn.primary", { onclick: () => import("./presentar").then((m) => m.togglePresent()) }, svg(I.present), "Presentar ahora")));
  }

  private general() {
    this.body.append(h("h2", null, "General"), h("p.desc", null, "Aspecto de Drakode."));
    this.row("Atajo para traer Drakode", "Desde cualquier programa de Windows, trae Drakode y abre el buscador de Ctrl K. Pulsa en el recuadro y luego las teclas; Supr lo quita.", this.keyField());
    this.row("Tema", "Claro, oscuro o el de Windows.", this.themePicker());
    this.body.lastElementChild!.classList.add("wide");
    this.row("Letra de la terminal", "También con Ctrl + y Ctrl − dentro de la terminal; Ctrl 0 vuelve a la normal.", this.sizePicker());
    this.row("Efecto Mica", "Fondo translúcido de Windows 11 en el marco de la ventana. En Windows 10, en máquinas virtuales o sin tarjeta gráfica se queda el color sólido.", this.toggle(settings.mica, (v) => update({ mica: v })));
    this.row("Efectos animados", "El logo al arrancar, al conectar y si se corta la sesión, la llave de Bitwarden, el ✓ de las subidas y el movimiento de la isla de arriba. «Automático» los quita solo en máquinas virtuales, en PCs justos y si Windows tiene las animaciones desactivadas.", this.select(settings.effects || "auto", [["auto", "Automático"], ["on", "Siempre"], ["off", "Nunca"]], (v) => update({ effects: v })));
    const sudo = h("span.meta", null, "…");
    api.sudoInline().then((on) => (sudo.textContent = on ? "En una pestaña" : "En una ventana aparte")).catch(() => (sudo.textContent = "En una ventana aparte"));
    this.row("PowerShell como administrador", "Se abre en una pestaña si activas el sudo de Windows 11 en modo «En línea» (versión 24H2 o posterior; está en la configuración de Windows, buscando «sudo»). Windows sigue pidiendo confirmación cada vez. Si no, va en una ventana aparte.",
      h("div", { style: { display: "flex", gap: "8px", alignItems: "center" } }, sudo, h("button.btn.small", { onclick: () => api.openDevSettings().catch((e) => toast(errMsg(e), "error")) }, "Abrir en Windows")));
    this.row("Destacar comandos con un clic", "Un clic en un comando de la terminal lo destaca con su salida y apaga el resto; Esc vuelve.", this.toggle(settings.termBlocks, (v) => update({ termBlocks: v })));
    this.row("Terminal acelerado por la tarjeta gráfica", "Dibuja la terminal con la GPU (más fluido con mucha salida). «Automático» lo quita solo en máquinas virtuales y PCs sin tarjeta. Se aplica a las terminales nuevas.", this.select(settings.termGpu || "auto", [["auto", "Automático"], ["on", "Siempre"], ["off", "Nunca"]], (v) => update({ termGpu: v })));
    this.row("Modo demo (para vídeos)", "Enseña clientes, IP, equipos y usuarios ficticios en el árbol, las fichas y la salida de la terminal. Las conexiones de verdad siguen funcionando, pero no se pueden editar mientras está activo. Abre las pestañas después de activarlo.", this.toggle(!!settings.demoMode, async (v) => {
      update({ demoMode: v });
      document.body.classList.toggle("demo", v);
      await app.remote.reloadConns();
    }));
    this.row("Esconder el árbol al conectar", "La sesión ocupa todo el ancho. El árbol vuelve al acercar el ratón al borde izquierdo, y se deja fijo desde su menú «+» o con Ctrl+B.", this.toggle(settings.treeAuto !== false, (v) => { update({ treeAuto: v }); app.sidebar.sync(); }));
    this.row("Ruta automática", "Si no se llega directo a un equipo, prueba por los SSH del mismo cliente y recuerda la que funciona.", this.toggle(settings.autoRoute !== false, (v) => update({ autoRoute: v })));
    this.row("Filas del árbol", "Compacta enseña más equipos a la vez.", this.select(settings.rowHeight || "comfy", [["comfy", "Cómoda"], ["compact", "Compacta"]], (v) => update({ rowHeight: v })));
    this.row("Barra lateral", "También con Ctrl+B.", this.toggle(settings.sidebar, (v) => { update({ sidebar: v }); app.sidebar.setVisible(v); }));
    this.row("Mostrar archivos ocultos", "Archivos ocultos y de sistema en el explorador.", this.toggle(settings.showHidden, (v) => { update({ showHidden: v }); app.sidebar.refresh(); }));
    this.row("Seguir el final cada", "Con qué frecuencia se mira si el registro creció.", this.select(settings.logFollowSeconds, [[1, "1 segundo"], [2, "2 segundos"], [5, "5 segundos"], [10, "10 segundos"]], (v) => update({ logFollowSeconds: v })));
    this.row("Carpeta de datos", "Ajustes, conexiones (sin contraseñas), perfiles e historial local.", h("button.btn.small", { onclick: async () => {
      const d = await api.appDataDir();
      api.openWithSystem(d).catch(() => toast(d));
    } }, "Abrir carpeta"));
    const menuToggle = this.toggle(false, async (v) => {
      try {
        await api.contextMenuSet(v);
        toast(v ? "Añadido «Abrir con Drakode» al clic derecho del Explorador (en Windows 11, dentro de «Mostrar más opciones»)." : "Quitado del menú del Explorador", "info", 6000);
      } catch (e) {
        toast(errMsg(e), "error");
        menuToggle.checked = !v;
      }
    });
    api.contextMenuStatus().then((on) => (menuToggle.checked = on)).catch(() => {});
    this.row("«Abrir con Drakode» en el Explorador", "Clic derecho en archivos y carpetas. El instalador ya lo añade; aquí puedes quitarlo o volver a ponerlo.", menuToggle);
    // Drakode en el «Abrir con» de Windows para texto y PDF (se pone solo al instalar y al arrancar).
    const assoc = this.toggle(false, async (v) => {
      try {
        await api.fileAssocSet(v);
        toast(v ? "Drakode ya sale en «Abrir con» para .txt, .log, .cfg, .pdf… Para que sea el de siempre, pulsa «Elegir…»." : "Quitado de «Abrir con». No se volverá a poner solo.", "info", 7000);
      } catch (e) {
        toast(errMsg(e), "error");
        assoc.checked = !v;
      }
    });
    api.fileAssocStatus().then((on) => (assoc.checked = on)).catch(() => {});
    this.row("Drakode en «Abrir con» de Windows", "Para .txt, .log, .cfg, .conf, .sh, .ini, .json, .xml, .yaml, .md, .csv, .ps1, .py y .pdf. El instalador ya lo añade; aquí puedes quitarlo. Windows no deja que un programa se ponga solo como predeterminado: con «Elegir…» abres Aplicaciones predeterminadas, o haz clic derecho en un archivo › Abrir con › Elegir otra aplicación › Drakode › Siempre.",
      h("div", { style: { display: "flex", gap: "8px", alignItems: "center" } }, assoc, h("button.btn.small", { onclick: () => api.openDefaultApps().catch((e) => toast(errMsg(e), "error")) }, "Elegir…")));
    const name = h("input.input", { value: settings.userName, placeholder: "Tu usuario de Windows", style: { width: "220px" } }) as HTMLInputElement;
    name.onchange = () => update({ userName: name.value.trim() });
    this.row("Tu nombre", "Se usa en las plantillas ({{nombre}}).", name);
    this.row("Carpeta de fragmentos", settings.snippetsDir || "Documentos\\drakode-fragmentos (por defecto). Puedes llevarla a tus VMs.", h("button.btn.small", { onclick: async () => {
      const d = await openDialog({ directory: true, title: "Carpeta de fragmentos" });
      if (typeof d === "string") { update({ snippetsDir: d }); this.render(); }
    } }, "Cambiar…"));
  }

  private editorSection() {
    this.body.append(h("h2", null, "Editor"), h("p.desc", null, "Se aplica a todas las pestañas."));
    this.row("Tamaño de letra", "También con Ctrl+más y Ctrl+menos.", this.select(settings.fontSize, [11, 12, 13, 14, 15, 16, 18, 20].map((n) => [n, `${n} px`] as [number, string]), (v) => { update({ fontSize: v }); app.ws.applySettings(); }));
    this.row("Ajuste de línea", "Parte las líneas largas (Alt+Z). Los .md van aparte: ahí Alt+Z cambia solo los suyos.", this.toggle(settings.wrap, (v) => { update({ wrap: v }); app.ws.applySettings(); }));
    this.row("Mostrar espacios y tabulaciones", "Puntos y flechas donde hay espacios y tabulaciones; los espacios al final de la línea se marcan en rojo.", this.toggle(settings.showWhitespace, (v) => { update({ showWhitespace: v }); app.ws.applySettings(); }));
    this.row("Sangría", "Al pulsar Tab.", this.select(settings.insertSpaces ? "spaces" : "tabs", [["spaces", "Espacios"], ["tabs", "Tabulaciones"]], (v) => { update({ insertSpaces: v === "spaces" }); app.ws.applySettings(); }));
    this.row("Tamaño de la sangría", "", this.select(settings.tabSize, [[2, "2"], [4, "4"], [8, "8"]], (v) => { update({ tabSize: v }); app.ws.applySettings(); }));
    this.row("Final de línea de archivos nuevos", "Los archivos existentes conservan el suyo (CRLF o LF).", this.select(settings.defaultEol, [["auto", "Como Windows (CRLF)"], ["CRLF", "CRLF"], ["LF", "LF (Linux)"]], (v) => update({ defaultEol: v })));
    this.row("Formatear al guardar", "JSON, YAML y XML siempre; scripts de shell con shfmt y Python con ruff si están instalados.", this.toggle(settings.formatOnSave, (v) => update({ formatOnSave: v })));
    this.row("Revisar scripts con ShellCheck", "Subraya los fallos típicos de bash y sh mientras escribes.", this.toggle(settings.shellcheck, (v) => { update({ shellcheck: v }); app.ws.applySettings(); }));
    if (extra("lsp")) this.row("Errores en vivo y autocompletado (LSP)", "Para bash, Python y Rust, con el servidor de lenguaje de cada uno si está instalado.", this.toggle(settings.lsp, (v) => update({ lsp: v })));
    const tools = h("div.tools-list", { style: { display: "flex", flexDirection: "column", gap: "4px", alignItems: "flex-end" } }, "…");
    const NAMES: Record<string, string> = { shellcheck: "ShellCheck", shfmt: "shfmt", ruff: "ruff (Python)", "bash-language-server": "bash-language-server", pylsp: "pylsp (Python)", "pyright-langserver": "pyright (Python)", "rust-analyzer": "rust-analyzer" };
    const fillTools = () => api.ideTools().then((list) => {
      clear(tools);
      for (const t of list) {
        tools.appendChild(h("div", { style: { display: "flex", gap: "8px", alignItems: "center", fontSize: "12px" } },
          h("span", null, NAMES[t.name] || t.name),
          h("span.meta", { "data-tip": t.path || undefined }, t.path ? "instalado" : "no instalado"),
          !t.path && t.downloadable ? h("button.btn.small", { onclick: async () => {
            try {
              toast(`Descargando ${NAMES[t.name]}…`);
              await api.ideToolInstall(t.name);
              toast(`${NAMES[t.name]} instalado`);
              fillTools();
            } catch (e) {
              toast(errMsg(e), "error", 8000);
            }
          } }, "Descargar") : null));
      }
    }).catch(() => {});
    fillTools();
    this.row("Herramientas del IDE", "Las descargadas van a la carpeta «herramientas» de Drakode. bash-language-server y pyright se instalan con npm; pylsp y ruff con pip.", tools);
  }

  private knownHosts() {
    const kh = h("div", { style: { width: "100%" } }, "…");
    const fillKh = () => api.knownHostsList().then((list) => {
      clear(kh);
      if (!list.length) kh.appendChild(h("div.side-note", { style: { padding: "0" } }, "Aún no hay huellas guardadas."));
      for (const k of list) {
        kh.appendChild(h("div.kh-row", null,
          h("div", null, h("b", null, k.host), k.client ? h("span.meta", null, ` · ${clientLabel(k.client)}`) : null, k.conns.length ? h("div.meta", null, k.conns.join(", ")) : null),
          h("div.fp.mono", null, k.fingerprint),
          h("button.btn.small", { "data-tip": "La próxima vez que conectes se volverá a preguntar", onclick: async () => {
            if (!(await confirm(`¿Olvidar la huella de ${k.host}?`, "La próxima conexión pedirá confirmar la huella otra vez.", "Olvidar"))) return;
            await api.knownHostsRemove(k.host, k.client).catch((e) => toast(errMsg(e), "error"));
            fillKh();
          } }, "Olvidar")));
      }
    }).catch((e) => (kh.textContent = errMsg(e)));
    fillKh();
    this.body.append(h("h3.sh3", null, "Huellas de los servidores (known_hosts)"),
      h("p.desc", null, "La huella identifica a cada servidor. Si cambia, Drakode avisa antes de conectar. Olvida aquí la de un equipo reinstalado. Cada cliente tiene la suya, aunque dos usen la misma IP."), kh);
  }

  /** 1.6: funciones que no se ven salvo que se activen aquí (la pantalla principal queda limpia). */
  private advanced() {
    this.body.append(h("h2", null, "Avanzado"), h("p.desc", null, "Funciones que la mayoría no necesita. Están escondidas para que la pantalla quede limpia; actívalas si las usas."));
    for (const [k, label, desc] of EXTRAS) {
      this.row(label, desc, this.toggle(extra(k), (v) => {
        update({ extras: { ...settings.extras, [k]: v } });
        if (k === "lsp" || k === "f12") toast("Se aplica a las pestañas que abras a partir de ahora");
        refreshChrome();
      }));
    }
  }

  /** 1.6: copia de toda la configuración e informe de errores. */
  private backupSection() {
    this.body.append(h("h2", null, "Copia y errores"), h("p.desc", null, "Toda la configuración de Drakode en un archivo (ajustes, conexiones, comandos guardados, perfiles de logs, filtros y fragmentos), para otro PC o para no perderla. Nunca lleva contraseñas."));
    this.row("Exportar la configuración", "Un solo archivo .json.", h("button.btn.small", { onclick: () => import("./configio").then((m) => m.exportConfig()) }, "Exportar…"));
    this.row("Importar la configuración", "Antes de importar se hace una copia de la actual.", h("button.btn.small", { onclick: () => import("./configio").then((m) => m.importConfig()) }, "Importar…"));
    // 1.7: sincronizar con una carpeta compartida entre el PC y la máquina virtual.
    this.body.append(h("h3.sh3", null, "Sincronizar con una carpeta"));
    {
      const where = h("span.meta.mono", { style: { fontSize: "11.5px", overflowWrap: "anywhere" } }, settings.syncDir || "Sin sincronizar");
      const set = async (dir: string) => {
        update({ syncDir: dir });
        where.textContent = dir || "Sin sincronizar";
        this.render();
        if (dir) (await import("./foldersync")).check("manual");
      };
      this.row("Carpeta compartida", "Pon la misma carpeta en el PC y en la máquina virtual (carpeta compartida de la MV, OneDrive…). Drakode guarda ahí la configuración al cambiar algo y carga la más nueva al arrancar o al volver a la ventana. Si cambió en los dos, pregunta en vez de pisar. Nunca lleva contraseñas.",
        h("div", { style: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap", justifyContent: "flex-end", maxWidth: "420px" } },
          where,
          h("button.btn.small", { onclick: async () => {
            const p = await openDialog({ title: "Carpeta compartida para sincronizar", directory: true });
            if (typeof p === "string") await set(p);
          } }, "Elegir…"),
          settings.syncDir ? h("button.btn.small", { onclick: () => import("./foldersync").then((m) => m.check("manual")) }, "Sincronizar ahora") : null,
          settings.syncDir ? h("button.btn.small", { onclick: () => set("") }, "Quitar") : null));
    }
    this.body.append(h("h3.sh3", null, "Informe de errores"));
    this.row("Informe de errores", "Junta versión, Windows, el registro de diagnóstico y los últimos errores, sin contraseñas ni datos de Bitwarden. Se guarda en un .txt y se copia al portapapeles para mandarlo.", h("button.btn.small", { onclick: () => import("./report").then((m) => m.bugReport()) }, "Crear informe"));
  }

  private connections() {
    this.body.append(h("h2", null, "Conexiones"), h("p.desc", null, "Drakode guarda nombre, IP, puerto, usuario, carpeta y túneles. La contraseña se pide al conectar y no se guarda en disco; mientras Drakode está abierto se recuerda en memoria para reconectar con Enter, y se olvida al desconectar."));
    {
      // 1.6: árbol común del equipo (solo lectura) + el personal de cada uno.
      const where = h("span.meta.mono", { style: { fontSize: "11.5px", overflowWrap: "anywhere" } }, settings.teamFile || "Sin árbol común");
      const set = async (path: string) => {
        update({ teamFile: path });
        where.textContent = path || "Sin árbol común";
        await app.remote.loadTeam(false);
        app.sidebar.connsChanged();
      };
      this.row("Árbol común del equipo", "Un archivo de conexiones compartido (carpeta de red, OneDrive o Teams) que todos ven en «Equipo» y nadie puede cambiar desde Drakode. Tus conexiones siguen en «Personal». Para crearlo: Conexiones › + › Exportar conexiones y guárdalo en la carpeta compartida.", h("div", { style: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap", justifyContent: "flex-end", maxWidth: "420px" } },
        where,
        h("button.btn.small", { onclick: async () => {
          const p = await openDialog({ title: "Archivo del árbol común", filters: [{ name: "Conexiones de Drakode", extensions: ["json"] }] });
          if (typeof p === "string") await set(p);
        } }, "Elegir…"),
        settings.teamFile ? h("button.btn.small", { onclick: () => app.remote.loadTeam(false).then(() => app.sidebar.connsChanged()) }, "Volver a leer") : null,
        settings.teamFile ? h("button.btn.small", { onclick: () => set("") }, "Quitar") : null));
    }
    this.row("Nombres en formato título", "En el árbol y en las pestañas: «AYTO A CORUÑA» se ve «Ayto a Coruña». Siglas como MX-ONE o MiCC se respetan. No cambia el nombre guardado.", this.toggle(settings.titleCase !== false, (v) => { update({ titleCase: v }); app.sidebar.connsChanged(); app.ws.active?.group?.renderTabs(); }));
    {
      const keep = h("input.input", { value: settings.titleCaseKeep || "", placeholder: "p. ej. OAS, SBC, CPD", style: { width: "260px" }, spellcheck: false }) as HTMLInputElement;
      keep.onchange = () => { update({ titleCaseKeep: keep.value }); app.sidebar.connsChanged(); };
      this.row("Palabras que se dejan como están", "Separadas por comas (siglas propias de clientes).", keep);
    }
    this.row("Archivos: actualizar solo", "Vuelve a leer las carpetas de los dos paneles mientras se ven.", this.select(settings.sftpAutoRefresh ?? 10, [[0, "No"], [5, "Cada 5 s"], [10, "Cada 10 s"], [30, "Cada 30 s"]], (v) => update({ sftpAutoRefresh: v })));
    this.row("Cerrar por inactividad", "Si no tocas Drakode en este tiempo, se bloquea Bitwarden y se cierran las sesiones SSH y de escritorio remoto (las pestañas se quedan para reconectar).", this.select(settings.idleMinutes || 0, [[0, "Nunca"], [15, "15 minutos"], [30, "30 minutos"], [60, "1 hora"], [120, "2 horas"], [240, "4 horas"]], (v) => { update({ idleMinutes: v }); import("./idle").then((m) => m.startIdle()); }));
    this.row("Mantener viva la sesión", "Manda un aviso al servidor cada cierto tiempo para que no corte la conexión por inactividad. Cada conexión puede llevar el suyo (al editarla).", this.select(settings.keepAlive, [[0, "No"], [15, "Cada 15 s"], [30, "Cada 30 s"], [60, "Cada minuto"], [120, "Cada 2 minutos"]], (v) => update({ keepAlive: v })));
    this.row("Ratón como PuTTY", "En la terminal, seleccionar copia y el clic derecho pega. El menú queda en Ctrl+clic derecho y en el botón ⋯.", this.toggle(settings.puttyMouse, (v) => update({ puttyMouse: v })));
    this.row("Avisar antes de pegar varias líneas", "Para no lanzar varios comandos sin querer.", this.toggle(settings.confirmPaste, (v) => update({ confirmPaste: v })));
    this.row("Al abrir Drakode, volver a abrir las sesiones", "Las terminales, escritorios y webs que tenías abiertos al cerrar (reconectando; Bitwarden da las contraseñas).", this.select(settings.restoreTabs || "ask", [["ask", "Preguntar"], ["always", "Siempre"], ["never", "Nunca"]], (v) => update({ restoreTabs: v })));
    this.row("Ctrl+Tab entre pestañas del mismo cliente", "Salta solo entre las del cliente de la pestaña activa (MX-ONE, MiCC, web…). Si mantienes Ctrl, las ves en miniatura y entras al soltar. Ctrl+AvPág / Ctrl+RePág recorren todas.", this.toggle(settings.tabCycleClient !== false, (v) => update({ tabCycleClient: v })));
    this.row("Reconectar sola si se corta", "La terminal vuelve a conectar en la misma pestaña (2 s, 5 s, 10 s…) sin perder lo que había en pantalla.", this.toggle(settings.autoReconnect, (v) => update({ autoReconnect: v })));
    this.row("Escritorio remoto", "En una pestaña de Drakode (se adapta al tamaño, portapapeles, Ctrl+Alt+Supr…) o con el Escritorio remoto de Windows (mstsc).", this.select(settings.rdpMode, [["tab", "En una pestaña"], ["mstsc", "Con mstsc"]], (v) => update({ rdpMode: v })));
    this.row("mstsc en grande", "Cómo sale el Escritorio remoto de Windows: en el monitor donde está Drakode, a pantalla completa o maximizado.", this.select(settings.rdpExternal || "full", [["full", "Pantalla completa"], ["max", "Maximizado"]], (v) => update({ rdpExternal: v })));
    this.row("Si falla el escritorio integrado, abrir mstsc", "Avisa del motivo y abre el Escritorio remoto de Windows por el mismo camino (túnel incluido).", this.toggle(settings.rdpFallback !== false, (v) => update({ rdpFallback: v })));
    this.row("Escritorio remoto con poco ancho de banda", "Para VPN lentas: sin fondo de escritorio, temas ni animaciones y sin HiDPI; el equipo remoto manda mucho menos. También se puede activar en cada sesión (menú ⋯).", this.toggle(!!settings.rdpLowBandwidth, (v) => update({ rdpLowBandwidth: v })));
    this.row("Quién más está dentro", "Al entrar por SSH, dice si hay otra persona conectada a ese equipo y desde dónde.", this.toggle(settings.whoInside !== false, (v) => update({ whoInside: v })));
    this.row("La última vez en este equipo", "Al entrar por SSH, enseña abajo la carpeta donde estabas y tus últimos comandos. Se va al empezar a escribir.", this.toggle(settings.lastTime !== false, (v) => update({ lastTime: v })));
    this.row("Mirar el equipo al entrar", "Mira una vez si hay un disco casi lleno o un servicio caído, y solo lo dice si encuentra algo. Ejecuta en el equipo dos órdenes que solo leen: df y systemctl --failed.", this.toggle(!!settings.lookAround, (v) => update({ lookAround: v })));
    this.row("Avisar cuando acaba un comando largo", "Si ha tardado más de un minuto y estás en otra pestaña.", this.toggle(settings.longDone !== false, (v) => update({ longDone: v })));
    this.row("Sonido del escritorio remoto", "Lo que suena en el equipo remoto se oye aquí. Se puede quitar en cada sesión (menú ⋯). Con poco ancho de banda no se manda.", this.toggle(settings.rdpSound !== false, (v) => update({ rdpSound: v })));
    this.row("Escritorio remoto nítido en pantallas HiDPI", "Pide la resolución real de la pantalla y la escala de Windows (125 %, 150 %…). Desactívalo si la conexión es lenta.", this.toggle(settings.rdpHiDpi, (v) => update({ rdpHiDpi: v })));
    this.row("Webs de los equipos", "En una pestaña de Drakode (por el SSH del cliente, cookies separadas por cliente, certificados recordados) o en el navegador de Windows.", this.select(settings.webMode, [["tab", "En una pestaña"], ["browser", "En el navegador"]], (v) => update({ webMode: v })));
    {
      const where = h("span.meta.mono", { style: { fontSize: "11.5px" } }, settings.webDownloads || "Descargas\\Drakode");
      this.row("Descargas y capturas web", "Dentro, una carpeta por cliente.", h("div", { style: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap", justifyContent: "flex-end", maxWidth: "420px" } },
        where,
        h("button.btn.small", { onclick: async () => {
          const { open } = await import("@tauri-apps/plugin-dialog");
          const d = await open({ directory: true, title: "Carpeta para descargas y capturas web" });
          if (typeof d === "string") { update({ webDownloads: d }); where.textContent = d; }
        } }, "Cambiar…"),
        settings.webDownloads ? h("button.btn.small", { onclick: () => { update({ webDownloads: "" }); where.textContent = "Descargas\\Drakode"; } }, "Por defecto") : null));
    }
    this.row("Colorear la salida de la terminal", "Títulos en azul, IPs en verde, errores en rojo y el comando en amarillo (como MobaXterm). No toca programas que ya usan colores.", this.toggle(settings.termHighlight, (v) => update({ termHighlight: v })));
    this.row("Pasar solo las páginas «--More--»", "Para listados largos de MX-ONE sin pulsar espacio a cada página.", this.select(settings.autoMore, [["mxone", "Solo en MX-ONE"], ["all", "En todos los equipos"], ["off", "No"]], (v) => update({ autoMore: v })));
    this.row("Registro de sesión", "Guarda todo lo que pasa en cada terminal: un archivo por cliente, equipo y día, con la hora en cada línea.", this.toggle(settings.sessionLog, (v) => { update({ sessionLog: v }); this.render(); }));
    if (settings.sessionLog) {
      const where = h("span", null, "…");
      import("./terminal").then((m) => m.sessionLogDir()).then((d) => (where.textContent = d)).catch(() => {});
      this.row("Carpeta de los registros", "", h("div", { style: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap", justifyContent: "flex-end", maxWidth: "420px" } },
        h("span.meta.mono", { style: { fontSize: "11.5px" } }, where),
        h("button.btn.small", { onclick: async () => {
          const d = await import("./terminal").then((m) => m.sessionLogDir());
          await api.createDir(d).catch(() => {});
          api.openWithSystem(d).catch(() => toast(d));
        } }, "Abrir"),
        h("button.btn.small", { onclick: async () => {
          const d = await openDialog({ directory: true, title: "Carpeta de los registros de sesión" });
          if (typeof d === "string") { update({ sessionLogDir: d }); this.render(); }
        } }, "Cambiar…")));
    }

    this.body.append(h("h3.sh3", null, "Usuario por tipo de equipo"),
      h("p.desc", null, "Al crear una conexión, el usuario se rellena solo según el tipo (por ejemplo, todas las MX-ONE con el mismo)."));
    for (const [kind, label] of Object.entries(KIND_LABEL)) {
      const inp = h("input.input", { value: settings.userByKind[kind] || "", placeholder: "sin usuario por defecto", style: { width: "220px" }, spellcheck: false }) as HTMLInputElement;
      inp.onchange = () => {
        const m = { ...settings.userByKind };
        if (inp.value.trim()) m[kind] = inp.value.trim();
        else delete m[kind];
        update({ userByKind: m });
      };
      this.row(label, "", inp);
    }

    // ----- 1.4: protección en producción -----
    this.body.append(h("h3.sh3", null, "Equipos en producción"),
      h("p.desc", null, "En las conexiones marcadas «Equipo en producción», la terminal pide confirmación antes de mandar un comando que coincida con alguna de estas expresiones regulares (una por línea; # para comentarios). Vacío = la lista de partida."));
    const danger = h("textarea.input.mono", { rows: 7, spellcheck: false, style: { height: "auto", padding: "8px 10px", width: "100%" }, placeholder: DEFAULT_DANGEROUS.join("\n") }) as HTMLTextAreaElement;
    danger.value = settings.dangerousCommands || "";
    danger.onchange = () => update({ dangerousCommands: danger.value });
    this.body.append(danger, h("div", { style: { display: "flex", gap: "8px", margin: "6px 0 0" } },
      h("button.btn.small", { onclick: () => { danger.value = DEFAULT_DANGEROUS.join("\n"); update({ dangerousCommands: danger.value }); } }, "Poner la lista de partida para editarla")));

    // ----- 1.4: copia de configuración -----
    this.body.append(h("h3.sh3", null, "Copia de configuración"),
      h("p.desc", null, "Clic derecho en una conexión › «Copia de configuración»: baja estos archivos o carpetas del servidor y guarda la salida de estos comandos en <carpeta>\\<cliente>\\<equipo>\\<fecha>, con un resumen.txt. Las rutas que no existan solo se apuntan. Revisa la lista de cada tipo de equipo."));
    const bdir = h("span.meta.mono", { style: { fontSize: "11.5px" } }, settings.backupDir || "Documentos\\Drakode\\copias");
    this.row("Carpeta de las copias", "", h("div", { style: { display: "flex", gap: "6px", alignItems: "center" } }, bdir,
      h("button.btn.small", { onclick: async () => {
        const d = await openDialog({ directory: true, title: "Carpeta de las copias de configuración" });
        if (typeof d === "string") { update({ backupDir: d }); this.render(); }
      } }, "Cambiar…"),
      settings.backupDir ? h("button.btn.small", { onclick: () => { update({ backupDir: "" }); this.render(); } }, "Por defecto") : null));
    for (const [kind, label] of Object.entries(KIND_LABEL)) {
      const cfg = backupCfg(kind as keyof typeof KIND_LABEL);
      const ta = (v: string[], ph: string) => {
        const t = h("textarea.input.mono", { rows: 4, spellcheck: false, placeholder: ph, style: { height: "auto", padding: "6px 8px", width: "100%" } }) as HTMLTextAreaElement;
        t.value = v.join("\n");
        return t;
      };
      const paths = ta(cfg.paths, "Una ruta por línea, p. ej. /etc/hosts");
      const cmds = ta(cfg.commands, "Un comando por línea (solo lectura: se guarda su salida)");
      const save = () => {
        const m = { ...(settings.backupByKind || {}) };
        m[kind] = { paths: paths.value.split("\n").map((x) => x.trim()).filter(Boolean), commands: cmds.value.split("\n").map((x) => x.trim()).filter(Boolean) };
        update({ backupByKind: m });
      };
      paths.onchange = save;
      cmds.onchange = save;
      this.body.append(h("div.box", { style: { display: "flex", flexDirection: "column", gap: "6px", marginBottom: "8px" } },
        h("div", { style: { display: "flex", alignItems: "center" } }, h("b", { style: { flexGrow: "1" } }, label),
          h("button.btn.small", { onclick: () => {
            const m = { ...(settings.backupByKind || {}) };
            delete m[kind];
            update({ backupByKind: m });
            this.render();
          } }, "Lista de partida")),
        h("div.frow2", null, h("label.field-label", { style: { flexGrow: "1", minWidth: "0" } }, "Archivos y carpetas", paths), h("label.field-label", { style: { flexGrow: "1", minWidth: "0" } }, "Comandos", cmds))));
    }

    this.body.append(h("h3.sh3", null, "Tus conexiones"));
    this.body.appendChild(h("div", { style: { display: "flex", flexWrap: "wrap", gap: "8px", margin: "0 0 10px" } },
      h("button.btn", { onclick: async () => { await app.remote.editConnection(); this.render(); } }, "Nueva conexión"),
      h("button.btn", { onclick: async () => { const m = await import("./connections"); await m.importConns(); this.render(); } }, "Importar…"),
      h("button.btn", { onclick: async () => { const m = await import("./connections"); await m.exportConns(); } }, "Exportar…"),
      h("button.btn", { onclick: () => import("./tunnelspanel").then((m) => m.openTunnels()) }, "Túneles…")));
    const box = h("div.box");
    if (!app.remote.conns.length) box.appendChild(h("div.side-note", null, "Aún no hay conexiones."));
    for (const c of app.remote.conns) {
      const proto = c.protocol || "ssh";
      const detail = proto === "web" ? c.url : proto === "cred" ? c.user : `${c.user ? c.user + "@" : ""}${c.host}${c.port ? ":" + c.port : ""}`;
      box.appendChild(h("div", { style: { display: "flex", alignItems: "center", gap: "10px" } },
        h(`span.dot${app.remote.connected.has(c.id) ? ".on" : ""}`),
        h("div", { style: { flexGrow: "1", display: "flex", flexDirection: "column", minWidth: "0" } }, h("b", null, c.name),
          h("span", { style: { fontSize: "12px", color: "var(--muted)" } }, `${c.group ? c.group + " · " : ""}${PROTO_LABEL[proto]} · ${detail}`)),
        h("button.btn.small", { onclick: async () => { await app.remote.editConnection(c); this.render(); } }, "Editar")));
    }
    this.body.appendChild(box);
  }

  /** 1.5.2: prueba de conexión y pruebas automáticas (fuera de la pantalla principal). */
  private tests() {
    const env = settings.testEnv;
    const line = (label: string, t: { host: string; port: number; user: string }) =>
      h("span", { style: { fontSize: "12px", color: "var(--muted)" } }, `${label}: ${t.host ? `${t.user ? t.user + "@" : ""}${t.host}:${t.port}` : "sin rellenar"}`);
    this.body.append(h("h2", null, "Pruebas"),
      h("p.desc", null, "Comprueba Drakode contra tu entorno de pruebas (un Linux por SSH/SFTP, un Windows por escritorio remoto y una web). Las pruebas abren las pestañas de verdad para que veas cada paso y dejan un informe CSV en Documentos\\Drakode\\pruebas."),
      h("div.box", null,
        h("div", { style: { display: "flex", alignItems: "center", gap: "10px" } },
          h("div", { style: { flexGrow: "1", display: "flex", flexDirection: "column", gap: "2px" } }, h("b", null, "Prueba de conexión"),
            line("Linux", env.linux), line("Windows", env.rdp), line("Web", env.web)),
          h("button.btn.primary", { onclick: () => import("./pruebas").then((m) => m.openTestDialog()) }, "Abrir…"))),
      // 1.9.1: auditoría completa con nota (editor frente a Notepad++, pestañas, ventana, terminal, portapapeles).
      h("div.box", null,
        h("div", { style: { display: "flex", alignItems: "center", gap: "10px" } },
          h("div", { style: { flexGrow: "1", display: "flex", flexDirection: "column" } }, h("b", null, "Auditoría completa con nota"),
            h("span", { style: { fontSize: "12px", color: "var(--muted)" } }, "Prueba sola el editor frente a Notepad++, las pestañas, la ventana grande y pequeña, la terminal, copiar y pegar y PowerShell. Deja un informe con nota sobre 100 y lo que falla o falta. No necesita el entorno de pruebas.")),
          h("button.btn.primary", { onclick: () => import("./auditoria").then((m) => m.abrirAuditoria()) }, "Empezar…"))),
      h("div.box", null,
        h("div", { style: { display: "flex", alignItems: "center", gap: "10px" } },
          h("div", { style: { flexGrow: "1", display: "flex", flexDirection: "column" } }, h("b", null, "Informes anteriores"),
            h("span", { style: { fontSize: "12px", color: "var(--muted)" } }, "Cada tanda de pruebas deja su carpeta con el CSV y las capturas de lo que falló.")),
          h("button.btn.small", { onclick: async () => {
            const base = `${await api.documentsDir()}\\Drakode\\pruebas`;
            await api.createDir(base).catch(() => {});
            api.openWithSystem(base).catch((e) => toast(errMsg(e), "error"));
          } }, "Abrir carpeta"),
          h("button.btn.small", { onclick: () => import("./pruebas").then((m) => m.closeTestTabs()) }, "Cerrar pestañas de prueba"))));
    // 1.7: prueba de Bitwarden (sin enseñar contraseñas).
    const bwOut = h("div.bw-check");
    this.body.append(h("div.box", null,
      h("div", { style: { display: "flex", alignItems: "center", gap: "10px" } },
        h("div", { style: { flexGrow: "1", display: "flex", flexDirection: "column" } }, h("b", null, "Prueba de Bitwarden"),
          h("span", { style: { fontSize: "12px", color: "var(--muted)" } }, "Comprueba la CLI, el desbloqueo, la sincronización y, para cada conexión enlazada, que su entrada existe, es de ese equipo y tiene contraseña. No enseña ninguna contraseña.")),
        h("button.btn.small", { onclick: () => import("./pruebas").then((m) => m.bitwardenTest(bwOut)) }, "Probar")),
      bwOut));
  }

  private async about() {
    const v = await api.version().catch(() => "");
    // Mientras tanto se ha ido a otra sección (o se ha vuelto a pintar esta).
    if (this.section !== "acerca" || this.body.childElementCount) return;
    this.body.append(
      h("h2", null, `Drakode ${v}`),
      h("p.desc", null, "Editor ligero con archivos remotos SFTP, historial local y visor de registros con perfiles Mitel."),
      h("div.box", null,
        h("div", { style: { display: "flex", alignItems: "center", gap: "10px" } },
          h("div", { style: { flexGrow: "1", display: "flex", flexDirection: "column" } }, h("b", null, "Actualizaciones"),
            h("span", { style: { fontSize: "12px", color: "var(--muted)" } }, "Al arrancar se mira si hay una versión nueva en GitHub. Antes de instalarla se comprueba su firma.")),
          this.toggle(settings.autoUpdate, (v) => update({ autoUpdate: v })),
          h("button.btn.small", { onclick: () => import("./updates").then((m) => m.checkForUpdates(true)) }, "Buscar ahora"),
          h("button.btn.small", { onclick: () => import("./updates").then((m) => m.goBackVersion()) }, "Volver a la versión anterior…"))),
      h("div.box", null,
        h("b", null, "Atajos principales"),
        h("div", { style: { display: "grid", gridTemplateColumns: "180px 1fr", gap: "6px 12px", fontSize: "12.5px" } },
          ...[
            ["Ctrl+P", "Abrir rápido"], ["Ctrl+E", "Archivos remotos / volver al editor"], ["Ctrl+S", "Guardar (y subir si es remoto)"],
            ["Ctrl+F / Ctrl+H", "Buscar / reemplazar"], ["Ctrl+D", "Comparar con…"], ["Ctrl+Mayús+H", "Historial local"],
            ["Ctrl+Alt+S", "Guardar todo"], ["F3 / Mayús+F3", "Buscar siguiente / anterior"],
            ["Ctrl+L", "Borrar línea (en el editor)"], ["Ctrl+U / Ctrl+Mayús+U", "minúsculas / MAYÚSCULAS"],
            ["Ctrl+Alt+D", "Insertar fecha y hora"], ["Alt+J", "Seleccionar la siguiente igual (varios cursores)"],
            ["Ctrl+/", "Comentar / descomentar"], ["Mayús+Alt+↓ / Alt+↑↓", "Duplicar / mover la línea"],
            ["Ctrl + rueda", "Tamaño de letra"], ["Clic derecho (editor)", "Menú de edición"],
            ["Ctrl+\\", "Dividir el editor"], ["Ctrl+Mayús+V", "Markdown: código, dividido o vista"], ["Ctrl+Mayús+L", "Filtrar líneas (registros)"],
            ["F8", "Buscar fallos (registros)"], ["Alt+Z", "Ajuste de línea"], ["Ctrl+G", "Ir a la línea"],
            ["F5 / F6 / F7 / F2 / Supr", "Subir / bajar / carpeta / renombrar / eliminar (archivos remotos)"],
            ["F5 / Mayús+F5 / Ctrl+J", "Ejecutar script / detener / panel de salida"],
            ["Ctrl+Mayús+F", "Buscar y reemplazar en la carpeta"], ["Ctrl+Mayús+I", "Fragmentos y plantillas"],
            ["Ctrl+Mayús+K", "Conexiones y conexión rápida (usuario@ip)"], ["Ctrl+Mayús+S (archivos)", "Sincronizar carpetas"], ["Ctrl+Mayús+T", "Reabrir la pestaña cerrada"],
            ["Mayús+Alt+F", "Formatear JSON, YAML o XML"], ["F11", "Pantalla completa (terminal) / modo concentración"], ["Ctrl+Mayús+F11", "Restaurar el tamaño de la ventana"],
            ["Ctrl+F2 / F2", "Marcador en el log / siguiente marcador"],
            ["Ctrl+B", "Plegar o abrir el panel lateral"], ["Ctrl+Alt+T", "Terminal PowerShell"],
            ["Ctrl+Mayús+D", "Duplicar la terminal"], ["Ctrl+F (terminal)", "Buscar en la terminal"],
          ].flatMap(([k, d]) => [h("code", null, k), h("span", null, d)]))),
      this.placesBox(),
      h("div.box", null,
        h("b", null, "Diagnóstico"),
        h("p.desc", { style: { margin: "0" } }, "Si algo va lento, Drakode anota aquí las operaciones que tardaron más de 1,5 s. Mándame este archivo si vuelve a pasar."),
        h("div", { style: { fontSize: "12.5px" } }, startupTimes()
          ? `Arranque de esta vez: ventana lista en ${fmtNum(startupTimes()!.total)} ms (objetivo: menos de 1 s).`
          : "Arranque: aún midiendo…"),
        h("div", { class: "mono", style: { whiteSpace: "pre-wrap", fontSize: "12px" } }, slowCalls.length ? slowCalls.slice(-10).join("\n") : "Nada lento en esta sesión."),
        h("div", null, h("button.btn.small", { onclick: async () => {
          const p = await api.diagPath();
          const st = await api.stat(p).catch(() => null);
          if (!st?.exists) return toast("Aún no hay nada anotado");
          import("@tauri-apps/plugin-opener").then(({ revealItemInDir }) => revealItemInDir(p)).catch(() => toast(p));
        } }, "Mostrar el archivo de diagnóstico"))),
    );
  }

  /** Dónde guarda Drakode sus cosas y el modo portable. */
  private placesBox() {
    const box = h("div.box", null, h("b", null, "Dónde guarda Drakode sus datos"));
    const grid = h("div", { style: { display: "grid", gridTemplateColumns: "150px 1fr auto", gap: "6px 12px", fontSize: "12.5px", alignItems: "center" } });
    box.appendChild(grid);
    const open = (p: string) => api.openWithSystem(p).catch(() => toast(p));
    api.appPaths().then((p) => {
      const line = (label: string, path: string) => grid.append(h("span", null, label), h("code", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, title: path }, path), h("button.btn.small", { onclick: () => open(path) }, "Abrir"));
      line("Ajustes y conexiones", p.data);
      line("Copias de seguridad", p.backups);
      line("Caché (se limpia sola)", p.cache);
      box.appendChild(h("p.desc", { style: { margin: "4px 0 0" } }, p.portable
        ? "Estás usando Drakode en modo portable: todo se guarda en la carpeta «datos» junto al programa."
        : "La caché se borra sola a los 3 días y las copias de seguridad a los 60."));
      if (!p.portable) {
        box.appendChild(h("div", null, h("button.btn.small", { onclick: () => this.makePortable() }, "Crear copia portable…")));
      }
    }).catch(() => {});
    return box;
  }

  private async makePortable() {
    const dir = await openDialog({ directory: true, title: "Carpeta para Drakode portable (por ejemplo, un USB)" });
    if (typeof dir !== "string") return;
    const copy = await ask<boolean | null>("¿Llevar también tus ajustes y conexiones?", "Se copian los ajustes, las conexiones (sin contraseñas) y los perfiles. El historial y las copias de seguridad no.",
      [{ label: "Cancelar", value: null }, { label: "Solo el programa", value: false }, { label: "Sí, copiarlos", value: true, primary: true }], null);
    if (copy === null) return;
    try {
      const exe = await api.portableCreate(dir, copy);
      toast(`Listo: ${exe}. Ábrelo desde ahí y guardará todo en la carpeta «datos» de al lado.`, "info", 9000);
      import("@tauri-apps/plugin-opener").then(({ revealItemInDir }) => revealItemInDir(exe)).catch(() => {});
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  // ----- perfiles -----

  private markDirty() {
    this.dirtyProfiles = true;
    this.group?.renderTabs();
  }

  private newProfile() {
    this.profiles.push({ id: `p${Date.now().toString(36)}`, name: "Perfil nuevo", description: "", rules: { paths: [], connKinds: [] }, groups: [] });
    this.selProfile = this.profiles.length - 1;
    this.markDirty();
    this.render();
  }

  private async importProfiles() {
    const p = await openDialog({ filters: [{ name: "Perfiles de Drakode", extensions: ["json"] }] });
    if (typeof p !== "string") return;
    try {
      const doc = await api.readText(p);
      const data = JSON.parse(doc.text.replace(/^\uFEFF/, ""));
      const list: Profile[] = Array.isArray(data) ? data : [data];
      for (const np of list) {
        if (!np.name || !Array.isArray(np.groups)) throw new Error("El archivo no tiene el formato de perfiles de Drakode");
        np.rules = np.rules || { paths: [], connKinds: [] };
        const i = this.profiles.findIndex((x) => x.id === np.id);
        if (i >= 0) this.profiles[i] = np;
        else this.profiles.push(np);
      }
      this.markDirty();
      this.render();
      toast(`Importados ${list.length} perfiles. Pulsa «Guardar perfil» para conservarlos.`);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  private async exportProfiles() {
    const path = await saveDialog({ defaultPath: "perfiles-drakode.json", filters: [{ name: "JSON", extensions: ["json"] }] });
    if (!path) return;
    try {
      await api.writeText(path, JSON.stringify(this.profiles, null, 2), "utf-8", "CRLF");
      toast("Perfiles exportados");
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  private profileEditor() {
    const p = this.profiles[this.selProfile];
    if (!p) {
      this.body.appendChild(h("p", null, "No hay perfiles."));
      return;
    }
    const name = h("input.input", { value: p.name, style: { fontSize: "18px", fontWeight: "600", height: "40px", maxWidth: "520px" } }) as HTMLInputElement;
    name.oninput = () => { p.name = name.value; this.markDirty(); };
    const desc = h("input.input", { value: p.description, placeholder: "Para qué sirve este perfil" }) as HTMLInputElement;
    desc.oninput = () => { p.description = desc.value; this.markDirty(); };

    this.body.append(
      h("div", { style: { display: "flex", gap: "8px", alignItems: "center", marginBottom: "8px" } }, name, h("span.grow"),
        h("button.btn.small", { onclick: () => {
          const copy: Profile = JSON.parse(JSON.stringify(p));
          copy.id = `p${Date.now().toString(36)}`;
          copy.name = `${p.name} (copia)`;
          this.profiles.push(copy);
          this.selProfile = this.profiles.length - 1;
          this.markDirty();
          this.render();
        } }, "Duplicar"),
        h("button.btn.small.danger", { onclick: async () => {
          if (!(await confirm(`¿Borrar el perfil «${p.name}»?`, "", "Borrar", true))) return;
          this.profiles.splice(this.selProfile, 1);
          this.selProfile = 0;
          this.markDirty();
          this.render();
        } }, "Borrar")),
      h("div", { style: { marginBottom: "16px" } }, desc),
    );

    // Cuándo se usa
    const rules = h("div.box", { "aria-label": "Cuándo se usa" }, h("h3", null, "Cuándo se usa este perfil"));
    const paths = h("div.chips");
    const renderPaths = () => {
      clear(paths);
      p.rules.paths.forEach((g, i) => {
        if (i) paths.appendChild(h("span", { style: { color: "var(--muted)", fontSize: "12px" } }, "o"));
        paths.appendChild(h("span.tag", null, g, h("button", { "aria-label": "Quitar", onclick: () => { p.rules.paths.splice(i, 1); this.markDirty(); renderPaths(); } }, "×")));
      });
      const add = h("input.input.mono", { placeholder: "/var/log/messages*  o  *alarm*.txt", style: { width: "260px", height: "26px" } }) as HTMLInputElement;
      add.onkeydown = (e) => {
        if (e.key === "Enter" && add.value.trim()) {
          p.rules.paths.push(add.value.trim());
          this.markDirty();
          renderPaths();
        }
      };
      paths.appendChild(add);
    };
    renderPaths();
    const kinds = h("div.chips");
    for (const [k, l] of [["mxone", "MX-ONE"], ["micollab", "MiCollab"], ["micc", "MiContact Center"], ["generic", "Genérico"]]) {
      const on = p.rules.connKinds.includes(k);
      kinds.appendChild(h("button.chip", { "aria-pressed": String(on), onclick: () => {
        p.rules.connKinds = on ? p.rules.connKinds.filter((x) => x !== k) : [...p.rules.connKinds, k];
        this.markDirty();
        this.render();
      } }, l));
    }
    rules.append(
      h("div", { style: { display: "flex", gap: "10px", alignItems: "center" } }, h("span", { style: { width: "150px", fontSize: "12px", color: "var(--muted)" } }, "Ruta es (Intro para añadir)"), paths),
      h("div", { style: { display: "flex", gap: "10px", alignItems: "center" } }, h("span", { style: { width: "150px", fontSize: "12px", color: "var(--muted)" } }, "y la conexión es tipo"), kinds),
    );
    this.body.appendChild(rules);

    // Grupos
    const groups = h("div.box", { "aria-label": "Grupos de fallos" },
      h("div", { style: { display: "flex", alignItems: "center", gap: "12px" } }, h("h3", { style: { flexGrow: "1" } }, "Grupos de fallos"),
        h("div.legend-row", null, h("span.origin.Manual", null, "Manual"), "Texto del manual de Mitel", h("span.origin.Supuesto", null, "Supuesto"), "Confirmar con un log real")));
    const table = h("table.ptable", null,
      h("thead", null, h("tr", null, ...["Nombre", "Patrón (uno por línea)", "Tipo", "Gravedad", "Siguiente paso", "Origen", ""].map((x) => h("th", null, x)))));
    const tbody = h("tbody");
    p.groups.forEach((g, i) => tbody.appendChild(this.groupRow(p, g, i)));
    table.appendChild(tbody);
    groups.appendChild(table);
    groups.appendChild(h("div", null, h("button.btn.small", { onclick: () => {
      p.groups.push({ name: "Grupo nuevo", patterns: [""], regex: false, severity: "Mayor", nextStep: "", origin: "Supuesto" });
      this.markDirty();
      this.render();
    } }, "Añadir grupo")));
    this.body.appendChild(groups);

    // Probar y guardar
    const logs = app.ws.allTabs().filter((t) => t instanceof LogTab) as LogTab[];
    const sel = h("select.input", { style: { width: "280px" } }, ...(logs.length ? logs.map((l, i) => h("option", { value: String(i) }, l.display)) : [h("option", null, "Abre un registro para probar")])) as HTMLSelectElement;
    const result = h("span", { style: { fontSize: "12.5px", color: "var(--text-3)" } });
    this.body.appendChild(h("div", { style: { display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" } },
      h("span", null, "Probar con"), sel,
      h("button.btn", { disabled: !logs.length, onclick: async () => {
        const l = logs[Number(sel.value)];
        if (!l?.info) return;
        try {
          const r = await api.logFindFaults(l.info.id, p.groups, "all");
          result.textContent = `${l.display}: ${fmtNum(r.linesWithFaults)} líneas en ${r.groups.length} grupos (${r.groups.map((g) => `${g.name}: ${g.count}`).join(", ") || "ninguno"}).`;
        } catch (e) {
          result.textContent = errMsg(e);
        }
      } }, "Probar"),
      result,
      h("span.grow"),
      h("button.btn", { onclick: async () => {
        if (!(await confirm("¿Restaurar los perfiles de fábrica?", "Se sustituyen todos los perfiles por los que trae Drakode.", "Restaurar", true))) return;
        this.profiles = await api.profilesDefaults();
        this.selProfile = 0;
        this.markDirty();
        this.render();
      } }, "Restaurar de fábrica"),
      h("button.btn.primary", { onclick: () => this.saveProfiles() }, "Guardar perfil"),
    ));
  }

  private groupRow(p: Profile, g: Group, i: number): HTMLElement {
    const inp = (v: string, on: (s: string) => void, mono = false) => {
      const x = h(`input${mono ? ".mono" : ""}`, { value: v }) as HTMLInputElement;
      x.oninput = () => { on(x.value); this.markDirty(); };
      return x;
    };
    const pats = h("textarea", { rows: String(Math.max(1, g.patterns.length)) }) as HTMLTextAreaElement;
    pats.value = g.patterns.join("\n");
    pats.oninput = () => { g.patterns = pats.value.split("\n"); this.markDirty(); };
    const typ = h("select", null, h("option", { value: "t", selected: !g.regex }, "Texto"), h("option", { value: "r", selected: g.regex }, "Regex")) as HTMLSelectElement;
    typ.onchange = () => { g.regex = typ.value === "r"; this.markDirty(); };
    const sev = h("select", null, ...SEVERITIES.map((s) => h("option", { selected: s === g.severity }, s))) as HTMLSelectElement;
    sev.onchange = () => { g.severity = sev.value; this.markDirty(); };
    const org = h("select", null, ...["Manual", "Supuesto"].map((s) => h("option", { selected: s === g.origin }, s))) as HTMLSelectElement;
    org.onchange = () => { g.origin = org.value as Group["origin"]; this.markDirty(); };
    return h("tr", null,
      h("td", { style: { width: "18%" } }, inp(g.name, (s) => (g.name = s))),
      h("td", { style: { width: "34%" } }, pats),
      h("td", { style: { width: "80px" } }, typ),
      h("td", { style: { width: "96px" } }, sev),
      h("td", null, inp(g.nextStep, (s) => (g.nextStep = s), true)),
      h("td", { style: { width: "100px" } }, org),
      h("td", { style: { width: "30px" } }, h("button.btn-sq.plain", { "aria-label": "Quitar grupo", onclick: () => { p.groups.splice(i, 1); this.markDirty(); this.render(); } }, "×")),
    );
  }

  private async saveProfiles() {
    for (const p of this.profiles) p.groups.forEach((g) => (g.patterns = g.patterns.map((x) => x.trim()).filter(Boolean)));
    try {
      await api.profilesSave(this.profiles);
      this.dirtyProfiles = false;
      invalidateProfiles();
      toast("Perfiles guardados");
      this.render();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }
}

export async function openSettings(section?: string) {
  let t = app.ws.find("settings") as SettingsTab | undefined;
  if (!t) {
    t = new SettingsTab();
    app.ws.addTab(t);
  } else app.ws.activate(t);
  await t.show(section);
}
