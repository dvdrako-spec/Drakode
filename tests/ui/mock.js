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
  const routes = { clients: {}, learned: {}, bridges: [] };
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
    client: "Cliente Ejemplo", text: "",
    entries: [cred("v1", "FORTICLIENT - ANA - VPN", "VPN", true)],
    creds: [cred("k1", "MICC CONSOLA - ADMIN - .EXE", ".EXE", true), cred("k2", "MICC DATOS - SA - SQL", "SQL", false), cred("k3", "CENTRALITA - ADMIN - WEB", "WEB", true)],
  }];
  const callbacks = new Map();
  let cb = 1;
  let termN = 1;
  const listeners = {};
  window.__DRAKODE_MOCK_TERM__ = true;
  window.__DRAKODE_DND__ = true;
  window.__DRAKODE_MOCK__ = { conns, emit: (event, payload) => (listeners[event] || []).forEach((id) => callbacks.get(id)?.({ event, payload, id: 0 })) };
  const handlers = {
    load_store: ({ name }) => store[name] ?? null,
    save_store: ({ name, value }) => { store[name] = value; return null; },
    save_settings: ({ patch, base }) => ({ rev: 1, value: (store.settings = { ...(store.settings || base), ...patch }) }),
    conn_list: () => conns.map((c) => {
      const own = c.protocol === "ssh" ? c.jump : c.via;
      const route = own || routes.bridges.includes(c.id) ? "" : routes.learned[c.id] ?? routes.clients[c.group.split("/")[0].trim().toLowerCase()] ?? "";
      return { ...c, route: route === c.id ? "" : route };
    }),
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
    bw_state: () => ({ unlocked, minutesLeft: unlocked ? 30 : 0, lastOk: "10:00", offline: false, error: "", pending: 0 }),
    bw_sync: () => ({ unlocked, minutesLeft: unlocked ? 30 : 0, lastOk: "10:00", offline: false, error: "", pending: 0 }),
    bw_entries: () => entries,
    bw_copy: ({ reveal }) => (reveal ? "contraseña-de-ejemplo" : null),
    conn_save: ({ conn: given }) => { const conn = { ...given, id: given.id || `n${conns.length}` }; const i = conns.findIndex((c) => c.id === conn.id); i < 0 ? conns.push(conn) : (conns[i] = conn); return conn; },
    sftp_list: () => [],
    sftp_connected: () => [],
    // 2.4: rutas, puente, túneles y cuenta de Bitwarden.
    routes_get: () => structuredClone(routes),
    route_client: ({ client, via, conns: ids }) => { const k = client.toLowerCase(); via ? (routes.clients[k] = via) : delete routes.clients[k]; ids.forEach((i) => delete routes.learned[i]); return null; },
    route_learn: ({ id, via }) => { via === null ? delete routes.learned[id] : (routes.learned[id] = via); return null; },
    route_bridge: ({ id, on }) => { routes.bridges = routes.bridges.filter((x) => x !== id); if (on) routes.bridges.push(id); return null; },
    route_check: () => 12,
    bridge_script: () => "# Texto de prueba\nWrite-Host 'Listo'",
    conn_login: () => null,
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
