// Centro de Mando de Flota y Mapa de Topología (Drakode Studio 2.0):
// - Radar de flota con Ping TCP paralelo (latencia en ms en tiempo real).
// - Barra de conexión instantánea (usuario@ip) sin abrir modales.
// - Mapa interactivo de topología de red SVG (Tu equipo → Bastiones SSH → Servidores/RDP/Web).
// - Selector visual de los 4 temas curados (Obsidian, Sequoia, Midnight, Emerald).
import { api, Conn } from "./api";
import { app } from "./app";
import { openFiles } from "./filestab";
import { I } from "./icons";
import { displayName } from "./names";
import { settings, update } from "./settings";
import { toast } from "./ui";
import { clear, h, svg } from "./util";
import { CustomTab, StatusItem } from "./workspace";

type PingInfo = { ok: boolean; ms: number; error?: string; at: number };
const pingCache = new Map<string, PingInfo>();

function hostPortOf(c: Conn): { host: string; port: number } | null {
  const p = c.protocol || "ssh";
  if (p === "cred") return null;
  if (p === "web") {
    try {
      const u = new URL(c.url || `https://${c.host}`);
      return { host: u.hostname, port: Number(u.port) || (u.protocol === "http:" ? 80 : 443) };
    } catch {
      return c.host ? { host: c.host, port: 443 } : null;
    }
  }
  if (!c.host) return null;
  return { host: c.host, port: c.port || (p === "rdp" ? 3389 : 22) };
}

function clientOf(c: Conn): string {
  return (c.group || "").split("/").map((x) => x.trim()).filter(Boolean)[0] || "General";
}

export const THEME_PRESETS: { id: "obsidian" | "sequoia" | "midnight" | "emerald"; label: string; dot: string; theme: "dark" | "light" }[] = [
  { id: "obsidian", label: "Obsidian", dot: "#3b82f6", theme: "dark" },
  { id: "sequoia", label: "Sequoia Claro", dot: "#0066ff", theme: "light" },
  { id: "midnight", label: "Midnight", dot: "#60a5fa", theme: "dark" },
  { id: "emerald", label: "Emerald Ops", dot: "#10b981", theme: "dark" },
];

export class FleetPanel {
  el: HTMLElement;
  private mode: "radar" | "topo" | "tools" = "radar";
  private protoFilter: "all" | "ssh" | "rdp" | "web" | "prod" = "all";
  private clientFilter = "";
  private scanning = false;
  private statsEl: HTMLElement;
  private bodyEl: HTMLElement;
  private navEl: HTMLElement;
  private scanBtn: HTMLButtonElement;
  private quickInput: HTMLInputElement;

  constructor() {
    this.statsEl = h("div.fl-stats");
    this.navEl = h("div.fl-nav");
    this.bodyEl = h("div.fl-body");
    this.quickInput = h("input.fl-qinput", {
      placeholder: "Conexión rápida: usuario@192.168.1.137[:22] y pulsa Intro…",
      spellcheck: false,
      "aria-label": "Conexión SSH rápida",
    }) as HTMLInputElement;
    this.quickInput.addEventListener("keydown", async (e) => {
      if (e.key !== "Enter") return;
      const spec = this.quickInput.value.trim();
      if (!spec) return;
      if (spec.includes("@") || /^\d+\.\d+\.\d+\.\d+/.test(spec)) {
        const { quickConnect } = await import("./connections");
        if (await quickConnect(spec)) this.quickInput.value = "";
      } else {
        (await import("./palette")).openPalette();
      }
    });

    this.scanBtn = h("button.btn.primary.fl-scan-btn", {
      type: "button",
      onclick: () => this.scanFleet(),
    }, svg(I.live), h("span", null, "Comprobar flota (Ping)")) as HTMLButtonElement;

    const themeBar = h("div.fl-themes", { role: "group", "aria-label": "Tema visual" },
      ...THEME_PRESETS.map((p) => {
        const b = h("button.fl-theme-pill", {
          type: "button",
          "data-preset-btn": p.id,
          onclick: () => {
            update({ themePreset: p.id, theme: p.theme });
            this.syncThemePills();
          },
        }, h("span.fl-sw", { style: { background: p.dot } }), h("span", null, p.label));
        return b;
      }),
    );

    const hero = h("div.fl-hero", null,
      h("div.fl-hero-top", null,
        h("div.fl-brand", null,
          svg(I.logo(42)),
          h("div", null,
            h("div.fl-h1", null, h("h1", null, "Drakode Studio"), h("span.fl-badge", null, "2.0")),
            h("p.fl-sub", null, "Centro de mando SSH · SFTP · RDP · Web · IDE · Diagnóstico sin suscripción"),
          ),
        ),
        themeBar,
      ),
      h("div.fl-cmdbar", null,
        svg(I.terminal),
        this.quickInput,
        h("button.btn.small", { type: "button", onclick: () => import("./palette").then((m) => m.openPalette()) }, svg(I.search), "Spotlight", h("kbd.bento-kbd", null, "Ctrl K")),
        this.scanBtn,
      ),
      this.statsEl,
      this.navEl,
    );

    this.el = h("div.fleet-view", null, h("div.fl-wrap", null, hero, this.bodyEl));
    this.syncThemePills();
    this.render();
  }

  private syncThemePills() {
    const cur = settings.themePreset || "obsidian";
    this.el.querySelectorAll<HTMLElement>("[data-preset-btn]").forEach((el) => {
      el.classList.toggle("on", el.dataset.presetBtn === cur);
    });
  }

  render() {
    this.syncThemePills();
    this.renderStats();
    this.renderNav();
    clear(this.bodyEl);
    if (this.mode === "radar") this.renderRadar();
    else if (this.mode === "topo") this.renderTopology();
    else this.renderTools();
  }

  private usableConns(): Conn[] {
    return (app.remote?.conns || []).filter((c) => (c.protocol || "ssh") !== "cred");
  }

  private renderStats() {
    clear(this.statsEl);
    const all = this.usableConns();
    const liveN = app.remote?.connected.size || 0;
    const probed = all.map((c) => pingCache.get(c.id)).filter((x): x is PingInfo => !!x);
    const online = probed.filter((x) => x.ok);
    const avgMs = online.length ? Math.round(online.reduce((a, b) => a + b.ms, 0) / online.length) : null;

    const kpi = (val: string, label: string, tone = "") =>
      h(`div.fl-kpi${tone ? "." + tone : ""}`, null, h("b", null, val), h("span", null, label));

    this.statsEl.append(
      kpi(String(all.length), "Equipos guardados"),
      kpi(String(liveN), "Sesiones SSH activas", liveN ? "ok" : ""),
      kpi(probed.length ? `${online.length}/${probed.length}` : "—", "Accesibles (TCP)", online.length ? "ok" : ""),
      kpi(avgMs !== null ? `${avgMs} ms` : "—", "Latencia media", avgMs !== null && avgMs > 120 ? "warn" : ""),
    );
  }

  private renderNav() {
    clear(this.navEl);
    const tabs: { id: "radar" | "topo" | "tools"; label: string; icon: string }[] = [
      { id: "radar", label: "Radar de Flota", icon: I.servers },
      { id: "topo", label: "Mapa de Topología", icon: I.merge },
      { id: "tools", label: "Herramientas y Recientes", icon: I.spark },
    ];
    const seg = h("div.fl-seg", null,
      ...tabs.map((t) => h(`button.fl-seg-btn${this.mode === t.id ? ".on" : ""}`, {
        type: "button",
        onclick: () => {
          this.mode = t.id;
          this.render();
        },
      }, svg(t.icon), h("span", null, t.label))),
    );

    const clients = [...new Set(this.usableConns().map(clientOf))].sort((a, b) => a.localeCompare(b, "es"));
    const clientSel = clients.length > 1
      ? h("select.fl-select", {
          "aria-label": "Filtrar por cliente",
          onchange: (e: Event) => {
            this.clientFilter = (e.target as HTMLSelectElement).value;
            this.render();
          },
        },
        h("option", { value: "", selected: !this.clientFilter }, "Todos los clientes"),
        ...clients.map((cl) => h("option", { value: cl, selected: this.clientFilter === cl }, cl)))
      : null;

    const qaBtn = h("button.btn.small.fl-qa-cta", {
      type: "button",
      onclick: () => import("./teststab").then((m) => m.openTestSuite()),
    }, svg(I.flask), "Banco de Pruebas y Revisión QA");

    this.navEl.append(...[seg, clientSel, h("span.grow"), qaBtn].filter((x): x is HTMLElement => !!x));
  }

  private filteredConns(): Conn[] {
    return this.usableConns().filter((c) => {
      if (this.clientFilter && clientOf(c) !== this.clientFilter) return false;
      const p = c.protocol || "ssh";
      if (this.protoFilter === "prod") return !!c.production;
      if (this.protoFilter !== "all" && p !== this.protoFilter) return false;
      return true;
    });
  }

  private renderRadar() {
    const filters: { id: "all" | "ssh" | "rdp" | "web" | "prod"; label: string }[] = [
      { id: "all", label: "Todos" },
      { id: "ssh", label: "SSH / Linux / MX-ONE" },
      { id: "rdp", label: "Escritorio RDP" },
      { id: "web", label: "Consolas Web" },
      { id: "prod", label: "Solo PROD" },
    ];
    const bar = h("div.fl-filter-row", null,
      ...filters.map((f) => h(`button.fl-chip${this.protoFilter === f.id ? ".on" : ""}`, {
        type: "button",
        onclick: () => {
          this.protoFilter = f.id;
          this.render();
        },
      }, f.label)),
      h("span.grow"),
      h("button.btn.small", { type: "button", onclick: () => app.remote.editConnection() }, svg(I.plus), "Nueva conexión"),
    );

    const list = this.filteredConns();
    if (!list.length) {
      this.bodyEl.append(bar, h("div.fl-empty", null,
        h("h3", null, "Sin servidores en esta vista"),
        h("p", null, "Crea tu primera conexión SSH, RDP o Web, o escribe usuario@ip arriba para conectar al instante."),
        h("button.btn.primary", { type: "button", onclick: () => app.remote.editConnection() }, svg(I.plus), "Crear conexión"),
      ));
      return;
    }

    const grid = h("div.fl-grid");
    for (const c of list) {
      const p = (c.protocol || "ssh") as "ssh" | "rdp" | "web";
      const live = app.remote.connected.has(c.id);
      const ping = pingCache.get(c.id);
      const client = clientOf(c);
      const col = settings.clientColors?.[client] || "";
      const pingBadge = ping
        ? h(`span.fl-ping.${ping.ok ? (ping.ms > 150 ? "warn" : "ok") : "fail"}`, { title: ping.error || `TCP OK en ${ping.ms} ms` },
          ping.ok ? `${ping.ms} ms` : "Offline")
        : h("span.fl-ping.idle", null, live ? "Conectado" : "Sin probar");

      const acts: HTMLElement[] = [];
      if (p === "ssh") {
        acts.push(
          h("button.btn.small.primary", { type: "button", onclick: (e: MouseEvent) => { e.stopPropagation(); import("./terminal").then((m) => m.openTerminal(c.id)); } }, svg(I.terminal), "Terminal"),
          h("button.btn.small", { type: "button", onclick: (e: MouseEvent) => { e.stopPropagation(); openFiles(c.id); } }, svg(I.folder), "SFTP"),
        );
      } else {
        acts.push(
          h("button.btn.small.primary", { type: "button", onclick: (e: MouseEvent) => { e.stopPropagation(); import("./connections").then((m) => m.openConn(c)); } },
            svg(p === "rdp" ? I.rdp : I.web), p === "rdp" ? "Abrir RDP" : "Abrir Web"),
        );
      }
      acts.push(h("button.icon-btn", {
        type: "button",
        "data-tip": "Comprobar latencia TCP ahora",
        onclick: (e: MouseEvent) => { e.stopPropagation(); this.pingOne(c); },
      }, svg(I.live)));

      const card = h(`article.fl-card${live ? ".is-live" : ""}${c.production ? ".is-prod" : ""}`, {
        style: col ? { "--client-col": col } : undefined,
        onclick: () => import("./connections").then((m) => m.openConn(c)),
      },
      h("div.fl-card-top", null,
        h(`span.fl-proto.${p}`, null, p.toUpperCase()),
        c.production ? h("span.fl-prod", null, "PROD") : null,
        c.via ? h("span.fl-via", { title: "Sale por túnel / bastión SSH" }, svg(I.tunnel), "Bastión") : null,
        h("span.grow"),
        pingBadge,
      ),
      h("div.fl-card-name", null, h(`span.dot${live ? ".on" : ""}`), h("span", null, displayName(c.name))),
      h("div.fl-card-meta", null,
        h("span.mono", null, p === "web" ? (c.url || c.host).replace(/^https?:\/\//, "") : `${c.user ? c.user + "@" : ""}${c.host}${c.port && c.port !== 22 && c.port !== 3389 ? ":" + c.port : ""}`),
        h("span.fl-cl", null, client),
      ),
      h("div.fl-card-actions", null, ...acts),
      );
      grid.appendChild(card);
    }

    this.bodyEl.append(bar, grid);
  }

  private renderTopology() {
    const all = this.filteredConns();
    if (!all.length) {
      this.bodyEl.appendChild(h("div.fl-empty", null, h("h3", null, "Añade conexiones para ver el mapa de topología"), h("p", null, "Drakode dibuja automáticamente los saltos SSH (bastiones), servidores MX-ONE/Linux, escritorios RDP y consolas Web.")));
      return;
    }

    const bastionIds = new Set(all.map((c) => c.via).filter((x): x is string => !!x));
    const bastions = all.filter((c) => bastionIds.has(c.id));
    const leaves = all.filter((c) => !bastionIds.has(c.id)).slice(0, 18);

    const colX = { local: 90, bastion: 370, leaf: 680 };
    const rows = Math.max(bastions.length, leaves.length, 3);
    const height = Math.max(320, rows * 68 + 60);
    const width = 920;

    const pos = new Map<string, { x: number; y: number }>();
    const localPos = { x: colX.local, y: height / 2 };

    bastions.forEach((b, i) => {
      const step = height / (bastions.length + 1);
      pos.set(b.id, { x: colX.bastion, y: step * (i + 1) });
    });
    leaves.forEach((l, i) => {
      const step = height / (leaves.length + 1);
      pos.set(l.id, { x: colX.leaf, y: step * (i + 1) });
    });

    const ns = "http://www.w3.org/2000/svg";
    const svgEl = document.createElementNS(ns, "svg");
    svgEl.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svgEl.setAttribute("class", "fl-topo-svg");

    const addEdge = (a: { x: number; y: number }, b: { x: number; y: number }, active: boolean, tunneled: boolean) => {
      const path = document.createElementNS(ns, "path");
      const mx = (a.x + b.x) / 2;
      path.setAttribute("d", `M ${a.x + 86} ${a.y} C ${mx} ${a.y}, ${mx} ${b.y}, ${b.x - 86} ${b.y}`);
      path.setAttribute("class", `topo-edge${active ? " live" : ""}${tunneled ? " tun" : ""}`);
      svgEl.appendChild(path);
    };

    for (const b of bastions) {
      const p = pos.get(b.id)!;
      addEdge(localPos, p, app.remote.connected.has(b.id), false);
    }
    for (const l of leaves) {
      const p = pos.get(l.id)!;
      const viaPos = l.via ? pos.get(l.via) : null;
      const active = app.remote.connected.has(l.id) || (!!l.via && app.remote.connected.has(l.via));
      addEdge(viaPos || localPos, p, active, !!viaPos);
    }

    const addNode = (x: number, y: number, title: string, sub: string, badge: string, state: "local" | "live" | "idle" | "prod", onClick?: () => void) => {
      const g = document.createElementNS(ns, "g");
      g.setAttribute("class", `topo-node ${state}`);
      g.setAttribute("transform", `translate(${x - 86}, ${y - 24})`);
      if (onClick) {
        g.style.cursor = "pointer";
        g.addEventListener("click", onClick);
      }
      const rect = document.createElementNS(ns, "rect");
      rect.setAttribute("width", "172");
      rect.setAttribute("height", "48");
      rect.setAttribute("rx", "11");
      g.appendChild(rect);

      const t1 = document.createElementNS(ns, "text");
      t1.setAttribute("x", "12");
      t1.setAttribute("y", "21");
      t1.setAttribute("class", "topo-t1");
      t1.textContent = title.length > 20 ? title.slice(0, 19) + "…" : title;
      g.appendChild(t1);

      const t2 = document.createElementNS(ns, "text");
      t2.setAttribute("x", "12");
      t2.setAttribute("y", "37");
      t2.setAttribute("class", "topo-t2");
      t2.textContent = (badge ? `${badge} · ` : "") + (sub.length > 18 ? sub.slice(0, 17) + "…" : sub);
      g.appendChild(t2);

      svgEl.appendChild(g);
    };

    addNode(localPos.x, localPos.y, "Tu equipo", "Drakode Studio", "LOCAL", "local");
    for (const b of bastions) {
      const p = pos.get(b.id)!;
      addNode(p.x, p.y, displayName(b.name), b.host, "BASTIÓN", app.remote.connected.has(b.id) ? "live" : "idle", () => import("./connections").then((m) => m.openConn(b)));
    }
    for (const l of leaves) {
      const p = pos.get(l.id)!;
      const proto = (l.protocol || "ssh").toUpperCase();
      const ping = pingCache.get(l.id);
      const sub = ping?.ok ? `${ping.ms} ms · ${l.host}` : (l.host || l.url.replace(/^https?:\/\//, ""));
      const st = app.remote.connected.has(l.id) ? "live" : l.production ? "prod" : "idle";
      addNode(p.x, p.y, displayName(l.name), sub, proto, st, () => import("./connections").then((m) => m.openConn(l)));
    }

    this.bodyEl.appendChild(h("div.fl-topo-card", null,
      h("div.fl-topo-head", null,
        h("b", null, "Mapa de Topología en vivo"),
        h("span.meta", null, "Haz clic en cualquier nodo para abrir la sesión · Las líneas discontinuas indican túnel vía bastión SSH"),
      ),
      svgEl,
    ));
  }

  private renderTools() {
    const tile = (icon: string, title: string, desc: string, key: string, fn: () => void, accent = false) =>
      h(`button.bento-tile${accent ? ".accent" : ""}`, { type: "button", onclick: fn },
        h("div.bento-tile-top", null, h("span.bento-ic", null, svg(icon)), h("kbd.bento-kbd", null, key)),
        h("div.bento-tile-title", null, title),
        h("div.bento-tile-desc", null, desc));

    const grid = h("div.bento-grid", null,
      tile(I.sync, "Archivos SFTP Pro", "Doble panel, arrastrar y soltar, diff visual y búsqueda remota", "Ctrl E", () => openFiles(), true),
      tile(I.spark, "Asistente y Diagnóstico", "Reglas MX-ONE/SIP/Linux offline + Ollama local gratis", "Ctrl Mayús A", () => import("./agenttab").then((m) => m.openAgentTab())),
      tile(I.flask, "Banco de Pruebas y QA", "Ve qué ha cambiado, ejecuta 20 tests y anota fallos", "Ctrl Mayús U", () => import("./teststab").then((m) => m.openTestSuite())),
      tile(I.powershell, "PowerShell local", "Terminal local integrada en pestaña", "Ctrl Alt T", async () => (await import("./terminal")).openLocalTerminal(app.sidebar.localRoot() || "")),
      tile(I.folder, "Abrir proyecto IDE", "Editor CodeMirror con Git Diff Gutter y LSP Hover", "Ctrl Mayús O", () => app.sidebar.pickFolder()),
      tile(I.openFile, "Abrir archivo o log", "Editor o visor rápido de logs grandes", "Ctrl O", () => import("./commands").then((m) => m.commands.openFile())),
    );

    const closed = app.ws.closed.slice(0, 6);
    const closedCard = h("section.bento-card", null,
      h("div.bento-card-head", null, h("span", null, "Cerrados recientemente"), h("span.grow"),
        h("button.btn.small", { type: "button", onclick: () => import("./commands").then((m) => m.commands.quickOpen()) }, "Ctrl P")),
      h("div.bento-list", null,
        ...(closed.length
          ? closed.map((r) => h("button.bento-row", { onclick: () => app.ws.reopen(r), title: r.path },
              h("span.bento-row-name", null, r.title),
              h("span.bento-row-sub", null, r.connName ? `${r.connName} · ${r.path}` : r.path)))
          : [h("div.bento-empty", null, "Sin pestañas cerradas recientemente")])),
    );

    this.bodyEl.append(grid, closedCard);
  }

  private async pingOne(c: Conn) {
    const hp = hostPortOf(c);
    if (!hp) return toast("Esta conexión no tiene host/puerto comprobable");
    try {
      const r = await api.testProbe(hp.host, hp.port);
      pingCache.set(c.id, { ok: r.ok, ms: r.ms, error: r.error, at: Date.now() });
      this.render();
      toast(r.ok ? `${displayName(c.name)}: ${r.ms} ms` : `${displayName(c.name)}: ${r.error || "Sin respuesta"}`, r.ok ? "info" : "error", 2500);
    } catch {}
  }

  async scanFleet() {
    if (this.scanning) return;
    const targets = this.filteredConns().filter((c) => !!hostPortOf(c));
    if (!targets.length) return toast("No hay servidores con host para comprobar");
    this.scanning = true;
    this.scanBtn.disabled = true;
    const lbl = this.scanBtn.querySelector("span");
    if (lbl) lbl.textContent = `Probando ${targets.length}…`;
    try {
      const batch = 6;
      for (let i = 0; i < targets.length; i += batch) {
        await Promise.all(targets.slice(i, i + batch).map(async (c) => {
          const hp = hostPortOf(c);
          if (!hp) return;
          const r = await api.testProbe(hp.host, hp.port).catch(() => ({ ok: false, ms: 0, error: "Error" }));
          pingCache.set(c.id, { ok: r.ok, ms: r.ms, error: r.error, at: Date.now() });
        }));
        this.render();
      }
      const okN = targets.filter((c) => pingCache.get(c.id)?.ok).length;
      toast(`Flota comprobada: ${okN}/${targets.length} accesibles`, okN === targets.length ? "info" : "error", 3200);
    } finally {
      this.scanning = false;
      this.scanBtn.disabled = false;
      if (lbl) lbl.textContent = "Comprobar flota (Ping)";
    }
  }
}

export class FleetTab extends CustomTab {
  type = "fleet" as const;
  el: HTMLElement;
  private panel: FleetPanel;

  constructor() {
    super();
    this.panel = new FleetPanel();
    this.el = this.panel.el;
  }

  title() {
    return "Flota";
  }
  icon() {
    return I.live;
  }
  color() {
    return "#3b82f6";
  }
  key() {
    return "fleet:main";
  }
  onShow() {
    this.panel.render();
  }
  status(): StatusItem[] {
    return [{ text: `Centro de mando · ${app.remote.connected.size} sesiones activas` }];
  }
}

export function openFleetTab(): FleetTab {
  const existing = app.ws.find("fleet:main") as FleetTab | undefined;
  if (existing) {
    app.ws.activate(existing);
    existing.onShow();
    return existing;
  }
  const t = new FleetTab();
  app.ws.addTab(t);
  return t;
}
