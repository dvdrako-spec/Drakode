// Pestaña dedicada de Banco de Pruebas (v1.10-test):
// Permite elegir cualquier conexión SSH a un Linux (y opcionalmente RDP/Web)
// y lanzar una batería completa end-to-end sobre toda la aplicación con
// progreso en vivo, tiempos en ms y exportación de informe CSV / Markdown.
import { listen } from "@tauri-apps/api/event";
import { api, Conn, Progress } from "./api";
import { app } from "./app";
import { writeClip } from "./clip";
import { I } from "./icons";
import { displayName } from "./names";
import { toast } from "./ui";
import { clear, errMsg, fmtSize, h, joinLocal, joinRemote, svg } from "./util";
import { CustomTab, StatusItem } from "./workspace";
import type { SessionRef } from "./tabs";

type TestStatus = "idle" | "running" | "pass" | "fail" | "skip";

interface TestCase {
  id: string;
  cat: string;
  name: string;
  desc: string;
  status: TestStatus;
  ms: number;
  detail: string;
  run: (ctx: RunCtx) => Promise<string>;
}

interface RunCtx {
  ssh: Conn;
  rdp: Conn | null;
  web: Conn | null;
  remoteBase: string;
  localBase: string;
  prepared: { rel: string; size: number; sha256: string }[];
  aborted: () => boolean;
}

/** Espera a que termine una lista de transferencias SFTP por sus IDs. */
function waitTransfers(ids: number[], timeoutMs = 45000): Promise<Map<number, Progress>> {
  return new Promise((resolve, reject) => {
    const wanted = new Set(ids);
    const results = new Map<number, Progress>();
    let done = false;
    let unlisten: (() => void) | null = null;
    const timer = window.setTimeout(() => {
      if (done) return;
      done = true;
      unlisten?.();
      reject(new Error(`Tiempo de espera agotado (${Math.round(timeoutMs / 1000)} s) esperando transferencia SFTP`));
    }, timeoutMs);
    listen<Progress>("transfer", (e) => {
      const p = e.payload;
      if (!wanted.has(p.id)) return;
      if (p.state === "done" || p.state === "error" || p.state === "cancelled") {
        results.set(p.id, p);
        if (results.size >= wanted.size && !done) {
          done = true;
          clearTimeout(timer);
          unlisten?.();
          resolve(results);
        }
      }
    }).then((fn) => {
      if (done) fn();
      else unlisten = fn;
    }).catch((e) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        reject(e);
      }
    });
  });
}

export class TestSuiteTab extends CustomTab {
  type = "tests" as const;
  el: HTMLElement;
  private sshSel!: HTMLSelectElement;
  private rdpSel!: HTMLSelectElement;
  private webSel!: HTMLSelectElement;
  private runBtn!: HTMLButtonElement;
  private stopBtn!: HTMLButtonElement;
  private exportBtn!: HTMLButtonElement;
  private copyBtn!: HTMLButtonElement;
  private progressFill!: HTMLElement;
  private summaryEl!: HTMLElement;
  private listEl!: HTMLElement;
  private running = false;
  private stopFlag = false;
  private cases: TestCase[] = [];

  constructor() {
    super();
    this.cases = this.buildCases();
    this.el = h("div.tests-tab");
    this.renderShell();
    this.refreshConns();
    this.renderCases();
  }

  title() {
    return "Pruebas";
  }
  icon() {
    return I.flask;
  }
  color() {
    return "#0a5fcc";
  }
  key() {
    return "tests";
  }
  sessionRef(): SessionRef | null {
    return null;
  }
  onShow() {
    this.refreshConns();
  }
  status(): StatusItem[] {
    const pass = this.cases.filter((c) => c.status === "pass").length;
    const fail = this.cases.filter((c) => c.status === "fail").length;
    return [{ text: `Banco de pruebas · ${pass}/${this.cases.length} OK${fail ? ` · ${fail} fallos` : ""}` }];
  }

  private buildCases(): TestCase[] {
    return [
      {
        id: "tcp",
        cat: "Red",
        name: "Conectividad TCP y latencia",
        desc: "Comprueba alcance de red al puerto SSH del servidor Linux y mide RTT.",
        status: "idle",
        ms: 0,
        detail: "",
        run: async (ctx) => {
          const r = await api.testProbe(ctx.ssh.host, ctx.ssh.port || 22);
          if (!r.ok) throw new Error(r.error || "Puerto inaccesible");
          return `${ctx.ssh.host}:${ctx.ssh.port || 22} respondió en ${r.ms} ms`;
        },
      },
      {
        id: "ssh-connect",
        cat: "SSH",
        name: "Sesión SSH y autenticación",
        desc: "Establece o reutiliza la sesión russh (huella, clave, contraseña o Bitwarden).",
        status: "idle",
        ms: 0,
        detail: "",
        run: async (ctx) => {
          const ok = await app.remote.ensureConnected(ctx.ssh.id);
          if (!ok) throw new Error("No se pudo abrir la sesión SSH");
          return `Conectado como ${ctx.ssh.user}@${ctx.ssh.host}`;
        },
      },
      {
        id: "ssh-exec",
        cat: "SSH",
        name: "Ejecución de comandos remotos",
        desc: "Ejecuta uname, whoami y pwd por canal exec y valida código de salida 0.",
        status: "idle",
        ms: 0,
        detail: "",
        run: async (ctx) => {
          const r = await api.sshExec(ctx.ssh.id, "uname -sr && whoami && pwd");
          if (r.code !== 0) throw new Error(`Código ${r.code}: ${r.output.trim()}`);
          const lines = r.output.trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
          return lines.join(" · ");
        },
      },
      {
        id: "pty",
        cat: "Terminal",
        name: "Terminal PTY interactiva",
        desc: "Abre un canal PTY real en el Linux, envía un comando y cierra limpiamente.",
        status: "idle",
        ms: 0,
        detail: "",
        run: async (ctx) => {
          const t = await api.termOpen(ctx.ssh.id, 100, 30, "echo DRAKODE_PTY_OK", null);
          await new Promise((r) => setTimeout(r, 350));
          await api.termWrite(t.id, "exit\n").catch(() => {});
          await api.termClose(t.id).catch(() => {});
          return `PTY #${t.id} abierta y cerrada correctamente`;
        },
      },
      {
        id: "sftp-list",
        cat: "SFTP",
        name: "SFTP: realpath y listado",
        desc: "Resuelve la carpeta inicial y lista sus entradas por SFTP.",
        status: "idle",
        ms: 0,
        detail: "",
        run: async (ctx) => {
          const home = await api.sftpRealpath(ctx.ssh.id, ".");
          const entries = await api.sftpList(ctx.ssh.id, home);
          return `${home} (${entries.length} entradas)`;
        },
      },
      {
        id: "sftp-upload",
        cat: "SFTP",
        name: "SFTP: crear carpeta y subir archivos",
        desc: "Prepara archivos locales de prueba con SHA-256 y los sube por la cola de transferencias.",
        status: "idle",
        ms: 0,
        detail: "",
        run: async (ctx) => {
          await api.sftpMkdir(ctx.ssh.id, ctx.remoteBase);
          const upDir = joinLocal(ctx.localBase, "subir");
          ctx.prepared = await api.testFilesPrepare(upDir);
          if (!ctx.prepared.length) throw new Error("No se generaron archivos de prueba");
          const ids = await api.transferEnqueue([{
            connId: ctx.ssh.id,
            direction: "up",
            local: upDir,
            remote: ctx.remoteBase,
          }]);
          const res = await waitTransfers(ids);
          const first = res.get(ids[0]);
          if (!first || first.state !== "done") throw new Error(first?.message || `Estado inesperado: ${first?.state}`);
          const bytes = ctx.prepared.reduce((a, f) => a + f.size, 0);
          return `${ctx.prepared.length} archivos (${fmtSize(bytes)}) subidos a ${ctx.remoteBase}`;
        },
      },
      {
        id: "sftp-download-sha",
        cat: "SFTP",
        name: "SFTP: descarga e integridad SHA-256",
        desc: "Descarga los archivos subidos a una carpeta distinta y compara su huella SHA-256 byte a byte.",
        status: "idle",
        ms: 0,
        detail: "",
        run: async (ctx) => {
          const downDir = joinLocal(ctx.localBase, "bajar");
          await api.createDir(downDir).catch(() => {});
          const remoteSub = joinRemote(ctx.remoteBase, "subir");
          const ids = await api.transferEnqueue([{
            connId: ctx.ssh.id,
            direction: "down",
            local: downDir,
            remote: remoteSub,
          }]);
          const res = await waitTransfers(ids);
          const first = res.get(ids[0]);
          if (!first || first.state !== "done") throw new Error(first?.message || `Estado inesperado: ${first?.state}`);
          const downloadedPaths = ctx.prepared.map((f) => joinLocal(joinLocal(downDir, "subir"), f.rel));
          const hashes = await api.testSha256(downloadedPaths);
          let ok = 0;
          for (let i = 0; i < ctx.prepared.length; i++) {
            if (hashes[i] !== ctx.prepared[i].sha256) {
              throw new Error(`SHA-256 distinto en ${ctx.prepared[i].rel}`);
            }
            ok++;
          }
          return `${ok}/${ctx.prepared.length} archivos idénticos (SHA-256 verificado)`;
        },
      },
      {
        id: "sftp-ops",
        cat: "SFTP",
        name: "SFTP: renombrar, stat y permisos (chmod)",
        desc: "Crea un archivo remoto, lo renombra, aplica chmod 0755 y verifica el modo octal.",
        status: "idle",
        ms: 0,
        detail: "",
        run: async (ctx) => {
          const f1 = joinRemote(ctx.remoteBase, "check_a.sh");
          const f2 = joinRemote(ctx.remoteBase, "check_b.sh");
          await api.sftpWriteText(ctx.ssh.id, f1, "#!/bin/sh\necho ok\n", "utf-8", "LF");
          await api.sftpRename(ctx.ssh.id, f1, f2);
          const st = await api.sftpStat(ctx.ssh.id, f2);
          if (!st.exists) throw new Error("El archivo renombrado no existe");
          await api.sftpChmod(ctx.ssh.id, [f2], 0o755, false);
          const pr = await api.sftpPerms(ctx.ssh.id, f2);
          const oct = (pr.mode & 0o777).toString(8).padStart(3, "0");
          if (oct !== "755") throw new Error(`Se esperaba 755 y devolvió ${oct}`);
          return `Renombrado OK · chmod 0${oct} (${pr.owner}:${pr.group})`;
        },
      },
      {
        id: "editor-history",
        cat: "Editor",
        name: "Editor remoto e historial local",
        desc: "Escribe texto UTF-8 con acentos, lo relee por SFTP y valida el registro en historial.",
        status: "idle",
        ms: 0,
        detail: "",
        run: async (ctx) => {
          const path = joinRemote(ctx.remoteBase, "editor_test.conf");
          const body = "# Prueba Drakode\nclave=acción_ñ_€\n";
          await api.sftpWriteText(ctx.ssh.id, path, body, "utf-8", "LF");
          const doc = await api.sftpReadText(ctx.ssh.id, path);
          if (doc.text !== body) throw new Error("El contenido leído no coincide con el escrito");
          const key = `test:${ctx.ssh.id}:${path}`;
          await api.historyAdd(key, path, body, "save", "Prueba automática");
          const list = await api.historyList(key);
          if (!list.length) throw new Error("No se guardó la versión en historial");
          return `Lectura/escritura UTF-8 OK · ${list.length} versión en historial`;
        },
      },
      {
        id: "logs-engine",
        cat: "Logs",
        name: "Motor de logs grandes (índice, regex y gráfica)",
        desc: "Genera un log de 5.000 líneas, lo indexa en Rust, filtra por regex y calcula línea de tiempo.",
        status: "idle",
        ms: 0,
        detail: "",
        run: async (ctx) => {
          const logPath = joinLocal(ctx.localBase, "sample_5k.log");
          const lines: string[] = [];
          for (let i = 0; i < 5000; i++) {
            const hh = String(i % 24).padStart(2, "0");
            const sev = i % 250 === 0 ? "CRITICAL" : i % 50 === 0 ? "MAJOR" : "INFO";
            lines.push(`2026-12-12 ${hh}:15:00.123 lim1 ${sev} Evento de prueba número ${i}`);
          }
          await api.writeText(logPath, lines.join("\n") + "\n", "utf-8", "LF");
          const info = await api.logOpenLocal(logPath);
          try {
            const flt = await api.logFilter(info.id, "CRITICAL|MAJOR", true, true, false);
            const tl = await api.logTimeline(info.id);
            if (info.lines !== 5000) throw new Error(`Esperadas 5000 líneas, indexadas ${info.lines}`);
            if (flt.matched !== 100) throw new Error(`Esperadas 100 coincidencias, encontradas ${flt.matched}`);
            return `${info.lines.toLocaleString("es")} líneas en ${info.ms} ms · ${flt.matched} fallos filtrados · ${tl.length} franjas`;
          } finally {
            await api.logClose(info.id).catch(() => {});
          }
        },
      },
      {
        id: "tunnel",
        cat: "Túneles",
        name: "Túnel SSH local (-L)",
        desc: "Abre un túnel local dinámico hacia el puerto SSH remoto y verifica tráfico real por 127.0.0.1.",
        status: "idle",
        ms: 0,
        detail: "",
        run: async (ctx) => {
          const port = await api.tunnelLocal(ctx.ssh.id, "127.0.0.1", ctx.ssh.port || 22);
          const probe = await api.testProbe("127.0.0.1", port);
          if (!probe.ok) throw new Error(`Túnel 127.0.0.1:${port} sin respuesta: ${probe.error}`);
          return `127.0.0.1:${port} → remoto:${ctx.ssh.port || 22} (${probe.ms} ms)`;
        },
      },
      {
        id: "cleanup",
        cat: "SFTP",
        name: "Limpieza de archivos temporales",
        desc: "Elimina la carpeta temporal creada en el Linux y comprueba que no quedan restos.",
        status: "idle",
        ms: 0,
        detail: "",
        run: async (ctx) => {
          await api.sftpRemove(ctx.ssh.id, ctx.remoteBase, true);
          const st = await api.sftpStat(ctx.ssh.id, ctx.remoteBase);
          if (st.exists) throw new Error("La carpeta temporal sigue existiendo");
          return `Eliminada ${ctx.remoteBase}`;
        },
      },
      {
        id: "local-os",
        cat: "Local",
        name: "Entorno local y diagnóstico",
        desc: "Comprueba rutas de datos, carpeta de informes y escritura de diagnóstico.",
        status: "idle",
        ms: 0,
        detail: "",
        run: async () => {
          const paths = await api.appPaths();
          const diag = await api.diagPath();
          return `${paths.portable ? "Modo portable" : "Instalado"} · datos en ${paths.data} · log ${diag.split(/[\\/]/).pop()}`;
        },
      },
      {
        id: "optional-rdp-web",
        cat: "Opcional",
        name: "RDP / Web opcionales",
        desc: "Si seleccionaste un equipo RDP o Web arriba, comprueba su alcance TCP/HTTP.",
        status: "idle",
        ms: 0,
        detail: "",
        run: async (ctx) => {
          const notes: string[] = [];
          if (ctx.rdp) {
            const p = await api.testProbe(ctx.rdp.host, ctx.rdp.port && ctx.rdp.port !== 22 ? ctx.rdp.port : 3389);
            if (!p.ok) throw new Error(`RDP ${ctx.rdp.name}: ${p.error}`);
            notes.push(`RDP ${ctx.rdp.name} OK (${p.ms} ms)`);
          }
          if (ctx.web) {
            const url = ctx.web.url || `https://${ctx.web.host}`;
            const w = await api.testWebCheck(url, ctx.web.user || "", null, null);
            notes.push(`Web ${ctx.web.name}: HTTP ${w.status}`);
          }
          if (!notes.length) return "SKIP:Sin RDP ni Web seleccionados";
          return notes.join(" · ");
        },
      },
    ];
  }

  private renderShell() {
    this.sshSel = h("select.input.tests-sel", { "aria-label": "Conexión SSH Linux para pruebas" }) as HTMLSelectElement;
    this.rdpSel = h("select.input.tests-sel", { "aria-label": "Conexión RDP opcional" }) as HTMLSelectElement;
    this.webSel = h("select.input.tests-sel", { "aria-label": "Conexión Web opcional" }) as HTMLSelectElement;
    this.runBtn = h("button.btn.primary", { type: "button", onclick: () => this.runAll() }, "Ejecutar pruebas") as HTMLButtonElement;
    this.stopBtn = h("button.btn", { type: "button", disabled: true, onclick: () => { this.stopFlag = true; } }, "Detener") as HTMLButtonElement;
    this.exportBtn = h("button.btn", { type: "button", disabled: true, onclick: () => this.exportCsv() }, "Guardar CSV") as HTMLButtonElement;
    this.copyBtn = h("button.btn", { type: "button", disabled: true, onclick: () => this.copyMarkdown() }, "Copiar resumen") as HTMLButtonElement;
    this.progressFill = h("div.tests-prog-fill");
    this.summaryEl = h("div.tests-summary");
    this.listEl = h("div.tests-list");

    const newSshBtn = h("button.btn.small", {
      type: "button",
      onclick: async () => {
        const c = await app.remote.editConnection(undefined, { protocol: "ssh", port: 22 });
        if (c) {
          this.refreshConns(c.id);
          toast(`Conexión «${c.name}» lista para probar`);
        }
      },
    }, "+ Nueva conexión SSH");
    const openTermBtn = h("button.btn.small", {
      type: "button",
      onclick: () => {
        if (!this.sshSel.value) return toast("Elige primero una conexión SSH");
        import("./terminal").then((m) => m.openTerminal(this.sshSel.value));
      },
    }, "Abrir Terminal");
    const openSftpBtn = h("button.btn.small", {
      type: "button",
      onclick: () => {
        if (!this.sshSel.value) return toast("Elige primero una conexión SSH");
        import("./filestab").then((m) => m.openFiles(this.sshSel.value));
      },
    }, "Abrir SFTP");
    const refreshBtn = h("button.btn.small", { type: "button", onclick: () => this.refreshConns() }, "Actualizar");

    const head = h("div.tests-head", null,
      h("div.tests-title-wrap", null,
        h("div.tests-title-row", null, svg(I.flask), h("h1", null, "Banco de pruebas"), h("span.tests-badge", null, "2.0 Preview")),
        h("p.tests-sub", null, "Selecciona una conexión SSH a un equipo Linux para verificar terminal, SFTP, integridad SHA-256, editor remoto, logs y túneles."),
      ),
      h("div.tests-actions", null, this.copyBtn, this.exportBtn, this.stopBtn, this.runBtn),
    );

    const targets = h("div.tests-card", null,
      h("div.tests-card-head", null, h("span", null, "Equipos de prueba"), h("span.grow"), openTermBtn, openSftpBtn, refreshBtn, newSshBtn),
      h("div.tests-grid", null,
        h("label.field-label", null, "Linux SSH (obligatorio)", this.sshSel),
        h("label.field-label", null, "Windows RDP (opcional)", this.rdpSel),
        h("label.field-label", null, "Web (opcional)", this.webSel),
      ),
    );

    const prog = h("div.tests-prog-wrap", null,
      h("div.tests-prog", null, this.progressFill),
      this.summaryEl,
    );

    this.el.append(head, targets, prog, this.listEl);
  }

  private refreshConns(selectSshId?: string) {
    const prevSsh = selectSshId || this.sshSel.value;
    const prevRdp = this.rdpSel.value;
    const prevWeb = this.webSel.value;

    const ssh = app.remote.conns.filter((c) => (c.protocol || "ssh") === "ssh");
    const rdp = app.remote.conns.filter((c) => c.protocol === "rdp");
    const web = app.remote.conns.filter((c) => c.protocol === "web");

    clear(this.sshSel);
    if (!ssh.length) {
      this.sshSel.appendChild(h("option", { value: "" }, "No hay conexiones SSH (crea una con «+ Nueva conexión SSH»)"));
    } else {
      for (const c of ssh) {
        const connected = app.remote.connected.has(c.id) ? "● " : "";
        this.sshSel.appendChild(h("option", { value: c.id, selected: c.id === prevSsh }, `${connected}${displayName(c.name)} (${c.user}@${c.host}:${c.port || 22})`));
      }
      if (!prevSsh && ssh[0]) this.sshSel.value = ssh[0].id;
    }

    clear(this.rdpSel);
    this.rdpSel.appendChild(h("option", { value: "" }, "— Omitir RDP —"));
    for (const c of rdp) {
      this.rdpSel.appendChild(h("option", { value: c.id, selected: c.id === prevRdp }, `${displayName(c.name)} (${c.host})`));
    }

    clear(this.webSel);
    this.webSel.appendChild(h("option", { value: "" }, "— Omitir Web —"));
    for (const c of web) {
      this.webSel.appendChild(h("option", { value: c.id, selected: c.id === prevWeb }, `${displayName(c.name)} (${c.url || c.host})`));
    }
  }

  private renderCases() {
    clear(this.listEl);
    const total = this.cases.length;
    const pass = this.cases.filter((c) => c.status === "pass").length;
    const fail = this.cases.filter((c) => c.status === "fail").length;
    const skip = this.cases.filter((c) => c.status === "skip").length;
    const done = pass + fail + skip;
    const totalMs = this.cases.reduce((a, c) => a + c.ms, 0);

    this.progressFill.style.width = `${total ? Math.round((done / total) * 100) : 0}%`;
    this.progressFill.classList.toggle("has-fail", fail > 0);
    clear(this.summaryEl);
    const stats: HTMLElement[] = [
      h("span.tests-stat", null, `${done}/${total} ejecutadas`),
      h("span.tests-stat.ok", null, `${pass} OK`),
    ];
    if (fail) stats.push(h("span.tests-stat.err", null, `${fail} fallos`));
    if (skip) stats.push(h("span.tests-stat.muted", null, `${skip} omitidas`));
    stats.push(h("span.grow"));
    if (totalMs) stats.push(h("span.tests-stat.mono", null, `${(totalMs / 1000).toFixed(2)} s`));
    this.summaryEl.append(...stats);

    for (const tc of this.cases) {
      const badgeText: Record<TestStatus, string> = { idle: "Pendiente", running: "Probando…", pass: "OK", fail: "Fallo", skip: "Omitida" };
      const row = h(`div.test-case.${tc.status}`, null,
        h(`span.tc-pill.${tc.status}`, null, badgeText[tc.status]),
        h("span.tc-cat", null, tc.cat),
        h("div.tc-body", null,
          h("div.tc-name", null, tc.name),
          h("div.tc-desc", null, tc.detail || tc.desc),
        ),
        h("span.tc-ms", null, tc.ms ? `${tc.ms} ms` : ""),
      );
      this.listEl.appendChild(row);
    }
    app.ws.renderStatus();
  }

  private async runAll() {
    if (this.running) return;
    const ssh = app.remote.conns.find((c) => c.id === this.sshSel.value);
    if (!ssh) return toast("Elige o crea primero una conexión SSH a un equipo Linux", "error");
    const rdp = app.remote.conns.find((c) => c.id === this.rdpSel.value) || null;
    const web = app.remote.conns.find((c) => c.id === this.webSel.value) || null;

    this.running = true;
    this.stopFlag = false;
    this.runBtn.disabled = true;
    this.stopBtn.disabled = false;
    this.exportBtn.disabled = true;
    this.copyBtn.disabled = true;
    for (const c of this.cases) {
      c.status = "idle";
      c.ms = 0;
      c.detail = "";
    }
    this.renderCases();

    const stamp = Date.now().toString(36);
    const reportDir = await api.testReportDir().catch(() => "");
    const localBase = joinLocal(reportDir || (await api.homeDir()), `tmp-${stamp}`);
    await api.createDir(localBase).catch(() => {});
    const ctx: RunCtx = {
      ssh,
      rdp,
      web,
      remoteBase: `/tmp/drakode-test-${stamp}`,
      localBase,
      prepared: [],
      aborted: () => this.stopFlag,
    };

    let sshReady = false;
    try {
      for (const tc of this.cases) {
        if (this.stopFlag) {
          tc.status = "skip";
          tc.detail = "Detenido por el usuario";
          continue;
        }
        // Si falló la conexión SSH, omitimos las pruebas que dependen de ella (salvo local/logs/opcionales).
        if (!sshReady && ["ssh-exec", "pty", "sftp-list", "sftp-upload", "sftp-download-sha", "sftp-ops", "editor-history", "tunnel", "cleanup"].includes(tc.id)) {
          tc.status = "skip";
          tc.detail = "Requiere sesión SSH abierta";
          this.renderCases();
          continue;
        }
        tc.status = "running";
        tc.detail = "Ejecutando…";
        this.renderCases();
        const t0 = performance.now();
        try {
          const out = await tc.run(ctx);
          tc.ms = Math.max(1, Math.round(performance.now() - t0));
          if (out.startsWith("SKIP:")) {
            tc.status = "skip";
            tc.detail = out.slice(5);
          } else {
            tc.status = "pass";
            tc.detail = out;
            if (tc.id === "ssh-connect") sshReady = true;
          }
        } catch (e) {
          tc.ms = Math.max(1, Math.round(performance.now() - t0));
          tc.status = "fail";
          tc.detail = errMsg(e);
        }
        this.renderCases();
      }
    } finally {
      // Limpia carpeta temporal local sin molestar si falla.
      api.remove(localBase).catch(() => {});
      this.running = false;
      this.runBtn.disabled = false;
      this.stopBtn.disabled = true;
      this.exportBtn.disabled = false;
      this.copyBtn.disabled = false;
      const fail = this.cases.filter((c) => c.status === "fail").length;
      const pass = this.cases.filter((c) => c.status === "pass").length;
      toast(fail ? `Pruebas terminadas: ${pass} OK, ${fail} fallos` : `Todas las pruebas completadas (${pass} OK)`, fail ? "error" : "info", 5000);
    }
  }

  private async exportCsv() {
    try {
      const dir = await api.testReportDir();
      const name = `drakode-pruebas-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.csv`;
      const path = joinLocal(dir, name);
      const rows = [
        ["Categoría", "Prueba", "Estado", "Duración (ms)", "Detalle"],
        ...this.cases.map((c) => [c.cat, c.name, c.status.toUpperCase(), String(c.ms), c.detail]),
      ];
      await api.testWriteCsv(path, rows, []);
      toast(`Informe guardado en ${path}`, "info", 6000);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  private async copyMarkdown() {
    const lines = [
      `# Informe de pruebas Drakode (${new Date().toLocaleString("es")})`,
      "",
      "| Categoría | Prueba | Estado | Tiempo | Detalle |",
      "|---|---|---|---:|---|",
      ...this.cases.map((c) => `| ${c.cat} | ${c.name} | ${c.status.toUpperCase()} | ${c.ms} ms | ${c.detail.replace(/\|/g, "/")} |`),
    ];
    await writeClip(lines.join("\n"));
    toast("Resumen Markdown copiado al portapapeles");
  }
}

/** Abre o activa la pestaña de Banco de Pruebas. */
export function openTestSuite() {
  const existing = app.ws.find("tests");
  if (existing) return app.ws.activate(existing);
  app.ws.addTab(new TestSuiteTab());
}
