// Abrir rápido (Ctrl+P, maqueta 11): archivos recientes, de la carpeta abierta, conexiones y carpetas.
import { displayName } from "./names";
import { clientOf, searchConns } from "./connsearch";
import type { Conn } from "./api";
import { clientTone } from "./clientcolor";
import { autoColor, clientColor, stripClient } from "./group";
import { I } from "./icons";
import { writeClip } from "./clip";
import { ConnKind, connKind, kindTile } from "./conntype";
import { api } from "./api";
import { app } from "./app";
import { recents } from "./settings";
import { TextTab } from "./tabs";
import { toast } from "./ui";
import { failReason, lastUsed, whenText } from "./connstate";
import { hopConn, shortName } from "./route";
import { basename, clear, dirname, fmtAgo, fuzzy, h, marked, remoteParent, svg } from "./util";

interface Item {
  section: string;
  name: string;
  meta: string;
  right: string;
  run: (side: boolean) => void;
  dot?: "on" | "off";
  /** 2.1: IP de la conexión (buscar por IP). */
  host?: string;
  /** 2.2: baldosa del tipo de conexión. */
  tile?: ConnKind;
  /** 2.3: la conexión (copiar IP, ver ficha). */
  conn?: Conn;
  /** 2.3: icono de una acción («Añadir…»). */
  icon?: string;
}

let walkCache: { root: string; files: string[]; at: number } | null = null;

/**
 * Ctrl+P: archivos recientes primero. 1.6, `global` (Ctrl+K): búsqueda en las
 * pestañas abiertas y en todo el árbol de conexiones (común y personal), y
 * «usuario@ip» para conectar sin guardar.
 */
export async function quickOpen(global = false) {
  const ph = global ? "Buscar equipo y cliente: mxone de…  (o usuario@ip)" : "Buscar archivo, carpeta o conexión";
  const input = h("input", { placeholder: ph, "aria-label": ph, spellcheck: false }) as HTMLInputElement;
  const list = h("div.ql", { role: "listbox" });
  const box = h(`div.qo${global ? ".wide" : ""}`, { role: "dialog", "aria-label": global ? "Búsqueda global" : "Abrir rápido" },
    h("div.qi", null, input, h("span.k", null, global ? "Ctrl K" : "Ctrl P")),
    list,
    h("div.qf", null, h("span", null, h("b", null, "↑ ↓"), " moverse"), h("span", null, h("b", null, "Intro"), " abrir"), h("span", null, h("b", null, global ? "Ctrl C" : "Ctrl Intro"), global ? " copiar IP" : " abrir al lado"), global ? h("span", null, h("b", null, "Ctrl E"), " archivos") : null, global ? h("span", null, h("b", null, "→"), " ficha") : null, h("span", null, h("b", null, "Esc"), " cerrar")),
  );
  const scrim = h("div.qo-scrim", null, box);
  const close = () => {
    scrim.remove();
    document.removeEventListener("keydown", onKey, true);
    document.dispatchEvent(new Event("drakode-overlay"));
  };
  scrim.addEventListener("mousedown", (e) => {
    if (e.target === scrim) close();
  });
  document.body.appendChild(scrim);
  // Las pestañas web (navegador nativo) se apartan mientras está abierto.
  document.dispatchEvent(new Event("drakode-overlay"));
  input.focus();

  // Fuentes
  const base: Item[] = [];
  if (global) {
    for (const t of app.ws.allTabs()) {
      const w = t.where();
      base.push({
        section: "Pestañas abiertas",
        name: t.title(),
        meta: [((t as any).conn?.group || "").replace(/\//g, " › "), t.subtitle(), w, t instanceof TextTab ? t.displayPath() : ""].filter(Boolean).join(" · "),
        right: t === app.ws.active ? "Activa" : "",
        dot: t.live() === null ? undefined : t.live() ? "on" : "off",
        tile: t.connKindOf() || undefined,
        run: () => {
          close();
          app.ws.activate(t);
        },
      });
    }
  }
  for (const r of (global ? [] : recents).filter((r) => r.kind === "file" || r.kind === "remote").slice(0, 25)) {
    const remote = r.kind === "remote";
    base.push({
      section: "Archivos recientes",
      name: basename(r.path),
      meta: remote ? `${r.connName} · ${remoteParent(r.path)}` : dirname(r.path),
      right: fmtAgo(r.at),
      run: async (side) => {
        close();
        if (side && app.ws.groups.length === 1) app.ws.toggleSplit();
        if (remote && r.connId) {
          if (await app.remote.ensureConnected(r.connId)) await app.ws.openRemote(r.connId, r.connName || "", r.path);
        } else await app.ws.openLocal(r.path, side ? { group: app.ws.groups[app.ws.groups.length - 1] } : {});
      },
    });
  }
  const connItem = (c: Conn): Item => {
    const on = app.remote.connected.has(c.id);
    const p = c.protocol || "ssh";
    return {
      section: "Conexiones guardadas",
      name: displayName(c.name),
      // El cliente y la sede también cuentan al buscar (se buscan en «meta» abajo).
      meta: `${c.group ? c.group.replace(/\//g, " › ") + " · " : ""}${c.user ? c.user + "@" : ""}${p === "web" ? c.url || c.host : c.host}`,
      right: `${c.shared ? "Equipo · " : ""}${p === "ssh" ? "Terminal" : p === "rdp" ? "Escritorio" : p === "web" ? "Web" : p === "sql" ? "SQL" : "Credencial"}`,
      dot: p === "ssh" ? (on ? "on" : "off") : undefined,
      host: c.host,
      tile: connKind(c),
      conn: c,
      run: async () => {
        close();
        if (global) import("./connections").then((m) => m.openConn(c));
        else import("./terminal").then((m) => m.openTerminal(c.id));
      },
    };
  };
  for (const c of app.remote.conns) if (!c.elevated) base.push(connItem(c));
  if (global) {
    base.push({ section: "Herramientas", name: "Analizar una traza SIP", meta: "Captura pcap de Wireshark o tcpdump: llamadas, audio y fallos", right: "", icon: I.timeline,
      run: () => { close(); import("./trazas").then((m) => m.pickTrace()); } });
  }

  /**
   * 2.3: «mxone de cliente ejemplo»: la conexión, lo demás de ese cliente y su página.
   * Si el cliente no tiene ese equipo, lo dice y ofrece añadirlo.
   */
  const byClient = (q: string): { items: Item[]; note: string; color: string } | null => {
    const r = searchConns(app.remote.conns, q);
    if (!r.hits.length && !r.client) return null;
    const cl = displayName(r.client);
    const inClient = (c: Conn, section: string): Item => {
      const it = connItem(c);
      return { ...it, section, name: stripClient(it.name, displayName(clientOf(c))), meta: [section === "Otros clientes" || !r.client ? displayName(clientOf(c)) : "", (c.group || "").split("/").slice(1).map((x) => displayName(x)).join(" › "), c.user].filter(Boolean).join(" · "), right: c.protocol === "web" ? (c.url || c.host).replace(/^https?:\/\//, "") : c.host };
    };
    const page: Item = { section: `Lo demás de ${cl}`, name: `Página de ${cl}`, meta: "Todos sus equipos, IP y usuarios", right: "", icon: I.list, run: () => { close(); import("./clientpage").then((m) => m.openClientPage(r.client)); } };
    const items: Item[] = [];
    if (!r.hits.length) {
      const what = displayName(r.missing.join(" ").toUpperCase());
      for (const c of r.rest) items.push(inClient(c, `Lo que hay de ${cl}`));
      items.push({ ...page, section: `Lo que hay de ${cl}` });
      if (what) {
        items.push({ section: "¿Falta?", name: `Añadir ${what} a ${cl}`, meta: "", right: "", icon: I.plus, run: () => { close(); app.remote.editConnection(undefined, { name: what, group: r.client }); } });
        items.push({ section: "¿Falta?", name: "Buscarlo en Bitwarden", meta: "", right: "", icon: I.key, run: async () => {
          close();
          const e = await (await import("./connedit")).pickEntry(q.replace(/\s+(de|del|en)\s+/gi, " "));
          if (e) app.remote.editConnection(undefined, { group: r.client, secretSource: "bitwarden", secretRef: e.id });
        } });
      }
      return { items, note: what ? `${cl} no tiene ningún ${what} guardado` : "", color: "" };
    }
    if (!r.client) return { items: r.hits.map((c) => inClient(c, "Conexiones guardadas")), note: "", color: "" };
    const mine = r.hits.filter((c) => clientOf(c) === r.client);
    items.push(...mine.map((c) => inClient(c, cl)), ...r.rest.map((c) => inClient(c, `Lo demás de ${cl}`)), page);
    items.push(...r.hits.filter((c) => clientOf(c) !== r.client).map((c) => inClient(c, "Otros clientes")));
    return { items, note: "", color: clientTone(clientColor(r.hits[0]) || autoColor(r.client)) };
  };
  for (const r of (global ? [] : recents).filter((r) => r.kind === "folder" || r.kind === "remote-folder").slice(0, 10)) {
    base.push({
      section: "Carpetas",
      name: basename(r.path) || r.path,
      meta: r.connName ? `${r.connName} · ${r.path}` : r.path,
      right: "",
      run: () => {
        close();
        app.sidebar.openRecent(r);
      },
    });
  }

  let folderFiles: string[] = [];
  const root = app.sidebar.localRoot();
  if (root && !global) {
    if (walkCache && walkCache.root === root && Date.now() - walkCache.at < 60_000) folderFiles = walkCache.files;
    else {
      api.walkFiles(root, 30000).then((f) => {
        walkCache = { root, files: f, at: Date.now() };
        folderFiles = f;
        render();
      }).catch(() => {});
    }
  }

  let items: Item[] = [];
  let active = 0;
  /** El resultado que enseña sus datos: el primero, o al que se llega con las flechas. */
  let opened = 0;

  const render = () => {
    const q = input.value.trim();
    const scored: { it: Item; score: number; marks: number[] }[] = [];
    // Las direcciones y «usuario@ip» siguen su camino de siempre (abajo).
    const found = global && q && !/[@/\\]|^[\d.:]+$/.test(q) ? byClient(q) : null;
    for (const it of base) {
      // Sin escribir nada, la lista es de equipos y pestañas.
      if ((found && it.conn) || (!q && it.section === "Herramientas")) continue;
      const f = fuzzy(q, it.name);
      if (f.score >= 0) scored.push({ it, score: f.score, marks: f.marks });
      else if (global && q && it.meta.toLowerCase().includes(q.toLowerCase())) {
        // 2.1: buscar por IP: el equipo con esa IP (o que empieza así) sale el primero, con su cliente.
        const ipLike = /^\d{1,3}(\.\d{1,3}){1,3}(:\d+)?$/.test(q);
        const host = it.host || "";
        if (ipLike && host && (host === q || host.split(":")[0] === q)) scored.push({ it: { ...it, section: "Equipo con esa IP" }, score: 2000, marks: [] });
        else if (ipLike && host.startsWith(q)) scored.push({ it, score: 500, marks: [] });
        else scored.push({ it, score: 0, marks: [] });
      }
    }
    // 2.0: conexión rápida eligiendo SSH, escritorio remoto o web («usuario@ip», «ip[:puerto]» o una dirección web).
    const isUrl = /^https?:\/\/\S+$/i.test(q);
    const isHost = /^([^\s@]+@)?(\d{1,3}(\.\d{1,3}){3}|[a-z0-9][a-z0-9.-]*\.[a-z]{2,}|[a-z0-9-]+)(:\d{1,5})?$/i.test(q) && (q.includes("@") || /\d+\.\d+\.\d+\.\d+/.test(q) || q.includes("."));
    if (global && (isUrl || isHost)) {
      const kinds: ["ssh" | "rdp" | "web", string][] = isUrl ? [["web", "Abrir la web sin guardar"]] : [["ssh", "Terminal SSH sin guardar"], ["rdp", "Escritorio remoto sin guardar"], ["web", "Abrir la web sin guardar"]];
      kinds.forEach(([kind, meta], i) => scored.unshift({ it: { section: "Conexión rápida", name: `${kind === "ssh" ? "SSH" : kind === "rdp" ? "Escritorio remoto" : "Web"} · ${q}`, meta, right: i === 0 ? "Intro" : "", run: async () => {
        close();
        (await import("./connections")).quickConnectAs(q, kind);
      } }, score: 999 - i, marks: [] }));
    }
    found?.items.forEach((it, i) => scored.push({ it, score: -i, marks: [] }));
    if (q && root && !global) {
      const seen = new Set(base.map((b) => b.meta + b.name));
      for (const p of folderFiles) {
        const name = basename(p);
        const f = fuzzy(q, name);
        if (f.score < 0) continue;
        const rel = dirname(p).slice(root.length).replace(/^[\\/]/, "") || basename(root);
        if (seen.has(dirname(p) + name)) continue;
        scored.push({ it: { section: `En ${basename(root)}`, name, meta: rel, right: "", run: async (side) => {
          close();
          if (side && app.ws.groups.length === 1) app.ws.toggleSplit();
          await app.ws.openLocal(p, side ? { group: app.ws.groups[app.ws.groups.length - 1] } : {});
        } }, score: f.score - 1, marks: f.marks });
        if (scored.length > 400) break;
      }
    }
    // Agrupar por sección conservando el orden de secciones
    const order = found ? [...new Set([...(found.color || found.note ? [] : ["Pestañas abiertas"]), ...found.items.map((i) => i.section), "Conexión rápida", "Pestañas abiertas", "Herramientas"])] : global ? ["Equipo con esa IP", "Conexión rápida", "Pestañas abiertas", "Conexiones guardadas", "Herramientas"] : ["Archivos recientes", ...(root ? [`En ${basename(root)}`] : []), "Conexiones guardadas", "Carpetas"];
    const bySec = new Map<string, typeof scored>();
    for (const s of scored) {
      if (!bySec.has(s.it.section)) bySec.set(s.it.section, []);
      bySec.get(s.it.section)!.push(s);
    }
    clear(list);
    items = [];
    if (found?.note) list.appendChild(h("div.qnote", null, found.note));
    for (const sec of order) {
      const arr = bySec.get(sec);
      if (!arr || !arr.length) continue;
      if (q) arr.sort((a, b) => b.score - a.score);
      const first = !!found?.color && !items.length;
      list.appendChild(h("div.qsec", null, first ? h("i.qdot", { style: { background: found!.color } }) : null, sec));
      for (const s of arr.slice(0, found ? 40 : q ? 12 : 6)) {
        const idx = items.length;
        items.push(s.it);
        list.appendChild(h(`button.qrow${idx === active ? ".active" : ""}${s.it.icon ? ".act" : ""}`, {
          role: "option",
          onmousemove: () => {
            if (active !== idx) {
              active = idx;
              highlightActive();
            }
          },
          onclick: (e: MouseEvent) => s.it.run(e.ctrlKey),
        },
          s.it.tile ? kindTile(s.it.tile) : null,
          s.it.icon ? h("span.qic", null, svg(s.it.icon)) : null,
          s.it.dot ? h(`span.dot${s.it.dot === "on" ? ".on" : ""}`) : null,
          h("span.qn", null, marked(s.it.name, s.marks)),
          h("span.qm", null, s.it.meta),
          h("span.qr", null, s.it.right)));
      }
    }
    if (!items.length) list.appendChild(h("div.side-note", { style: { padding: "16px" } }, q ? "Sin resultados" : "Abre archivos o carpetas y aparecerán aquí."));
    active = Math.min(active, Math.max(0, items.length - 1));
    opened = active;
    highlightActive();
  };

  /** 2.4: lo que se sabe del equipo antes de abrirlo. 2.9: dentro del propio resultado. */
  const details = (c: Conn, right: string): HTMLElement => {
    const via = hopConn(c);
    const fail = failReason(c.id);
    const on = app.remote.connected.has(c.id) || app.ws.allTabs().some((t) => t.tabConn()?.id === c.id && t.live());
    const item = (k: string, ...v: (string | HTMLElement)[]) => h("span", null, h("small", null, k), ...v);
    const site = (c.group || "").split("/").slice(1).map((x) => displayName(x.trim())).filter(Boolean).join(", ");
    return h("span.qd", null,
      site ? item("Sede", site) : null,
      c.protocol === "web" ? item("Dirección", (c.url || c.host).replace(/^https?:\/\//, "")) : item(...(right === c.host ? ["Puerto", String(c.port || "")] : ["Dirección", `${c.host}${c.port ? `:${c.port}` : ""}`]) as [string, string]),
      item("Usuario", c.user || "Sin usuario"),
      c.protocol === "cred" ? null : item("Contraseña", c.protocol !== "web" && c.auth === "key" ? "Clave SSH" : c.auth === "agent" && (c.protocol || "ssh") === "ssh" ? "Agente SSH" : c.secretSource === "bitwarden" ? "En Bitwarden" : "Se pide al entrar"),
      via ? item("Pasa por", shortName(via)) : null,
      item("Estado", h(`i.${on ? "on" : fail !== null ? "bad" : "off"}`), on ? "Conectado" : fail !== null ? "Falló la última vez" : "Sin conectar"),
      item("Última vez", lastUsed(c.id) ? whenText(lastUsed(c.id)) : "Nunca"));
  };

  const highlightActive = () => {
    list.querySelectorAll(".qrow").forEach((el, i) => el.classList.toggle("active", i === active));
    if (global) list.querySelectorAll(".qrow").forEach((el, i) => {
      const c = i === opened ? items[i]?.conn : undefined;
      el.classList.toggle("open", !!c);
      if (c && !el.querySelector(".qd")) el.append(details(c, items[i].right));
    });
    list.querySelectorAll(".qrow")[active]?.scrollIntoView({ block: "nearest" });
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      close();
    } else if (e.key === "ArrowDown") {
      opened = active = Math.min(items.length - 1, active + 1);
      highlightActive();
    } else if (e.key === "ArrowUp") {
      opened = active = Math.max(0, active - 1);
      highlightActive();
    } else if (e.key === "Enter") {
      items[active]?.run(e.ctrlKey);
    } else if (global && e.ctrlKey && e.key.toLowerCase() === "e" && items[active]?.conn && (items[active].conn!.protocol || "ssh") === "ssh") {
      const id = items[active].conn!.id;
      close();
      import("./filestab").then((m) => m.openFiles(id));
    } else if (global && e.key === "ArrowRight" && input.selectionStart === input.value.length && items[active]?.conn) {
      const c = items[active].conn!;
      close();
      import("./conncard").then((m) => m.openCard(c));
    } else if (global && e.ctrlKey && e.key.toLowerCase() === "c" && input.selectionStart === input.selectionEnd && items[active]?.conn) {
      const c = items[active].conn!;
      const web = c.protocol === "web";
      writeClip(web ? c.url || c.host : c.host).then((ok) => toast(ok ? `${web ? "Dirección" : "IP"} de ${displayName(c.name)} copiada` : "No se pudo copiar", ok ? "info" : "error")).catch(() => {});
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };
  document.addEventListener("keydown", onKey, true);
  input.addEventListener("input", () => {
    active = 0;
    render();
  });
  render();
}
