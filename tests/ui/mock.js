// Backend simulado de Drakode para probar la interfaz en un navegador normal
// (sin Tauri): las capturas automáticas de la CI lo cargan antes que la app.
// Datos ficticios; nunca contraseñas.
(() => {
  const C = (id, name, host, group, protocol = "ssh", kind = "generic", extra = {}) => ({
    id, name, host, port: protocol === "rdp" ? 3389 : protocol === "web" ? 443 : 22, user: protocol === "web" ? "" : "admin", auth: "password", keyPath: "", remoteDir: "",
    kind, group, commands: [], protocol, tunnels: [], jump: "", via: "", url: protocol === "web" ? `https://${host}` : "", notes: "", production: false, ...extra,
  });
  const conns = [
    C("c1", "MX-ONE - Cliente Ejemplo", "10.129.10.10", "Cliente Ejemplo", "ssh", "mxone", { secretSource: "bitwarden", secretRef: "e1", notes: "Entrar por la VPN del cliente y luego SSH." }),
    C("c2", "MiCC - Cliente Ejemplo", "10.129.10.20", "Cliente Ejemplo", "rdp", "micc", { inner: [{ id: "k1", name: "Cliente Ejemplo > MICC CONSOLA - ADMIN - .EXE", kind: ".EXE", note: true }, { id: "k2", name: "Cliente Ejemplo > MICC DATOS - SA - SQL", kind: "SQL", note: false }] }),
    C("c3", "OAS1 - Cliente Ejemplo", "10.129.10.31", "Cliente Ejemplo/Torre", "ssh", "generic", { user: "" }),
    C("c4", "Portal Web - Cliente Ejemplo", "10.129.0.50", "Cliente Ejemplo", "web"),
    C("c5", "MX-ONE - Hospital Norte", "10.40.0.10", "Hospital Norte/Torre", "ssh", "mxone"),
    C("c6", "InAttend - Hospital Norte", "10.40.0.21", "Hospital Norte/Torre", "rdp"),
    C("c7", "MiCollab - Hospital Norte", "10.40.0.30", "Hospital Norte/Torre", "web", "micollab"),
    C("c8", "MX-ONE - Ayto Ejemplo", "172.30.101.10", "Ayto Ejemplo", "ssh", "mxone"),
    C("c9", "Grabación de llamadas - servidor principal - Ayto Ejemplo", "172.30.101.40", "Ayto Ejemplo", "rdp"),
    ...Array.from({ length: 14 }, (_, i) => C(`x${i}`, `Servidor ${i + 1}`, `192.168.${i}.10`, ["Logística Sur", "Universidad Ejemplo", "Puerto Ejemplo", "Clínica Ejemplo"][i % 4])),
  ];
  const store = { settings: { theme: "dark", welcomeDone: true, restoreTabs: "never", lastVersion: "9.9.9", autoUpdate: false, effects: "off", treeAuto: false, ...(window.__DRAKODE_SETTINGS__ || {}) } };
  // window.__DRAKODE_UNLOCKED__: bóveda abierta, para la ficha y la ventana de añadir.
  const routes = { clients: {}, learned: {}, retired: true, ...(window.__DRAKODE_ROUTES__ || {}) };
  // Archivos escritos por la interfaz (p. ej. la carpeta compartida).
  const files = {};
  // 2.5: la bóveda de la empresa: otra sesión, y sus conexiones en «Equipo».
  let teamOpen = false;
  let team = [];
  const tunnels = {};
  let freePort = 27431;
  let account = window.__DRAKODE_ACCOUNT__ || { email: "prueba@example.com", server: "https://vault.bitwarden.com", writable: true };
  const unlocked = !!window.__DRAKODE_UNLOCKED__;
  const entries = [
    { id: "e1", name: "CLIENTE EJEMPLO > MX-ONE - admin - SSH", user: "admin", host: "10.129.10.10", port: 22, protocol: "ssh", url: "", group: "Cliente Ejemplo", device: "MX-ONE" },
    { id: "e2", name: "HOSPITAL NORTE\\TORRE > OAS1 - root - SSH", user: "root", host: "10.40.0.31", port: 22, protocol: "ssh", url: "", group: "Hospital Norte/Torre", device: "OAS1" },
  ];
  const cred = (id, name, kind, note) => ({ id, name: `Cliente Ejemplo > ${name}`, kind, note });
  store["bw-access"] = [{
    client: "Cliente Ejemplo", text: "VPN FortiClient\n  https://vpn.cliente.example:10443\n  Acepta el aviso de FortiToken en el móvil.\n  Abre MX-ONE. El resto de equipos pasa por él.",
    entries: [cred("v1", "FORTICLIENT - ANA - VPN", "VPN", true)],
    creds: [cred("k1", "MICC CONSOLA - ADMIN - .EXE", ".EXE", true), cred("k2", "MICC DATOS - SA - SQL", "SQL", false), cred("k3", "CENTRALITA - ADMIN - WEB", "WEB", true)],
  }];
  const callbacks = new Map();
  let cb = 1;
  let termN = 1;
  const listeners = {};
  window.__DRAKODE_MOCK_TERM__ = true;
  window.__DRAKODE_DND__ = true;
  window.__DRAKODE_MOCK__ = { conns, files, routes, emit: (event, payload) => (listeners[event] || []).forEach((id) => callbacks.get(id)?.({ event, payload, id: 0 })) };
  const handlers = {
    // Trazas: resultados reales del motor con capturas generadas (trazas.json).
    trace_open: () => ({ id: 1, summary: window.__DRAKODE_TRACE__.summary }),
    trace_call: ({ index }) => window.__DRAKODE_TRACE__.calls[index].detail,
    trace_message: ({ index, n }) => window.__DRAKODE_TRACE__.calls[index].texts[n - 1],
    trace_cancel: () => null,
    // Ocho segundos: habla el llamante, con un hueco, y el llamado calla a medias.
    trace_sound: () => {
      const info = new TextEncoder().encode(JSON.stringify({ rate: 8000, start: 1, gaps: [{ caller: true, from: 2, to: 3, packets: 50 }], missing: [], limited: false }));
      const n = 64000, raw = new ArrayBuffer(4 + info.length + 44 + n * 4), v = new DataView(raw);
      v.setUint32(0, info.length, true);
      new Uint8Array(raw, 4).set(info);
      for (let i = 0; i < n; i++) {
        const t = i / 8000, voice = (p) => Math.sin(i * 0.4) * 14000 * Math.abs(Math.sin(t * 5 + p)) * Math.abs(Math.sin(t * 1.3 + p));
        v.setInt16(4 + info.length + 44 + i * 4, t > 2 && t < 3 ? 0 : voice(0), true);
        v.setInt16(4 + info.length + 46 + i * 4, t < 4 ? 0 : voice(2), true);
      }
      return raw;
    },
    trace_sound_save: () => null,
    // Trama a trama: el filtro de verdad es de Rust; aquí basta con el protocolo.
    trace_frames: ({ call, sip, rtp, other, filter }) => {
      if (filter === "patata") throw { code: "trace_filter", message: "No entiendo «patata»" };
      const all = Object.entries(window.__DRAKODE_TRACE__.frames).filter(([k]) => call === null || +k === call);
      const seen = new Set();
      const kind = { SIP: sip, RTP: rtp, RTCP: rtp };
      window.__frames = all.flatMap(([, x]) => x.rows).filter((r) => !seen.has(r.n) && seen.add(r.n)).sort((a, b) => a.n - b.n)
        .filter((r) => (kind[r.proto] ?? other) && (!filter || r.proto.toLowerCase() === filter));
      return { view: (window.__view = (window.__view || 0) + 1), shown: window.__frames.length, total: 11710, limited: false };
    },
    trace_rows: ({ from, count }) => window.__frames.slice(from, from + count),
    trace_find: ({ n }) => { const i = window.__frames.findIndex((r) => r.n >= n); return [i < 0 ? window.__frames.length : i, window.__frames[i]?.n === n]; },
    trace_frame: ({ n }) => { const all = Object.values(window.__DRAKODE_TRACE__.frames); return { ...(all.map((x) => x.open[n]).find(Boolean) || Object.values(all[0].open)[0]), n, audio: window.__frames.find((r) => r.n === n)?.proto === "RTP" }; },
    trace_flow: ({ n }) => Object.values(window.__DRAKODE_TRACE__.frames).find((x) => x.flow && x.rows.some((r) => r.n === n))?.flow ?? null,
    trace_frames_save: () => window.__frames.length,
    trace_probe_script: () => "ping -c 3 10.20.9.9",
    trace_probe: () => ({ outcome: "confirmado", title: "Confirmado: los mensajes grandes no llegan", text: "10.20.9.9 contesta a los pequeños y no a los grandes.", steps: [
      { label: "Ping pequeño", ok: true, detail: "" }, { label: "Ping de 1489 bytes", ok: false, detail: "" }, { label: "SIP pequeño (OPTIONS)", ok: true, detail: "SIP/2.0 200 OK" }, { label: "SIP de 1489 bytes (OPTIONS)", ok: false, detail: "" }] }),
    trace_close: () => null,
    load_store: ({ name }) => store[name] ?? null,
    save_store: ({ name, value }) => { store[name] = value; return null; },
    save_settings: ({ patch, base }) => ({ rev: 1, value: (store.settings = { ...(store.settings || base), ...patch }) }),
    conn_list: () => conns.map((c) => {
      const own = c.protocol === "ssh" ? c.jump : c.via;
      const route = own ? "" : routes.learned[c.id] ?? routes.clients[c.group.split("/")[0].trim().toLowerCase()] ?? "";
      return { ...c, route: route === c.id ? "" : route };
    }).concat(team),
    test_probe: ({ host }) => (host.endsWith(".50") ? { ok: false, ms: 0, error: "Sin respuesta" } : { ok: true, ms: 12, error: "" }),
    file_peek: ({ path }) => (/\.(png|jpe?g)$/i.test(path) ? "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAKElEQVR42mNgGAWjYBSMglEwCkbBKBgFo2AUjIJRMApGwSgYBaNgFAAA6wABx1bHjQAAAABJRU5ErkJggg==" : btoa("texto de prueba")),
    team_load: () => [],
    app_version: () => "2.0.0",
    machine_name: () => "PC-PRUEBAS",
    startup_ms: () => 0,
    startup_marks: () => [],
    documents_dir: () => "C:\\Users\\prueba\\Documents",
    home_dir: () => "C:\\Users\\prueba",
    app_data_dir: () => "C:\\Users\\prueba\\AppData\\Roaming\\Drakode",
    set_mica: () => false,
    gpu_info: () => ({ basic: false, name: "Simulada" }),
    bw_status: () => ({ installed: true, path: "bw.exe", version: "2026.1", status: "locked", serverUrl: "", userEmail: "", serverChanged: false, warning: "", unlocked, minutesLeft: unlocked ? 30 : 0 }),
    bw_state: ({ team: t }) => t ? { unlocked: teamOpen, minutesLeft: teamOpen ? 30 : 0, lastOk: "10:00", offline: false, error: "", pending: 0 } : ({ unlocked, minutesLeft: unlocked ? 30 : 0, lastOk: "10:00", offline: false, error: "", pending: 0 }),
    bw_sync: ({ team: t }) => t ? handlers.bw_state({ team: t }) : ({ unlocked, minutesLeft: unlocked ? 30 : 0, lastOk: "10:00", offline: false, error: "", pending: 0 }),
    bw_entries: () => entries,
    bw_copy: ({ reveal }) => (reveal ? "contraseña-de-ejemplo" : null),
    conn_save: ({ conn: given }) => { const conn = { ...given, id: given.id || `n${conns.length}` }; const i = conns.findIndex((c) => c.id === conn.id); i < 0 ? conns.push(conn) : (conns[i] = conn); return conn; },
    sftp_list: () => [],
    sftp_connected: () => [],
    // 2.4: rutas, túneles y cuenta de Bitwarden.
    routes_get: () => structuredClone(routes),
    routes_old: () => (routes.retired ? null : routes.bridges || []),
    routes_retire: ({ ids }) => { for (const id of ids) { conns.splice(conns.findIndex((c) => c.id === id), 1); for (const k in routes.clients) if (routes.clients[k] === id) delete routes.clients[k]; } conns.forEach((c) => { if (ids.includes(c.jump)) c.jump = ""; if (ids.includes(c.via)) c.via = ""; }); routes.retired = true; return null; },
    route_client: ({ client, via, conns: ids }) => { const k = client.toLowerCase(); via ? (routes.clients[k] = via) : delete routes.clients[k]; ids.forEach((i) => delete routes.learned[i]); return null; },
    route_learn: ({ id, via }) => { via === null ? delete routes.learned[id] : (routes.learned[id] = via); return null; },
    route_check: () => 12,
    stat_path: ({ path }) => ({ exists: path in files, dir: false, size: (files[path] || "").length, modified: 1 }),
    read_text_file: ({ path }) => { if (!(path in files)) throw { code: "io", message: "no existe" }; return { path, text: files[path], encoding: "utf-8", eol: "LF", binary: false, size: files[path].length }; },
    write_text_file: ({ path, text }) => { files[path] = text; return 1; },
    bw_unlock: ({ team: t }) => { if (t) teamOpen = true; return { installed: true, unlocked: true, minutesLeft: 30, status: "unlocked" }; },
    bw_lock: ({ team: t }) => { if (t !== false) teamOpen = false; return null; },
    bw_team_load: () => {
      const item = (itemId, name, host, group, protocol) => ({ itemId, itemName: `${group} > ${name}`, name, host, group, protocol, port: protocol === "rdp" ? 3389 : 22, user: "admin", kind: "generic", url: "", notes: "" });
      const list = [item("e1", "MX-ONE", "10.129.10.10", "Cliente Ejemplo", "ssh"), item("t2", "OAS2", "10.50.0.12", "Clínica Prueba/Sede", "ssh"), item("t3", "MiCC", "10.50.0.20", "Clínica Prueba/Sede", "rdp")];
      team = list.map((p) => ({ ...C(`equipo-bw-${p.itemId}`, p.name, p.host, p.group, p.protocol), secretSource: "bitwarden", secretRef: p.itemId, vault: "team", shared: true }));
      return { conns: list, skipped: [{ id: "s1", name: "CLÍNICA PRUEBA > SIN IP - SSH", reason: "No tiene IP", fix: true }], guides: [], access: [{ client: "Clínica Prueba", text: "VPN de prueba", entries: [{ id: "v9", name: "Clínica Prueba > FORTI - ANA - VPN", kind: "VPN", vault: "team" }], creds: [] }], merged: [], collection: "CLIENTES", ignored: 0 };
    },
    bw_team_clear: () => { team = []; return null; },
    conn_delete_many: ({ ids }) => { let n = 0; for (const id of ids) { const i = conns.findIndex((c) => c.id === id); if (i >= 0) { conns.splice(i, 1); n++; } } return n; },
    client_material: ({ client }) => client !== "Cliente Ejemplo" ? [] : [["captura", "MX-ONE 2026-12-20.png"], ["grabacion", "Incidencia 4512.cast"], ["salida", "MX-ONE - version.txt"], ["informe", "Intervención 20-12.md"], ["registro", "MX-ONE_10.129.10.10.log"], ["captura", "MiCC 2026-12-18.png"]].map(([kind, name], i) => ({ kind, name, path: `C:\\Users\\prueba\\Documents\\Drakode\\${name}`, size: 2048 * (i + 1), at: 1766200000 - i * 86400 })),
    material_peek: ({ path }) => {
      if (/\.png$/.test(path)) {
        const c = document.createElement("canvas");
        c.width = 1280; c.height = 720;
        const g = c.getContext("2d");
        g.fillStyle = "#23405c"; g.fillRect(0, 0, 1280, 60); g.fillStyle = "#fafafa"; g.fillRect(0, 60, 1280, 660);
        g.fillStyle = "#333"; g.font = "28px sans-serif"; for (let i = 0; i < 9; i++) g.fillText(`Usuario ${2101 + i}     Activo`, 40, 130 + i * 62);
        return { image: c.toDataURL().split(",")[1], text: "", secs: 0 };
      }
      return { image: "", text: "admin@mxone:~$ systemctl --failed\n  UNIT           LOAD   ACTIVE SUB\n  snmpd.service  loaded failed failed\nadmin@mxone:~$ sudo systemctl restart snmpd", secs: /\.cast$/.test(path) ? 245 : 0 };
    },
    conn_login: () => null,
    ssh_who: () => [],
    conn_temp: ({ conn }) => { const c = { ...conn, temporary: true }; conns.push(c); return c; },
    previous_version: () => ({ version: "", copy: "" }),
    bw_account: () => account,
    bw_logout: () => { account = { email: "", server: "", writable: false }; return null; },
    bw_save: () => ({ state: "saved", itemId: "n1" }),
    bw_why: () => null,
    tunnel_states: ({ connId }) => tunnels[connId] || [],
    tunnel_free_port: () => freePort++,
    tunnel_start: ({ connId, tunnel: t }) => {
      const key = `${t.kind}|${t.bindPort}|${t.host}|${t.port}`;
      const st = { key, label: t.label, ok: true, error: "", port: t.bindPort, health: "ok", active: 0, secs: 5, ms: 14, moved: false, log: [] };
      tunnels[connId] = [...(tunnels[connId] || []).filter((x) => x.key !== key), st];
      return st;
    },
    tunnel_stop: ({ connId, key }) => { tunnels[connId] = (tunnels[connId] || []).filter((x) => x.key !== key); return null; },
    tunnel_check: ({ connId, key }) => (tunnels[connId] || []).find((x) => x.key === key),
    list_dir: ({ path }) => [
      ...["Documentos", "Capturas", "Logs"].map((n) => ({ name: n, path: `${path}\\${n}`, dir: true, size: 0, modified: 1765000000, hidden: false })),
      ...["mxone-config.txt", "esquema.png", "foto-rack.jpg", "informe.pdf", "backup.tar.gz", "script.ps1"].map((n, i) => ({ name: n, path: `${path}\\${n}`, dir: false, size: 1200 * (i + 1) * 37, modified: 1765000000 + i * 3600, hidden: false })),
    ],
    history_list: () => [],
    context_menu_status: () => false,
    file_assoc_status: () => ({}),
    profiles_load: () => null,
    profiles_defaults: () => ({}),
    sftp_connect: () => ({ home: "/home/admin", tunnels: [] }),
    term_open: () => ({ id: termN++, log: "" }),
    term_open_local: () => ({ id: termN++, log: "" }),
    "plugin:event|listen": ({ event, handler }) => { (listeners[event] ||= []).push(handler); return handler; },
    "plugin:event|unlisten": () => null,
    "plugin:event|emit": () => null,
  };
  window.__DRAKODE_MOCK__.handlers = handlers;
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
    transformCallback: (fn) => { const id = cb++; callbacks.set(id, fn); return id; },
    unregisterCallback: (id) => callbacks.delete(id),
    convertFileSrc: (p) => p,
    invoke: async (cmd, args) => {
      const f = handlers[cmd];
      if (f) return f(args || {});
      if (cmd.startsWith("plugin:window|") || cmd.startsWith("plugin:webview|")) return cmd.endsWith("is_maximized") || cmd.endsWith("is_fullscreen") ? false : null;
      if (cmd.startsWith("plugin:")) return null;
      return null;
    },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
})();
