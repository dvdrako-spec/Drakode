// Prueba de conexión y pruebas automáticas (1.5.2).
//
// 1. «Prueba de conexión»: se rellenan los tres equipos del entorno de pruebas
//    (Linux por SSH/SFTP, Windows por RDP y una web) y «Conectar» comprueba
//    que se llega a cada puerto y que el usuario entra. Se recuerdan IP,
//    puerto y usuario; la contraseña nunca se guarda (ni en disco ni en logs).
// 2. «Empezar pruebas» (solo con los tres en verde): abre las pestañas de
//    verdad, una tras otra, para que se vea cada paso, y al acabar deja un
//    CSV (para Excel en español) en Documentos\Drakode\pruebas.
//
// No añade nada fijo a la pantalla: se abre desde Ajustes › Pruebas y,
// mientras corren las pruebas, solo hay un aviso pequeño abajo a la izquierda.
import { listen } from "@tauri-apps/api/event";
import { api, Conn, emptyConn, Progress } from "./api";
import { app } from "./app";
import { setMode } from "./chrome";
import { settings, TestEnv, TestHost, update } from "./settings";
import { ask, modal, toast } from "./ui";
import { errCode, errMsg, h, joinLocal } from "./util";

const ID = { linux: "prueba-linux", rdp: "prueba-rdp", web: "prueba-web", jump: "prueba-salto" } as const;
type Kind = "linux" | "rdp" | "web";

const LABEL: Record<Kind, string> = { linux: "Linux (SSH y SFTP)", rdp: "Windows (escritorio remoto)", web: "Web" };
const DEFAULT_PORT: Record<Kind, number> = { linux: 22, rdp: 3389, web: 443 };

interface Row {
  kind: Kind;
  host: HTMLInputElement;
  port: HTMLInputElement;
  user: HTMLInputElement;
  pass: HTMLInputElement;
  state: HTMLElement;
  dot: HTMLElement;
  ok: boolean;
  /** Web: cómo pide el usuario («form», «basic_ok», «none») y dirección final. */
  login?: string;
  url?: string;
}

let running = false;

// ---------- 1. Prueba de conexión ----------

export function openTestDialog() {
  if (running) return toast("Las pruebas ya están en marcha");
  const env: TestEnv = JSON.parse(JSON.stringify(settings.testEnv || {}));
  const rows = (["linux", "rdp", "web"] as Kind[]).map((k) => makeRow(k, env[k] || { host: "", port: DEFAULT_PORT[k], user: "" }));
  const start = h("button.btn.primary", { disabled: true, onclick: () => begin() }, "Empezar pruebas") as HTMLButtonElement;
  const connect = h("button.btn", { onclick: () => checkAll() }, "Conectar") as HTMLButtonElement;
  const refresh = () => (start.disabled = !rows.every((r) => r.ok));
  rows.forEach((r) => [r.host, r.port, r.user, r.pass].forEach((i) => i.addEventListener("input", () => {
    setState(r, "idle", "Sin comprobar");
    refresh();
  })));

  const d = h("div.dialog.wide.test-dialog", { role: "dialog", "aria-label": "Prueba de conexión" },
    h("h2", null, "Prueba de conexión"),
    h("p", null, "Rellena los tres equipos de pruebas y pulsa «Conectar». Drakode comprueba que llega a cada uno por su puerto y que el usuario entra. Se recuerdan la IP y el usuario; la contraseña no se guarda nunca."),
    ...rows.map((r) => rowEl(r)),
    h("p.test-note", null, "«Empezar pruebas» abre las pestañas de verdad (terminal, archivos, escritorio remoto y web) una tras otra para que veas cada paso. Al acabar deja un informe CSV en Documentos\\Drakode\\pruebas."),
    h("div.buttons", null, h("span.grow"), h("button.btn", { onclick: () => close() }, "Cerrar"), connect, start));
  const close = modal(d);

  async function checkAll() {
    const bad = rows.find((r) => !r.host.value.trim() || !r.user.value.trim() && r.kind !== "web");
    if (bad) {
      toast(`Faltan datos de ${LABEL[bad.kind]}`, "error");
      (bad.host.value.trim() ? bad.user : bad.host).focus();
      return;
    }
    remember();
    connect.disabled = true;
    try {
      // Una detrás de otra: si hay que aceptar una huella o un certificado, se pregunta de una en una.
      for (const r of rows) await check(r);
    } finally {
      connect.disabled = false;
      refresh();
    }
  }

  function remember() {
    const pick = (r: Row): TestHost => ({ host: r.host.value.trim(), port: Number(r.port.value) || DEFAULT_PORT[r.kind], user: r.user.value.trim() });
    update({ testEnv: { linux: pick(rows[0]), rdp: pick(rows[1]), web: pick(rows[2]) } });
  }

  function begin() {
    if (!rows.every((r) => r.ok)) return;
    const secrets = { linux: rows[0].pass.value, rdp: rows[1].pass.value, web: rows[2].pass.value };
    const web = { login: rows[2].login || "none", url: rows[2].url || "" };
    rows.forEach((r) => (r.pass.value = ""));
    close();
    runTests(secrets, web).catch((e) => toast(errMsg(e), "error"));
  }
}

function makeRow(kind: Kind, t: TestHost): Row {
  const input = (value: string, label: string, type = "text", width = "") =>
    h("input.input", { value, type, "aria-label": label, spellcheck: false, autocomplete: "off", style: width ? { width } : null }) as HTMLInputElement;
  return {
    kind,
    host: input(t.host, kind === "web" ? "IP o dirección" : "IP"),
    port: input(String(t.port || DEFAULT_PORT[kind]), "Puerto", "number", "84px"),
    user: input(t.user, kind === "web" ? "Usuario (si la web pide entrar)" : "Usuario"),
    pass: input("", "Contraseña", "password"),
    state: h("span.test-state", null, "Sin comprobar"),
    dot: h("span.dot"),
    ok: false,
  };
}

function rowEl(r: Row): HTMLElement {
  const f = (label: string, el: HTMLElement, grow = true) => h("label.field-label", { style: grow ? { flex: "1 1 0", minWidth: "0" } : null }, label, el);
  return h("div.box.test-row", null,
    h("div.test-head", null, r.dot, h("b", null, LABEL[r.kind]), h("span.grow"), r.state),
    h("div.test-fields", null,
      f(r.kind === "web" ? "IP o dirección" : "IP", r.host),
      f("Puerto", r.port, false),
      f(r.kind === "rdp" ? "Usuario (o DOMINIO\\usuario)" : r.kind === "web" ? "Usuario (opcional)" : "Usuario", r.user),
      f(r.kind === "web" ? "Contraseña (opcional)" : "Contraseña", r.pass)));
}

function setState(r: Row, s: "idle" | "busy" | "ok" | "fail", text: string) {
  r.ok = s === "ok";
  r.dot.style.background = s === "ok" ? "var(--ok)" : s === "fail" ? "var(--danger)" : s === "busy" ? "var(--warn, #c98a00)" : "var(--muted)";
  r.state.textContent = text;
  r.state.className = `test-state ${s}`;
}

/** Dirección de la web a partir de lo escrito (IP o dirección) y el puerto. */
function webUrl(typed: string, port: number): string {
  let t = typed.trim();
  if (!/^[a-z]+:\/\//i.test(t)) t = `${port === 80 || port === 8080 ? "http" : "https"}://${t}`;
  try {
    const u = new URL(t);
    const def = u.protocol === "http:" ? 80 : 443;
    if (!u.port && port && port !== def) u.port = String(port);
    return u.toString();
  } catch {
    return t;
  }
}

async function check(r: Row) {
  const port = Number(r.port.value) || DEFAULT_PORT[r.kind];
  const typed = r.host.value.trim();
  let host = typed;
  let probePort = port;
  if (r.kind === "web") {
    try {
      const u = new URL(webUrl(typed, port));
      host = u.hostname;
      probePort = Number(u.port) || (u.protocol === "http:" ? 80 : 443);
    } catch {
      return setState(r, "fail", "Dirección no válida");
    }
  }
  const user = r.user.value.trim();
  const pass = r.pass.value;
  setState(r, "busy", `Comprobando ${host}:${probePort}…`);
  const probe = await api.testProbe(host, probePort).catch((e) => ({ ok: false, ms: 0, error: errMsg(e) }));
  if (!probe.ok) return setState(r, "fail", probe.error);
  const reach = `Puerto ${probePort} abierto (${probe.ms} ms)`;
  if (r.kind !== "web" && !pass) return setState(r, "fail", `${reach}. Falta la contraseña`);
  setState(r, "busy", `${reach}. Probando el usuario…`);
  try {
    if (r.kind === "linux") await checkSsh(host, port, user, pass);
    else if (r.kind === "rdp") await checkRdp(host, port, user, pass);
    else {
      const w = await checkWeb(webUrl(typed, port), user, pass);
      r.login = w.login;
      r.url = w.url;
      return setState(r, "ok", `${reach}. ${w.detail}`);
    }
    setState(r, "ok", `${reach}. Usuario aceptado`);
  } catch (e) {
    const code = errCode(e);
    if (code === "auth_failed") return setState(r, "fail", `${reach}, pero el usuario o la contraseña no se aceptan`);
    if (code === "cancel") return setState(r, "fail", `${reach}. Cancelado: no se aceptó la huella o el certificado`);
    setState(r, "fail", errMsg(e));
  }
}

function baseConn(id: string, name: string, extra: Partial<Conn>): Conn {
  return { ...emptyConn(), id, name, group: "Pruebas de Drakode", ...extra };
}

async function checkSsh(host: string, port: number, user: string, pass: string) {
  // Si ya estaba abierta (otra IP u otro usuario), se cierra antes.
  await app.remote.disconnect(ID.linux).catch(() => {});
  const c = await api.connTemp(baseConn(ID.linux, "Pruebas · Linux", { host, port, user, protocol: "ssh", legacyAlgorithms: false }));
  await app.remote.reloadConns();
  await sshConnect(c, pass);
}

/** Conecta por SSH con la contraseña escrita; la huella nueva se pregunta como siempre. */
async function sshConnect(c: Conn, pass: string, autoAccept?: string) {
  let accept: string | undefined;
  for (let i = 0; i < 3; i++) {
    try {
      await api.sftpConnect(c.id, pass, accept, settings.keepAlive ?? 30);
      app.remote.connected.add(c.id);
      app.remote.onConnChange();
      return;
    } catch (e) {
      const code = errCode(e);
      if (code !== "hostkey_unknown" && code !== "hostkey_changed") throw e;
      const [fp, old] = errMsg(e).split("|");
      if (autoAccept && fp === autoAccept && code === "hostkey_unknown") accept = fp;
      else if (await app.remote.askHostKey(c, fp, code === "hostkey_changed" ? old : undefined)) accept = fp;
      else throw { code: "cancel", message: "Huella no aceptada" };
    }
  }
  throw { code: "error", message: "No se pudo conectar" };
}

async function checkRdp(host: string, port: number, user: string, pass: string) {
  const c = await api.connTemp(baseConn(ID.rdp, "Pruebas · Windows", { host, port, user, protocol: "rdp" }));
  await app.remote.reloadConns();
  let accept: string | null = null;
  for (let i = 0; i < 3; i++) {
    try {
      await api.rdpCheck(c.id, pass, accept);
      return;
    } catch (e) {
      const code = errCode(e);
      if (code !== "cert_unknown" && code !== "cert_changed") throw e;
      const [fp, old] = errMsg(e).split("|");
      const { askCert } = await import("./rdp");
      if (await askCert(c, fp, old)) accept = fp;
      else throw { code: "cancel", message: "Certificado no aceptado" };
    }
  }
}

async function checkWeb(url: string, user: string, pass: string) {
  let accept: string | null = null;
  for (let i = 0; i < 3; i++) {
    try {
      const w = await api.testWebCheck(url, user, pass || null, accept);
      const u = new URL(w.url || url);
      await api.connTemp(baseConn(ID.web, "Pruebas · Web", { host: u.hostname, port: Number(u.port) || (u.protocol === "http:" ? 80 : 443), user, url: w.url || url, protocol: "web" }));
      await app.remote.reloadConns();
      if (!user || !pass) w.detail += " (sin usuario y contraseña, la prueba de entrar saldrá como fallo)";
      return w;
    } catch (e) {
      const code = errCode(e);
      if (code !== "cert_unknown" && code !== "cert_changed") throw e;
      const [host, fp, old] = errMsg(e).split("|");
      const ok = old
        ? await ask(`¡El certificado de ${host} ha cambiado!`, `Antes: ${old}\nAhora: ${fp}\n\nAcéptalo solo si sabes por qué ha cambiado.`,
          [{ label: "Cancelar", value: false, primary: true }, { label: "Aceptar el nuevo", value: true, danger: true }], false)
        : await ask(`Certificado de ${host}`, `La web usa un certificado propio (autofirmado).\n\nHuella SHA-256:\n${fp}\n\nSi lo aceptas, Drakode lo recordará para este equipo (también en la pestaña web).`,
          [{ label: "Cancelar", value: false }, { label: "Aceptar y recordar", value: true, primary: true }], false);
      if (!ok) throw { code: "cancel", message: "Certificado no aceptado" };
      accept = fp;
    }
  }
  throw { code: "error", message: "No se pudo comprobar la web" };
}

// ---------- 2. Pruebas automáticas ----------

interface Result {
  test: string;
  ok: boolean;
  ms: number;
  error: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean | Promise<boolean>, ms: number, every = 250): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return true;
    await sleep(every);
  }
  return !!(await cond());
}

/** Comillas simples para el shell del servidor. */
const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

function stamp() {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

class Runner {
  results: Result[] = [];
  stopped = false;
  private panel: HTMLElement;
  private now: HTMLElement;
  private count: HTMLElement;

  constructor(public dir: string, private total: number) {
    this.now = h("div.test-now", null, "Preparando…");
    this.count = h("div.test-count");
    this.panel = h("div.test-run", { role: "status", "aria-live": "polite" },
      h("div.test-run-head", null, h("div.spinner"), h("b", null, "Pruebas automáticas"), h("span.grow"),
        h("button.btn.small", { onclick: () => this.stop() }, "Parar")),
      this.now, this.count);
    document.body.append(this.panel);
    this.paint();
  }

  stop() {
    this.stopped = true;
    this.now.textContent = "Parando al terminar este paso…";
  }

  private paint() {
    const ok = this.results.filter((r) => r.ok).length;
    const bad = this.results.length - ok;
    this.count.textContent = `${this.results.length} de ~${this.total} · ${ok} bien${bad ? ` · ${bad} con fallo` : ""}`;
  }

  /** Un paso: se cronometra y, si falla, se apunta el error y se sigue con el siguiente. */
  async step(test: string, fn: () => Promise<unknown>, timeoutMs = 60_000): Promise<boolean> {
    if (this.stopped) return false;
    this.now.textContent = test;
    const t0 = performance.now();
    let ok = true;
    let error = "";
    let timer = 0;
    try {
      await Promise.race([fn(), new Promise((_, rej) => (timer = window.setTimeout(() => rej(new Error(`No terminó en ${Math.round(timeoutMs / 1000)} s`)), timeoutMs)))]);
    } catch (e) {
      ok = false;
      error = e instanceof Error ? e.message : errMsg(e);
    } finally {
      clearTimeout(timer);
    }
    this.results.push({ test, ok, ms: Math.round(performance.now() - t0), error });
    this.paint();
    return ok;
  }

  close() {
    this.panel.remove();
  }
}

/** Escucha los avisos de transferencias para esperar a que acaben. */
function transferWatcher() {
  const states = new Map<number, Progress>();
  const un = listen<Progress>("transfer", (e) => states.set(e.payload.id, e.payload));
  return {
    async wait(ids: number[], ms: number) {
      const finished = (p?: Progress) => !!p && (p.state === "done" || p.state === "error" || p.state === "cancelled");
      const ok = await waitFor(() => ids.every((id) => finished(states.get(id))), ms, 300);
      if (!ok) throw new Error("Las transferencias no terminaron a tiempo");
      const bad = ids.map((id) => states.get(id)!).filter((p) => p.state !== "done");
      if (bad.length) throw new Error(bad.map((p) => `${p.name}: ${p.message || p.state}`).join(" · "));
    },
    dispose: () => un.then((f) => f()),
  };
}

/** Escucha la pestaña web: cuántas páginas ha terminado de cargar. */
function webWatcher() {
  const loads = new Map<string, number>();
  const un = listen<{ label: string; kind: string }>("web", (e) => {
    if (e.payload.kind === "loaded") loads.set(e.payload.label, (loads.get(e.payload.label) || 0) + 1);
  });
  return { loads: (label: string) => loads.get(label) || 0, dispose: () => un.then((f) => f()) };
}

async function runTests(secrets: Record<Kind, string>, web: { login: string; url: string }) {
  running = true;
  (window as unknown as { __drakodeTest?: boolean }).__drakodeTest = true;
  const dir = await api.testReportDir();
  const r = new Runner(dir, 17);
  const transfers = transferWatcher();
  const webs = webWatcher();
  try {
    await sshTests(r, secrets.linux);
    await sftpTests(r, transfers);
    await rdpTests(r);
    await webTests(r, webs, web.login, secrets.web);
  } finally {
    transfers.dispose();
    webs.dispose();
    r.close();
    running = false;
    (window as unknown as { __drakodeTest?: boolean }).__drakodeTest = false;
  }
  const csv = joinLocal(dir, "resultado.csv");
  const rows = [["prueba", "resultado", "duración (s)", "error"],
    ...r.results.map((x) => [x.test, x.ok ? "ok" : "fallo", (x.ms / 1000).toFixed(2).replace(".", ","), x.error])];
  let written = "";
  try {
    written = await api.testWriteCsv(csv, rows, Object.values(secrets).filter(Boolean));
  } catch (e) {
    toast(`No se pudo guardar el CSV: ${errMsg(e)}`, "error");
  }
  secrets.linux = secrets.rdp = secrets.web = "";
  showResults(r, dir, written);
}

// ----- SSH -----

async function sshTests(r: Runner, pass: string) {
  const term = await import("./terminal");
  let t: import("./terminal").TerminalTab | undefined;
  await r.step("SSH · conectar y abrir la terminal", async () => {
    if (!(await app.remote.ensureConnected(ID.linux))) throw new Error("No se pudo conectar por SSH");
    t = await term.openTerminal(ID.linux);
    if (!t) throw new Error("No se abrió la pestaña de la terminal");
    if (!(await waitFor(() => t!.state === "open", 20_000))) throw new Error("La terminal no llegó a abrirse");
  }, 30_000);
  if (!t) return;
  const tab = t;
  const typeAndSee = async (cmd: string, expect: string, ms = 10_000) => {
    await sleep(600);
    tab.typeLine(cmd);
    if (!(await waitFor(() => tab.screenText().includes(expect), ms))) throw new Error(`No apareció «${expect}» en la terminal`);
  };
  await r.step("SSH · escribir un comando en la terminal", () => typeAndSee("echo DRAKODE-PRUEBA-$((6*7))", "DRAKODE-PRUEBA-42"), 20_000);
  await r.step("SSH · comandos en segundo plano", async () => {
    const o = await api.sshExec(ID.linux, "uname -s && whoami && hostname");
    if (o.timedOut) throw new Error("El comando no terminó");
    if (o.code !== 0) throw new Error(`Terminó con código ${o.code}: ${o.output.trim().slice(0, 200)}`);
    if (!o.output.includes(settings.testEnv.linux.user)) throw new Error(`La salida no muestra el usuario: ${o.output.trim().slice(0, 200)}`);
  }, 20_000);
  await r.step("SSH · reconexión automática tras un corte", async () => {
    if (!settings.autoReconnect) throw new Error("La reconexión automática está desactivada en Ajustes › Conexiones");
    await api.testDrop(ID.linux);
    if (!(await waitFor(() => tab.state !== "open", 10_000))) throw new Error("La terminal no notó el corte");
    if (!(await waitFor(() => tab.state === "open", 45_000, 500))) throw new Error("La terminal no se reconectó sola en 45 s");
    await typeAndSee("echo DRAKODE-RECONECTADO-$((1+1))", "DRAKODE-RECONECTADO-2");
  }, 70_000);
  await r.step("SSH · salto por bastión (el Linux hacia sí mismo)", async () => {
    const env = settings.testEnv.linux;
    const c = await api.connTemp(baseConn(ID.jump, "Pruebas · Linux por salto", { host: "127.0.0.1", port: env.port || 22, user: env.user, protocol: "ssh", jump: ID.linux, legacyAlgorithms: false }));
    await app.remote.reloadConns();
    // Es el mismo equipo: si la huella coincide con la suya, se acepta sin preguntar.
    const known = await api.knownHostsList().catch(() => []);
    const own = known.find((k) => k.host === `${env.host}:${env.port || 22}`)?.fingerprint;
    await sshConnect(c, pass, own);
    const jt = await term.openTerminal(ID.jump);
    if (!jt) throw new Error("No se abrió la terminal por el salto");
    if (!(await waitFor(() => jt.state === "open", 20_000))) throw new Error("La terminal por el salto no llegó a abrirse");
    await sleep(600);
    jt.typeLine("echo DRAKODE-SALTO-$((3+4))");
    if (!(await waitFor(() => jt.screenText().includes("DRAKODE-SALTO-7"), 10_000))) throw new Error("No apareció la respuesta por el salto");
    await sleep(1500);
    await app.ws.closeTab(jt, true);
    await app.remote.disconnect(ID.jump);
  }, 60_000);
  app.ws.activate(tab);
}

// ----- SFTP -----

async function sftpTests(r: Runner, transfers: ReturnType<typeof transferWatcher>) {
  if (!app.remote.connected.has(ID.linux)) {
    await r.step("SFTP · conexión", async () => {
      throw new Error("Sin conexión SSH: no se pueden probar los archivos");
    });
    return;
  }
  const src = joinLocal(joinLocal(r.dir, "archivos"), "origen");
  const down = joinLocal(joinLocal(r.dir, "archivos"), "bajado");
  const remote = `/tmp/drakode-prueba-${stamp()}`;
  let files: { rel: string; size: number; sha256: string }[] = [];
  const remoteSums = async (rels: string[]) => {
    const o = await api.sshExec(ID.linux, `cd ${q(remote)} && sha256sum ${rels.map(q).join(" ")}`);
    if (o.code !== 0) throw new Error(`sha256sum falló en el servidor: ${o.output.trim().slice(0, 200)}`);
    const m = new Map<string, string>();
    for (const line of o.output.split("\n")) {
      const mm = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line.trim());
      if (mm) m.set(mm[2], mm[1]);
    }
    return m;
  };
  const ok = await r.step("SFTP · preparar archivos y carpeta en el servidor", async () => {
    files = await api.testFilesPrepare(src);
    await api.createDir(down).catch(() => {});
    await api.sftpMkdir(ID.linux, remote);
    setMode("remote");
    await app.remote.showAt(ID.linux, src, remote);
  }, 20_000);
  if (!ok) return;
  const top = ["prueba-texto.txt", "prueba-binaria.bin", "carpeta de prueba"];
  await r.step("SFTP · subir archivos y una carpeta", async () => {
    const ids = await api.transferEnqueue(top.map((name) => ({ connId: ID.linux, direction: "up" as const, local: joinLocal(src, name), remote })));
    await transfers.wait(ids, 120_000);
    await app.remote.refreshPanes();
  }, 130_000);
  await r.step("SFTP · comprobar que lo subido es idéntico (SHA-256)", async () => {
    const m = await remoteSums(files.map((f) => f.rel));
    const bad = files.filter((f) => m.get(f.rel) !== f.sha256).map((f) => f.rel);
    if (bad.length) throw new Error(`Distinto o no llegó: ${bad.join(", ")}`);
  }, 30_000);
  await r.step("SFTP · bajar archivos y la carpeta", async () => {
    const ids = await api.transferEnqueue(top.map((name) => ({ connId: ID.linux, direction: "down" as const, local: down, remote: `${remote}/${name}` })));
    await transfers.wait(ids, 120_000);
    const local = await api.testSha256(files.map((f) => joinLocal(down, f.rel.replace(/\//g, "\\"))));
    const bad = files.filter((f, i) => local[i] !== f.sha256).map((f) => f.rel);
    if (bad.length) throw new Error(`Lo bajado no es idéntico o falta: ${bad.join(", ")}`);
  }, 130_000);
  await r.step("SFTP · sincronizar un cambio (subir solo lo cambiado)", async () => {
    const changed = await api.testTouch(joinLocal(src, "prueba-texto.txt"));
    await sleep(1100);
    const plan = await api.syncPlan(ID.linux, src, remote, "up", false, []);
    if (!plan.actions.some((a) => a.action === "upload" && a.rel === "prueba-texto.txt")) throw new Error("La sincronización no vio el archivo cambiado");
    const res = await api.syncApply(plan.id, plan.actions.map((_, i) => i));
    if (res.errors.length) throw new Error(res.errors.join(" · "));
    const same = await waitFor(async () => (await remoteSums(["prueba-texto.txt"]).catch(() => new Map())).get("prueba-texto.txt") === changed, 60_000, 1000);
    if (!same) throw new Error("El archivo cambiado no llegó igual al servidor");
    await app.remote.refreshPanes();
  }, 80_000);
  await sleep(1500);
  await r.step("SFTP · borrar la carpeta de prueba del servidor", async () => {
    if (!remote.startsWith("/tmp/drakode-prueba-")) throw new Error("Ruta inesperada");
    const o = await api.sshExec(ID.linux, `rm -rf -- ${q(remote)}`);
    if (o.code !== 0) throw new Error(o.output.trim().slice(0, 200));
    await app.remote.refreshPanes();
  }, 30_000);
}

// ----- RDP -----

/** ¿Hay algo pintado en el lienzo? (no todo de un mismo color). */
function painted(c: HTMLCanvasElement): boolean {
  if (!c.width || !c.height) return false;
  const s = document.createElement("canvas");
  s.width = 32;
  s.height = 32;
  const g = s.getContext("2d")!;
  g.drawImage(c, 0, 0, 32, 32);
  const d = g.getImageData(0, 0, 32, 32).data;
  for (let i = 4; i < d.length; i += 4) if (Math.abs(d[i] - d[0]) + Math.abs(d[i + 1] - d[1]) + Math.abs(d[i + 2] - d[2]) > 24) return true;
  return false;
}

async function rdpTests(r: Runner) {
  const c = app.remote.conns.find((x) => x.id === ID.rdp);
  if (!c) return;
  const m = await import("./rdp");
  const save = async (tab: import("./rdp").RdpTab | undefined, name: string) => {
    if (!tab) return "";
    try {
      return await api.testSavePng(joinLocal(r.dir, name), tab.canvas.toDataURL("image/png"));
    } catch {
      return "";
    }
  };
  let tab: import("./rdp").RdpTab | undefined;
  const shown = async (what: string, capture: string) => {
    const ok = await waitFor(() => !!tab && tab.phase === "open" && painted(tab.canvas), 40_000, 500);
    if (!ok) {
      const why = tab?.message() || (tab?.phase === "open" ? "Conectado, pero no llegó imagen" : "No llegó a conectar");
      const png = await save(tab, capture);
      throw new Error(`${what}: ${why}${png ? ` (captura: ${capture})` : ""}`);
    }
  };
  await r.step("RDP · conectar y ver el escritorio", async () => {
    m.openRdp(c);
    tab = app.ws.find(`rdp:${ID.rdp}`) as import("./rdp").RdpTab | undefined;
    if (!tab) throw new Error("No se abrió la pestaña");
    await shown("Escritorio remoto", "rdp-fallo-conectar.png");
  }, 50_000);
  if (!tab || tab.phase !== "open") return;
  await sleep(2500);
  await r.step("RDP · volver a conectar", async () => {
    tab!.reconnectNow();
    await sleep(500);
    await shown("Reconectar", "rdp-fallo-reconectar.png");
  }, 50_000);
  await sleep(2000);
}

// ----- Web -----

async function webTests(r: Runner, webs: ReturnType<typeof webWatcher>, login: string, pass: string) {
  const c = app.remote.conns.find((x) => x.id === ID.web);
  if (!c) return;
  const m = await import("./webtab");
  let tab: import("./webtab").WebTab | undefined;
  const capture = async (name: string) => {
    if (!tab?.label) return "";
    try {
      const p = await api.webCapture(tab.label);
      await api.testCopy(p, joinLocal(r.dir, name));
      return name;
    } catch {
      return "";
    }
  };
  const loaded = await r.step("Web · abrir y cargar la página", async () => {
    m.openWebTab(c);
    tab = app.ws.find(`web:${ID.web}:`) as import("./webtab").WebTab | undefined;
    if (!tab) throw new Error("No se abrió la pestaña");
    const ok = await waitFor(() => !!tab!.label && webs.loads(tab!.label) > 0, 40_000, 300);
    if (!ok) {
      const png = await capture("web-fallo-cargar.png");
      throw new Error(`La página no terminó de cargar en 40 s${png ? ` (captura: ${png})` : ""}`);
    }
  }, 50_000);
  if (!loaded || !tab?.label) return;
  await sleep(2500);
  // 1.5.3: la entrada siempre se prueba y queda en el CSV (antes se saltaba si
  // la prueba de conexión no veía el formulario, que muchas webs dibujan con JavaScript).
  await r.step("Web · entrar con el usuario", async () => {
    const user = settings.testEnv.web.user;
    if (!user || !pass) throw new Error("Falta el usuario o la contraseña de la web en la prueba de conexión");
    if (login === "basic_ok") return; // Autenticación básica: ya se comprobó el usuario al conectar.
    const label = tab!.label;
    const state = () => api.webLoginState(label).catch(() => "unknown" as const);
    const before = webs.loads(label);
    await api.webLogin(label, user, pass);
    if ((await state()) === "unknown" && !(await waitFor(async () => (await state()) !== "unknown", 3000, 500))) {
      // Sin forma de preguntar a la página (fuera de Windows): basta con que cambie.
      if (await waitFor(() => webs.loads(label) > before, 20_000, 300)) return;
      const png = await capture("web-fallo-entrar.png");
      throw new Error(`La página no cambió tras entrar${png ? ` (captura: ${png})` : ""}`);
    }
    // Primero tiene que aparecer el formulario (puede dibujarse tarde)…
    let sawForm = false;
    const gone = await waitFor(async () => {
      const st = await state();
      if (st === "form") sawForm = true;
      return sawForm && st === "none";
    }, 25_000, 500);
    if (gone) return;
    const png = await capture("web-fallo-entrar.png");
    const shot = png ? ` (captura: ${png})` : "";
    if (!sawForm) throw new Error(`No apareció ningún formulario de entrada en la página${shot}`);
    throw new Error(`Sigue en la página de entrada: ¿usuario o contraseña incorrectos?${shot}`);
  }, 40_000);
  await sleep(2500);
}

// ----- resultado -----

function showResults(r: Runner, dir: string, csv: string) {
  const ok = r.results.filter((x) => x.ok).length;
  const list = h("div.test-results", null,
    ...r.results.map((x) => h("div.test-res", null,
      h(`span.test-mark.${x.ok ? "ok" : "fail"}`, null, x.ok ? "✓" : "✗"),
      h("span.test-name", null, x.test),
      h("span.test-ms", null, `${(x.ms / 1000).toFixed(1).replace(".", ",")} s`),
      x.error ? h("span.test-err", null, x.error) : null)));
  const open = async (p: string) => {
    api.openWithSystem(p).catch((e) => toast(errMsg(e), "error"));
  };
  const d = h("div.dialog.wide", { role: "dialog", "aria-label": "Resultado de las pruebas" },
    h("h2", null, r.stopped ? `Pruebas paradas: ${ok} de ${r.results.length} bien` : `Pruebas terminadas: ${ok} de ${r.results.length} bien`),
    h("p", null, csv ? `Informe: ${csv}` : "No se pudo guardar el informe CSV."),
    list,
    h("div.buttons", null,
      h("button.btn", { onclick: () => { close(); closeTestTabs(); } }, "Cerrar pestañas de prueba"),
      h("span.grow"),
      h("button.btn", { onclick: () => open(dir) }, "Abrir carpeta"),
      csv ? h("button.btn", { onclick: () => open(csv) }, "Abrir CSV") : null,
      h("button.btn.primary", { onclick: () => close() }, "Cerrar")));
  const close = modal(d);
}

/** Cierra las pestañas de las pruebas y olvida las conexiones temporales. */
export async function closeTestTabs() {
  const ids: string[] = Object.values(ID);
  for (const g of app.ws.groups) {
    for (const t of [...g.tabs]) {
      const conn = (t as any).conn as Conn | undefined;
      if (conn && ids.includes(conn.id)) await app.ws.closeTab(t, true);
    }
  }
  for (const id of ids) {
    if (app.remote.connected.has(id)) await app.remote.disconnect(id);
    await api.connDelete(id).catch(() => {});
  }
  await app.remote.reloadConns();
}

// ---------- 1.7: prueba de Bitwarden ----------

/** CLI ✔/✘, desbloqueo, sincronización y una línea ✔/✘ por conexión enlazada. */
export async function bitwardenTest(out: HTMLElement) {
  const { clear } = await import("./util");
  clear(out);
  const line = (ok: boolean | null, label: string, detail = "") =>
    out.append(h(`div.bw-check-row${ok === false ? ".bad" : ok ? ".ok" : ""}`, null, h("span.mark", null, ok === null ? "·" : ok ? "✔" : "✘"), h("b", null, label), detail ? h("span.muted", null, ` · ${detail}`) : null));
  const cfg = settings.bitwarden || { server: "", cli: "" };
  const st = await api.bwStatus(cfg.server, cfg.cli).catch((e) => {
    line(false, "CLI de Bitwarden (bw)", errMsg(e));
    return null;
  });
  if (!st) return;
  line(st.installed, "CLI de Bitwarden (bw)", st.installed ? `${st.version} · ${st.path}` : "no encontrada: winget install Bitwarden.CLI");
  if (!st.installed) return;
  line(st.status !== "unauthenticated" && !!st.status, "Sesión iniciada", st.userEmail || st.serverUrl || st.status);
  const bw = await import("./bwkey");
  if (!st.unlocked) {
    line(false, "Desbloqueada", "pulsa la llave › Desbloquear y vuelve a probar");
    return;
  }
  line(true, "Desbloqueada", `quedan ${st.minutesLeft} min`);
  const ok = await bw.sync(true);
  const s = bw.bwState();
  line(ok, "Sincronización", ok ? `a las ${s.lastOk}` : `sin conexión con el servidor: se usa la copia local${s.lastOk ? ` (última ${s.lastOk})` : ""}`);
  const linked = app.remote.conns.filter((c) => c.secretSource === "bitwarden" && bw.bwState(bw.ofTeam(c)).unlocked);
  const unlinked = app.remote.conns.filter((c) => c.secretSource !== "bitwarden" && (c.protocol || "ssh") !== "cred" && c.auth !== "key" && c.auth !== "agent");
  if (!linked.length) {
    line(null, "Conexiones enlazadas", "ninguna. Ajustes › Bitwarden › Cargar conexiones");
    return;
  }
  line(null, `Conexiones enlazadas: ${linked.length}`, unlinked.length ? `${unlinked.length} sin enlazar (piden la contraseña a mano)` : "");
  const res = await api.bwCheck(linked.map((c) => c.id)).catch((e) => {
    line(false, "Comprobar entradas", errMsg(e));
    return null;
  });
  if (!res) return;
  const bad = res.filter((r) => !r.ok);
  for (const r of [...bad, ...res.filter((x) => x.ok)]) line(r.ok, r.name, r.ok ? "" : r.message);
  toast(bad.length ? `Bitwarden: ${bad.length} de ${res.length} conexiones con problema` : `Bitwarden: las ${res.length} conexiones enlazadas están bien`, bad.length ? "error" : "info");
}
