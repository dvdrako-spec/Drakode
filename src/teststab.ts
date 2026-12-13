// Banco de Pruebas y Revisión QA (Drakode Studio 2.0):
// 1. «Qué ha cambiado y Revisión»: lista transparente de mejoras, novedades y partes
//    sin cambios (Antes vs Ahora), con botón «Probar ahora», veredicto (OK / Mejorable / Fallo)
//    y anotaciones persistentes en disco.
// 2. «Batería E2E Automática»: 19 pruebas reales contra tu servidor Linux SSH + IDE + Agentes + Bóvedas.
// 3. «Cuaderno de Fallos e Ideas»: anota cualquier fallo o idea y copia el informe completo
//    en Markdown con 1 clic para compartirlo.
import { listen } from "@tauri-apps/api/event";
import { api, Conn, Progress } from "./api";
import { app } from "./app";
import { writeClip } from "./clip";
import { I } from "./icons";
import { displayName } from "./names";
import { toast } from "./ui";
import { clear, debounce, errMsg, fmtSize, h, joinLocal, joinRemote, svg } from "./util";
import { CustomTab, StatusItem } from "./workspace";
import type { SessionRef } from "./tabs";

type TestStatus = "idle" | "running" | "pass" | "fail" | "skip";
type Verdict = "pending" | "ok" | "improve" | "bug";
type BugSev = "blocker" | "bug" | "visual" | "idea";

interface TestCase {
  id: string;
  cat: string;
  name: string;
  desc: string;
  status: TestStatus;
  ms: number;
  detail: string;
  needsSsh?: boolean;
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

interface ReviewItem {
  id: string;
  area: "Estética" | "Flota" | "SSH" | "SFTP" | "RDP / Web" | "IDE" | "Asistente" | "Seguridad";
  kind: "nuevo" | "mejorado" | "igual";
  title: string;
  before: string;
  after: string;
  tryLabel?: string;
  tryAction?: () => void;
}

interface BugNote {
  id: string;
  area: string;
  sev: BugSev;
  text: string;
  at: string;
}

interface QaStore {
  verdicts: Record<string, Verdict>;
  notes: Record<string, string>;
  bugs: BugNote[];
}

const QA_STORE_KEY = "qa_review_v2";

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
  private view: "review" | "auto" | "bugs" = "review";
  private areaFilter = "Todos";
  private qa: QaStore = { verdicts: {}, notes: {}, bugs: [] };
  private reviewItems: ReviewItem[];
  private cases: TestCase[];

  private navEl!: HTMLElement;
  private kpiEl!: HTMLElement;
  private contentEl!: HTMLElement;
  private sshSel!: HTMLSelectElement;
  private rdpSel!: HTMLSelectElement;
  private webSel!: HTMLSelectElement;
  private runBtn!: HTMLButtonElement;
  private stopBtn!: HTMLButtonElement;
  private exportBtn!: HTMLButtonElement;
  private progressFill!: HTMLElement;
  private summaryEl!: HTMLElement;
  private listEl!: HTMLElement;
  private running = false;
  private stopFlag = false;

  private saveQa = debounce(() => {
    api.saveStore(QA_STORE_KEY, this.qa).catch(() => {});
  }, 300);

  constructor() {
    super();
    this.reviewItems = this.buildReviewItems();
    this.cases = this.buildCases();
    this.el = h("div.tests-tab.qa-workbench");
    this.renderShell();
    this.loadQa();
  }

  title() {
    return "Pruebas y QA";
  }
  icon() {
    return I.flask;
  }
  color() {
    return "#3b82f6";
  }
  key() {
    return "tests";
  }
  sessionRef(): SessionRef | null {
    return null;
  }
  onShow() {
    if (this.view === "auto") this.refreshConns();
  }
  status(): StatusItem[] {
    const ok = Object.values(this.qa.verdicts).filter((v) => v === "ok").length;
    const bugs = Object.values(this.qa.verdicts).filter((v) => v === "bug").length + this.qa.bugs.length;
    const pass = this.cases.filter((c) => c.status === "pass").length;
    return [{ text: `QA · ${ok}/${this.reviewItems.length} revisadas OK · ${bugs} fallos anotados · E2E ${pass}/${this.cases.length}` }];
  }

  private async loadQa() {
    try {
      const saved = await api.loadStore<Partial<QaStore>>(QA_STORE_KEY);
      if (saved && typeof saved === "object") {
        this.qa = {
          verdicts: saved.verdicts || {},
          notes: saved.notes || {},
          bugs: Array.isArray(saved.bugs) ? saved.bugs : [],
        };
      }
    } catch {}
    this.renderCurrentView();
  }

  private buildReviewItems(): ReviewItem[] {
    const firstSsh = () => app.remote.conns.find((c) => (c.protocol || "ssh") === "ssh");
    return [
      {
        id: "ui-themes",
        area: "Estética",
        kind: "nuevo",
        title: "4 Temas curados (Obsidian, Sequoia Claro, Midnight, Emerald) + Islas flotantes",
        before: "Solo tema claro gris plano por defecto y modo oscuro negro puro; Mica tapaba los colores.",
        after: "4 paletas Apple/Zed/WebStorm con islas flotantes, profundidad real y selector en 1 clic abajo y en el raíl.",
        tryLabel: "Probar temas en Flota →",
        tryAction: () => import("./fleet").then((m) => m.openFleetTab()),
      },
      {
        id: "ui-client-ws",
        area: "Estética",
        kind: "nuevo",
        title: "Selector de Espacio de Cliente en la barra superior",
        before: "Todo el árbol de clientes mezclado; había que buscar o desplegar manualmente cada carpeta.",
        after: "Píldora en la barra de título para aislar un cliente concreto (con su color) o ver Todos.",
      },
      {
        id: "fleet-radar",
        area: "Flota",
        kind: "nuevo",
        title: "Centro de Mando de Flota con Ping TCP paralelo y Conexión rápida",
        before: "Pantalla de bienvenida estática sin estado de red de tus equipos.",
        after: "Radar de tarjetas con latencia real en ms en paralelo, filtros SSH/RDP/Web/PROD y barra usuario@ip directa.",
        tryLabel: "Abrir Flota →",
        tryAction: () => import("./fleet").then((m) => m.openFleetTab()),
      },
      {
        id: "fleet-topo",
        area: "Flota",
        kind: "nuevo",
        title: "Mapa interactivo de Topología de Red (SVG)",
        before: "No existía vista visual de bastiones SSH ni de qué equipos saltan por túnel.",
        after: "Diagrama SVG interactivo: Tu equipo → Bastiones SSH → MX-ONE/Linux/RDP/Web con clic directo para abrir.",
        tryLabel: "Ver Flota / Topología →",
        tryAction: () => import("./fleet").then((m) => m.openFleetTab()),
      },
      {
        id: "ssh-cockpit",
        area: "SSH",
        kind: "nuevo",
        title: "Cockpit SSH en vivo: HUD + CPU Sparkline + RAM/Discos + Mini-SFTP",
        before: "Terminal negra clásica igual que PuTTY o MobaXterm.",
        after: "Cabecera con CPU/RAM/Disco/RTT/Uptime en vivo y panel lateral deslizable con Monitor, Playbooks y Archivos.",
        tryLabel: "Abrir Terminal SSH →",
        tryAction: () => {
          const c = firstSsh();
          if (c) import("./terminal").then((m) => m.openTerminal(c.id));
          else toast("Crea primero una conexión SSH");
        },
      },
      {
        id: "ssh-audit",
        area: "SSH",
        kind: "nuevo",
        title: "Auditoría Visual 1-clic (Linux y MX-ONE) dentro del Cockpit",
        before: "Había que teclear comandos a mano y leer decenas de líneas en terminal.",
        after: "Pestaña «Auditoría» en el Cockpit: tarjetas semáforo OK/AVISO/CRÍTICO (discos, systemd, puertos, alarmas MX-ONE) + envío al Asistente.",
      },
      {
        id: "ssh-tunnels",
        area: "SSH",
        kind: "nuevo",
        title: "Túneles SSH -L al vuelo desde el Cockpit",
        before: "Había que editar la conexión y reconectar para abrir un túnel nuevo.",
        after: "Botón «+ Túnel -L» dentro del Monitor del Cockpit que reenvía un puerto al instante y copia 127.0.0.1:puerto.",
      },
      {
        id: "ssh-broadcast",
        area: "SSH",
        kind: "nuevo",
        title: "Modo Broadcast multi-servidor (con protección PROD)",
        before: "No se podía escribir el mismo comando en varias terminales a la vez.",
        after: "Botón Broadcast en la barra inferior de la terminal: replica en todas las SSH abiertas con borde ámbar y bloqueo en PROD.",
      },
      {
        id: "sftp-dnd",
        area: "SFTP",
        kind: "mejorado",
        title: "SFTP: Arrastrar y soltar estilo WinSCP (Pointer Drag & Drop)",
        before: "HTML5 drag&drop no funcionaba porque WebView2/Tauri lo interceptaba.",
        after: "Arrastre real con puntero, píldora flotante y soltado entre paneles y sobre carpetas.",
        tryLabel: "Abrir SFTP →",
        tryAction: () => import("./filestab").then((m) => m.openFiles()),
      },
      {
        id: "sftp-diff-search",
        area: "SFTP",
        kind: "nuevo",
        title: "SFTP: Resaltar diferencias entre carpetas + Comparar 1-clic + Búsqueda remota",
        before: "No marcaba qué archivos eran más nuevos o distintos entre local y remoto ni buscaba archivos en el servidor.",
        after: "Badges visuales («Solo aquí», «Más nuevo», «≠ Tamaño»), diff directo Local↔Remoto y buscador remoto (find).",
        tryLabel: "Abrir SFTP →",
        tryAction: () => import("./filestab").then((m) => m.openFiles()),
      },
      {
        id: "sftp-queue",
        area: "SFTP",
        kind: "mejorado",
        title: "SFTP: Cola con velocidad suavizada (EWMA), ETA y controles en lote",
        before: "Velocidad inestable, sin tiempo restante estimado ni pausar/cancelar todo.",
        after: "Velocidad estable, ETA en segundos/minutos y botones Pausar todo / Reanudar todo / Cancelar todo.",
      },
      {
        id: "rdp-hud-ro",
        area: "RDP / Web",
        kind: "mejorado",
        title: "RDP: HUD flotante + Selector de resolución/HiDPI + Atajos + Modo Solo Lectura",
        before: "Canvas RDP sin barra rápida, sin atajos (Win+R, Ctrl+Mayús+Esc) y con riesgo de clic accidental en PROD.",
        after: "HUD estilo Apple con resolución, menú de combinaciones de teclas, caché de cursor optimizada y botón «Solo lectura».",
      },
      {
        id: "web-watchdog",
        area: "RDP / Web",
        kind: "mejorado",
        title: "WebTab: Auto-recarga (30s / 1m / 5m) + Botón 2FA TOTP de Bitwarden",
        before: "Sin recarga automática para consolas/dashboards ni acceso rápido al código 2FA.",
        after: "Selector de auto-recarga periódica en la barra web y botón «2FA» si la conexión usa Bitwarden.",
      },
      {
        id: "ide-git-lsp",
        area: "IDE",
        kind: "mejorado",
        title: "IDE: Git Diff Gutter en vivo + Rama Git en pie + Comparar con HEAD + LSP Hover",
        before: "Sin marcas Git en el editor, LSP escondido tras un ajuste oculto y sin tooltips al pasar el ratón.",
        after: "Marcas verde/azul/rojo en tiempo real, rama y cambios en la barra inferior, Diff con HEAD y LSP Hover activo.",
        tryLabel: "Abrir carpeta IDE →",
        tryAction: () => app.sidebar.pickFolder(),
      },
      {
        id: "assistant-free",
        area: "Asistente",
        kind: "nuevo",
        title: "Asistente y Diagnóstico 100 % sin suscripciones (Offline + Ollama + CLIs)",
        before: "No existía ayuda integrada para diagnosticar fallos de MX-ONE/SIP/Linux.",
        after: "Analizador determinista offline siempre gratis, soporte Ollama local gratuito, detección de Gemini/Claude/Codex CLI y redacción automática de secretos.",
        tryLabel: "Abrir Asistente →",
        tryAction: () => import("./agenttab").then((m) => m.openAgentTab()),
      },
      {
        id: "logs-assistant",
        area: "Asistente",
        kind: "mejorado",
        title: "Visor de Logs conectado al Asistente («Analizar» en 1 clic)",
        before: "El visor filtraba líneas pero no interpretaba fallos ni sugería comandos de verificación.",
        after: "Botón «Analizar» en la barra del visor que envía las líneas visibles/errores directamente al Asistente.",
      },
      {
        id: "vault-totp",
        area: "Seguridad",
        kind: "mejorado",
        title: "Bitwarden 2FA (TOTP) + Base Multi-Vault (1Password op:// y KeePassXC)",
        before: "Bitwarden solo copiaba usuario y contraseña; sin soporte para códigos 2FA ni otros gestores.",
        after: "Copiar código 2FA (auto-borrado 30 s) en menú contextual y WebTab + proveedor 1Password en Rust.",
      },
      {
        id: "unchanged-rdp-audio",
        area: "RDP / Web",
        kind: "igual",
        title: "Sin cambios aún: Audio RDP, redirección de discos locales y multi-monitor nativo",
        before: "IronRDP integrado soporta vídeo, ratón, teclado, cursores y portapapeles texto.",
        after: "Sigue igual (sin redirección de audio ni carpetas en RDP integrado; para eso sigue disponible mstsc).",
      },
      {
        id: "unchanged-git-ui",
        area: "IDE",
        kind: "igual",
        title: "Sin cambios aún: Panel visual de Git Commit / Push / Ramas completo",
        before: "No había gestor gráfico de commits/ramas.",
        after: "Ahora tienes Git Diff Gutter, rama en el pie y Diff con HEAD, pero commit/push aún se hace en terminal.",
      },
      {
        id: "unchanged-mobile-sync",
        area: "Seguridad",
        kind: "igual",
        title: "Sin cambios aún: Diálogo visual para enlazar 1Password / KeePassXC desde UI",
        before: "El diálogo de conexión solo enlaza visualmente con Bitwarden.",
        after: "El backend Rust ya detecta 1Password/KeePassXC y soporta op://, pero el selector visual del diálogo aún solo muestra Bitwarden.",
      },
    ];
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
        needsSsh: true,
        run: async (ctx) => {
          const r = await api.sshExec(ctx.ssh.id, "uname -sr && whoami && pwd");
          if (r.code !== 0) throw new Error(`Código ${r.code}: ${r.output.trim()}`);
          const lines = r.output.trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
          return lines.join(" · ");
        },
      },
      {
        id: "cockpit-probe",
        cat: "Cockpit",
        name: "Telemetría Cockpit SSH (CPU, RAM, Disco, Uptime)",
        desc: "Comprueba que el servidor Linux responde a la sonda de métricas del Cockpit.",
        status: "idle",
        ms: 0,
        detail: "",
        needsSsh: true,
        run: async (ctx) => {
          const r = await api.sshExec(ctx.ssh.id, "hostname && nproc && free -m | awk '/Mem:/{print $3\"/\"$2\"MB\"}' && df -h / | tail -n1 | awk '{print $5}'");
          if (r.code !== 0) throw new Error(`Código ${r.code}`);
          const parts = r.output.trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
          return `Host ${parts[0] || "?"} · ${parts[1] || "?"} cores · RAM ${parts[2] || "?"} · Disco / ${parts[3] || "?"}`;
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
        needsSsh: true,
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
        needsSsh: true,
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
        needsSsh: true,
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
        id: "sftp-find",
        cat: "SFTP",
        name: "SFTP: búsqueda remota rápida (find)",
        desc: "Ejecuta búsqueda remota sobre la carpeta de pruebas y verifica coincidencia.",
        status: "idle",
        ms: 0,
        detail: "",
        needsSsh: true,
        run: async (ctx) => {
          const r = await api.sshExec(ctx.ssh.id, `find '${ctx.remoteBase}' -maxdepth 3 -type f 2>/dev/null | head -n 20`);
          const found = r.output.trim().split(/\r?\n/).filter(Boolean);
          if (!found.length) throw new Error("find no devolvió archivos subidos");
          return `${found.length} archivos encontrados en ${ctx.remoteBase}`;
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
        needsSsh: true,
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
            if (hashes[i] !== ctx.prepared[i].sha256) throw new Error(`SHA-256 distinto en ${ctx.prepared[i].rel}`);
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
        needsSsh: true,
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
        needsSsh: true,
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
        needsSsh: true,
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
        needsSsh: true,
        run: async (ctx) => {
          await api.sftpRemove(ctx.ssh.id, ctx.remoteBase, true);
          const st = await api.sftpStat(ctx.ssh.id, ctx.remoteBase);
          if (st.exists) throw new Error("La carpeta temporal sigue existiendo");
          return `Eliminada ${ctx.remoteBase}`;
        },
      },
      {
        id: "ide-git",
        cat: "IDE",
        name: "Motor Git del IDE (git_info)",
        desc: "Verifica que el backend consulta correctamente el estado Git de la carpeta local o de usuario.",
        status: "idle",
        ms: 0,
        detail: "",
        run: async () => {
          const dir = app.sidebar.localRoot() || (await api.homeDir());
          const info = await api.gitInfo(dir);
          return info.isRepo ? `Repo Git detectado · rama «${info.branch}» (${info.dirty} cambios)` : `Motor Git OK (${dir} no es repo Git)`;
        },
      },
      {
        id: "agents-detect",
        cat: "Asistente",
        name: "Motores de Diagnóstico y Agentes (sin suscripción)",
        desc: "Verifica detección del analizador offline, Ollama local y CLIs instaladas.",
        status: "idle",
        ms: 0,
        detail: "",
        run: async () => {
          const list = await api.agentsDetect();
          const avail = list.filter((a) => a.available).map((a) => a.name);
          if (!avail.length) throw new Error("Ni siquiera el analizador offline figura disponible");
          return `${avail.length}/${list.length} disponibles: ${avail.join(", ")}`;
        },
      },
      {
        id: "vault-providers",
        cat: "Seguridad",
        name: "Detección Multi-Vault (Bitwarden / 1Password / KeePassXC)",
        desc: "Comprueba qué gestores de contraseñas están instalados en este equipo.",
        status: "idle",
        ms: 0,
        detail: "",
        run: async () => {
          const list = await api.vaultProviders();
          const avail = list.filter((v) => v.available).map((v) => v.name);
          return avail.length ? `Detectados: ${avail.join(", ")}` : "Ninguna CLI de bóveda en PATH (modo manual OK)";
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
    this.navEl = h("div.qa-nav");
    this.kpiEl = h("div.qa-kpis");
    this.contentEl = h("div.qa-content");

    const head = h("div.tests-head", null,
      h("div.tests-title-wrap", null,
        h("div.tests-title-row", null, svg(I.flask), h("h1", null, "Banco de Pruebas y Revisión QA"), h("span.tests-badge", null, "Studio 2.0")),
        h("p.tests-sub", null, "Revisa exactamente qué ha cambiado y qué no, prueba cada mejora en 1 clic, ejecuta 19 tests automáticos y anota los fallos que encuentres."),
      ),
      h("div.tests-actions", null,
        h("button.btn.primary", { type: "button", onclick: () => this.copyFullReport() }, svg(I.copy), "Copiar informe completo"),
      ),
    );

    this.el.append(head, this.kpiEl, this.navEl, this.contentEl);
  }

  private renderHeaderStats() {
    clear(this.kpiEl);
    const total = this.reviewItems.length;
    const ok = this.reviewItems.filter((i) => this.qa.verdicts[i.id] === "ok").length;
    const improve = this.reviewItems.filter((i) => this.qa.verdicts[i.id] === "improve").length;
    const bugs = this.reviewItems.filter((i) => this.qa.verdicts[i.id] === "bug").length + this.qa.bugs.length;
    const e2ePass = this.cases.filter((c) => c.status === "pass").length;

    const box = (n: string, lbl: string, tone = "") => h(`div.qa-kpi${tone ? "." + tone : ""}`, null, h("b", null, n), h("span", null, lbl));
    this.kpiEl.append(
      box(`${ok}/${total}`, "Mejoras aprobadas (OK)", ok ? "ok" : ""),
      box(String(improve), "Marcadas «Mejorable»", improve ? "warn" : ""),
      box(String(bugs), "Fallos anotados", bugs ? "err" : ""),
      box(`${e2ePass}/${this.cases.length}`, "Tests E2E automáticos OK", e2ePass ? "ok" : ""),
    );

    clear(this.navEl);
    const tab = (id: typeof this.view, icon: string, label: string, count?: number) =>
      h(`button.qa-tab${this.view === id ? ".on" : ""}`, {
        type: "button",
        onclick: () => {
          this.view = id;
          this.renderCurrentView();
        },
      }, svg(icon), h("span", null, label), count !== undefined ? h("span.qa-tab-n", null, String(count)) : null);

    this.navEl.append(
      tab("review", I.props, "Qué ha cambiado y Revisión", this.reviewItems.length),
      tab("auto", I.flask, "Batería Automática E2E", this.cases.length),
      tab("bugs", I.faults, "Cuaderno de Fallos e Ideas", this.qa.bugs.length),
    );
    app.ws.renderStatus();
  }

  private renderCurrentView() {
    this.renderHeaderStats();
    clear(this.contentEl);
    if (this.view === "review") this.renderReviewView();
    else if (this.view === "auto") this.renderAutoView();
    else this.renderBugsView();
  }

  // ---------- VISTA 1: QUÉ HA CAMBIADO Y REVISIÓN MANUAL ----------

  private renderReviewView() {
    const areas = ["Todos", "Estética", "Flota", "SSH", "SFTP", "RDP / Web", "IDE", "Asistente", "Seguridad", "Solo sin cambios"];
    const bar = h("div.qa-filters", null,
      ...areas.map((a) => h(`button.fl-chip${this.areaFilter === a ? ".on" : ""}`, {
        type: "button",
        onclick: () => {
          this.areaFilter = a;
          this.renderCurrentView();
        },
      }, a)),
    );

    const list = h("div.qa-list");
    const items = this.reviewItems.filter((it) => {
      if (this.areaFilter === "Todos") return true;
      if (this.areaFilter === "Solo sin cambios") return it.kind === "igual";
      return it.area === this.areaFilter;
    });

    for (const it of items) {
      const verdict: Verdict = this.qa.verdicts[it.id] || "pending";
      const note = this.qa.notes[it.id] || "";
      const kindLabel = it.kind === "nuevo" ? "NUEVO" : it.kind === "mejorado" ? "MEJORADO" : "SIN CAMBIOS";

      const vBtn = (v: Verdict, label: string, cls: string) =>
        h(`button.qa-vbtn.${cls}${verdict === v ? ".on" : ""}`, {
          type: "button",
          onclick: () => {
            this.qa.verdicts[it.id] = verdict === v ? "pending" : v;
            this.saveQa();
            this.renderCurrentView();
          },
        }, label);

      const noteInput = h("input.input.qa-note", {
        value: note,
        placeholder: "Anota aquí cualquier fallo, detalle visual o qué mejorarías… (se guarda solo)",
        oninput: () => {
          this.qa.notes[it.id] = noteInput.value;
          this.saveQa();
        },
      }) as HTMLInputElement;

      const card = h(`article.qa-item.v-${verdict}.k-${it.kind}`, null,
        h("div.qa-item-top", null,
          h(`span.qa-kind.${it.kind}`, null, kindLabel),
          h("span.qa-area", null, it.area),
          h("b.qa-it-title", null, it.title),
          h("span.grow"),
          it.tryAction ? h("button.btn.small", { type: "button", onclick: it.tryAction }, it.tryLabel || "Probar →") : null,
        ),
        h("div.qa-diff", null,
          h("div.qa-diff-col.before", null, h("span.qa-dlbl", null, "Antes (v1.9)"), h("p", null, it.before)),
          h("div.qa-diff-col.after", null, h("span.qa-dlbl", null, "Ahora (2.0)"), h("p", null, it.after)),
        ),
        h("div.qa-item-foot", null,
          h("div.qa-verdicts", null,
            vBtn("ok", "✓ Me gusta / OK", "ok"),
            vBtn("improve", "⚠ Mejorable", "warn"),
            vBtn("bug", "✗ Hay fallo", "err"),
          ),
          noteInput,
        ),
      );
      list.appendChild(card);
    }

    this.contentEl.append(bar, list);
  }

  // ---------- VISTA 2: BATERÍA AUTOMÁTICA E2E ----------

  private renderAutoView() {
    this.sshSel = h("select.input.tests-sel", { "aria-label": "Conexión SSH Linux para pruebas" }) as HTMLSelectElement;
    this.rdpSel = h("select.input.tests-sel", { "aria-label": "Conexión RDP opcional" }) as HTMLSelectElement;
    this.webSel = h("select.input.tests-sel", { "aria-label": "Conexión Web opcional" }) as HTMLSelectElement;
    this.runBtn = h("button.btn.primary", { type: "button", disabled: this.running, onclick: () => this.runAll() }, this.running ? "Ejecutando…" : "Ejecutar 19 pruebas") as HTMLButtonElement;
    this.stopBtn = h("button.btn", { type: "button", disabled: !this.running, onclick: () => { this.stopFlag = true; } }, "Detener") as HTMLButtonElement;
    this.exportBtn = h("button.btn", { type: "button", onclick: () => this.exportCsv() }, "Guardar CSV") as HTMLButtonElement;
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
    const refreshBtn = h("button.btn.small", { type: "button", onclick: () => this.refreshConns() }, "Actualizar");

    const targets = h("div.tests-card", null,
      h("div.tests-card-head", null,
        h("span", null, "Equipos para batería automática E2E"),
        h("span.grow"),
        refreshBtn, newSshBtn, this.exportBtn, this.stopBtn, this.runBtn),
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

    this.contentEl.append(targets, prog, this.listEl);
    this.refreshConns();
    this.renderCases();
  }

  private refreshConns(selectSshId?: string) {
    if (!this.sshSel) return;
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
    for (const c of rdp) this.rdpSel.appendChild(h("option", { value: c.id, selected: c.id === prevRdp }, `${displayName(c.name)} (${c.host})`));

    clear(this.webSel);
    this.webSel.appendChild(h("option", { value: "" }, "— Omitir Web —"));
    for (const c of web) this.webSel.appendChild(h("option", { value: c.id, selected: c.id === prevWeb }, `${displayName(c.name)} (${c.url || c.host})`));
  }

  private renderCases() {
    if (!this.listEl) return;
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
      this.listEl.appendChild(h(`div.test-case.${tc.status}`, null,
        h(`span.tc-pill.${tc.status}`, null, badgeText[tc.status]),
        h("span.tc-cat", null, tc.cat),
        h("div.tc-body", null,
          h("div.tc-name", null, tc.name),
          h("div.tc-desc", null, tc.detail || tc.desc),
        ),
        h("span.tc-ms", null, tc.ms ? `${tc.ms} ms` : ""),
      ));
    }
    this.renderHeaderStats();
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
    const ctx: RunCtx = { ssh, rdp, web, remoteBase: `/tmp/drakode-test-${stamp}`, localBase, prepared: [], aborted: () => this.stopFlag };

    let sshReady = false;
    try {
      for (const tc of this.cases) {
        if (this.stopFlag) {
          tc.status = "skip";
          tc.detail = "Detenido por el usuario";
          continue;
        }
        if (!sshReady && tc.needsSsh) {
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
      api.remove(localBase).catch(() => {});
      this.running = false;
      if (this.runBtn) this.runBtn.disabled = false;
      if (this.stopBtn) this.stopBtn.disabled = true;
      const fail = this.cases.filter((c) => c.status === "fail").length;
      const pass = this.cases.filter((c) => c.status === "pass").length;
      toast(fail ? `Pruebas terminadas: ${pass} OK, ${fail} fallos` : `Todas las pruebas completadas (${pass} OK)`, fail ? "error" : "info", 5000);
    }
  }

  // ---------- VISTA 3: CUADERNO DE FALLOS E IDEAS ----------

  private renderBugsView() {
    const areaSel = h("select.input", { "aria-label": "Área" },
      ...["Estética", "Flota", "SSH / Terminal", "SFTP", "RDP", "Web", "IDE", "Asistente", "Bitwarden", "General"].map((a) => h("option", { value: a }, a)),
    ) as HTMLSelectElement;
    const sevSel = h("select.input", { "aria-label": "Tipo" },
      h("option", { value: "bug" }, "Fallo funcional"),
      h("option", { value: "visual" }, "Fallo visual / diseño"),
      h("option", { value: "blocker" }, "Bloqueante / crash"),
      h("option", { value: "idea" }, "Idea / mejora"),
    ) as HTMLSelectElement;
    const textInp = h("input.input", {
      placeholder: "Describe el fallo o lo que cambiarías (ej: «En el panel SFTP la barra superior se corta al estrechar»)",
      spellcheck: true,
    }) as HTMLInputElement;

    const addBug = () => {
      const text = textInp.value.trim();
      if (!text) return toast("Escribe primero la descripción del fallo o idea");
      this.qa.bugs.unshift({
        id: Date.now().toString(36),
        area: areaSel.value,
        sev: sevSel.value as BugSev,
        text,
        at: new Date().toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" }),
      });
      this.saveQa();
      this.renderCurrentView();
      toast("Anotado en el cuaderno de fallos");
    };
    textInp.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); addBug(); }
    });

    const form = h("div.tests-card.qa-bug-form", null,
      h("div.tests-card-head", null, h("span", null, "Anotar fallo o idea libre"), h("span.grow"),
        h("span.meta", null, "Se guarda automáticamente en disco y se incluye al copiar el informe")),
      h("div.qa-bug-row", null, areaSel, sevSel, textInp, h("button.btn.primary", { type: "button", onclick: addBug }, "+ Añadir")),
    );

    const list = h("div.qa-bug-list");
    if (!this.qa.bugs.length) {
      list.appendChild(h("div.fl-empty", null,
        h("h3", null, "Sin fallos anotados todavía"),
        h("p", null, "Cada vez que veas algo que no te gusta o falla al probar Drakode, anótalo aquí o directamente en la pestaña «Qué ha cambiado». Después pulsa «Copiar informe completo» arriba y pégalo en el chat.")));
    } else {
      const sevLabel: Record<BugSev, string> = { blocker: "BLOQUEANTE", bug: "FALLO", visual: "VISUAL", idea: "IDEA" };
      for (const b of this.qa.bugs) {
        list.appendChild(h(`div.qa-bug-card.${b.sev}`, null,
          h(`span.qa-bsev.${b.sev}`, null, sevLabel[b.sev]),
          h("span.qa-area", null, b.area),
          h("span.qa-btxt", null, b.text),
          h("span.meta", null, b.at),
          h("button.icon-btn", {
            type: "button",
            title: "Eliminar anotación",
            onclick: () => {
              this.qa.bugs = this.qa.bugs.filter((x) => x.id !== b.id);
              this.saveQa();
              this.renderCurrentView();
            },
          }, svg(I.trash)),
        ));
      }
    }

    this.contentEl.append(form, list);
  }

  // ---------- EXPORTACIÓN ----------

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
      toast(`Informe CSV guardado en ${path}`, "info", 6000);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  private async copyFullReport() {
    const lines: string[] = [
      `# Revisión y Pruebas Drakode Studio 2.0 (${new Date().toLocaleString("es")})`,
      "",
    ];

    const reviewed = this.reviewItems.filter((it) => (this.qa.verdicts[it.id] && this.qa.verdicts[it.id] !== "pending") || (this.qa.notes[it.id] || "").trim());
    if (reviewed.length) {
      lines.push("## 1. Revisión de mejoras", "", "| Área | Cambio | Veredicto | Notas / Fallos |", "|---|---|---|---|");
      const vMap: Record<Verdict, string> = { pending: "Pendiente", ok: "OK", improve: "MEJORABLE", bug: "FALLO" };
      for (const it of reviewed) {
        const v = this.qa.verdicts[it.id] || "pending";
        const n = (this.qa.notes[it.id] || "").replace(/\|/g, "/").trim();
        lines.push(`| ${it.area} | ${it.title} | ${vMap[v]} | ${n || "—"} |`);
      }
      lines.push("");
    }

    if (this.qa.bugs.length) {
      lines.push("## 2. Cuaderno de fallos e ideas", "");
      for (const b of this.qa.bugs) {
        lines.push(`- **[${b.sev.toUpperCase()} · ${b.area}]** ${b.text} _(${b.at})_`);
      }
      lines.push("");
    }

    const ran = this.cases.some((c) => c.status !== "idle");
    if (ran) {
      lines.push("## 3. Batería automática E2E", "", "| Categoría | Prueba | Estado | Tiempo | Detalle |", "|---|---|---|---:|---|");
      for (const c of this.cases) {
        lines.push(`| ${c.cat} | ${c.name} | ${c.status.toUpperCase()} | ${c.ms} ms | ${c.detail.replace(/\|/g, "/")} |`);
      }
      lines.push("");
    }

    if (!reviewed.length && !this.qa.bugs.length && !ran) {
      lines.push("_Todavía no se han marcado veredictos, anotado fallos ni ejecutado pruebas E2E._");
    }

    await writeClip(lines.join("\n"));
    toast("Informe completo copiado en Markdown: pégalo directamente en el chat", "info", 4500);
  }
}

/** Abre o activa la pestaña de Banco de Pruebas y Revisión QA. */
export function openTestSuite() {
  const existing = app.ws.find("tests");
  if (existing) return app.ws.activate(existing);
  app.ws.addTab(new TestSuiteTab());
}
