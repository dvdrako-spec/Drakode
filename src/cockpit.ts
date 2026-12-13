// Drakode 2.0 Cockpit: telemetría en vivo, playbooks inteligentes (MX-ONE / Linux)
// y mini-explorador SFTP integrado dentro de cada pestaña de terminal SSH.
import { api, Conn, Entry } from "./api";
import { app } from "./app";
import { writeClip } from "./clip";
import { fileIcon, folderIcon } from "./fileicon";
import { I } from "./icons";
import { prompt, toast } from "./ui";
import { clear, errMsg, fmtSize, h, remoteParent, svg } from "./util";

export interface Telemetry {
  hostname: string;
  os: string;
  kernel: string;
  uptime: string;
  cores: number;
  load1: string;
  load5: string;
  load15: string;
  cpuPct: number;
  memUsedMb: number;
  memTotalMb: number;
  memPct: number;
  swapUsedMb: number;
  swapTotalMb: number;
  disks: { mount: string; used: string; total: string; pct: number }[];
  ips: string[];
  procs: { pid: string; cpu: string; mem: string; cmd: string }[];
  failedUnits: string[];
  isMxone: boolean;
  rttMs: number;
}

interface PlaybookGroup {
  title: string;
  items: { label: string; cmd: string; desc: string }[];
}

const MXONE_PLAYBOOKS: PlaybookGroup[] = [
  {
    title: "MX-ONE · Salud y Alarmas",
    items: [
      { label: "Alarmas activas", cmd: "alarm -p", desc: "Lista alarmas críticas, mayores y menores" },
      { label: "Estado del sistema", cmd: "status -system", desc: "Versión, nodos ACTIVE/STANDBY y licencias" },
      { label: "Estado de LIMs", cmd: "lim_status", desc: "Comprueba salud de cada LIM" },
      { label: "Recursos del sistema", cmd: "resource_status", desc: "Uso de recursos de telefonía" },
    ],
  },
  {
    title: "MX-ONE · Telefonía y SIP",
    items: [
      { label: "Rutas SIP", cmd: "sip_route -p", desc: "Muestra troncales y rutas SIP configuradas" },
      { label: "Datos de rutas", cmd: "route_data_common -p", desc: "Resumen de rutas comunes" },
      { label: "Estado transporte", cmd: "trsp_status", desc: "Estado de pasarelas y enlaces" },
      { label: "Extensiones IP", cmd: "extension -p | head -n 40", desc: "Primeras extensiones registradas" },
    ],
  },
  {
    title: "MX-ONE · Servicios y Logs",
    items: [
      { label: "Servicios MX-ONE", cmd: "systemctl status 'mxone*' --no-pager | head -n 35", desc: "Estado de demonios MX-ONE" },
      { label: "Espacio en disco", cmd: "df -h", desc: "Particiones y uso de almacenamiento" },
      { label: "Logs recientes", cmd: "ls -lt /var/log /var/opt/eri_sn/log 2>/dev/null | head -n 25", desc: "Últimos archivos de registro" },
    ],
  },
];

const LINUX_PLAYBOOKS: PlaybookGroup[] = [
  {
    title: "Diagnóstico rápido",
    items: [
      { label: "Discos y espacio", cmd: "df -hT --exclude-type=tmpfs --exclude-type=devtmpfs", desc: "Uso por partición" },
      { label: "Memoria RAM", cmd: "free -h", desc: "Memoria usada, caché y swap" },
      { label: "Servicios fallidos", cmd: "systemctl --failed --no-pager", desc: "Unidades systemd con error" },
      { label: "Top procesos", cmd: "ps aux --sort=-%cpu | head -n 15", desc: "Procesos con mayor consumo de CPU" },
    ],
  },
  {
    title: "Red y Puertos",
    items: [
      { label: "Puertos en escucha", cmd: "ss -tulpn", desc: "Sockets TCP/UDP abiertos y procesos" },
      { label: "Interfaces IP", cmd: "ip -br -c addr", desc: "Resumen de tarjetas e IPs" },
      { label: "Tabla de rutas", cmd: "ip route", desc: "Puerta de enlace y enrutamiento" },
    ],
  },
  {
    title: "Logs y Kernel",
    items: [
      { label: "Errores del sistema", cmd: "journalctl -p err -n 30 --no-pager", desc: "Últimos 30 errores en journald" },
      { label: "Mensajes kernel", cmd: "dmesg -T | tail -n 30", desc: "Últimos eventos de hardware/kernel" },
      { label: "Últimos accesos", cmd: "last -n 10", desc: "Sesiones SSH recientes" },
    ],
  },
];

/**
 * Un único comando POSIX muy ligero (~30-60 ms) que recoge telemetría completa
 * del equipo remoto sin escribir nada en disco ni tocar el PTY del usuario.
 */
const PROBE_SCRIPT = [
  "sh -c '",
  "echo \"@@HOST@@$(hostname 2>/dev/null)\";",
  "OS=$(. /etc/os-release 2>/dev/null && printf \"%s\" \"${PRETTY_NAME:-$NAME}\");",
  "echo \"@@OS@@${OS:-$(uname -s)}\";",
  "echo \"@@KERN@@$(uname -r 2>/dev/null)\";",
  "echo \"@@UP@@$(uptime -p 2>/dev/null || uptime 2>/dev/null)\";",
  "echo \"@@CORES@@$(nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo 2>/dev/null || echo 1)\";",
  "echo \"@@LOAD@@$(cat /proc/loadavg 2>/dev/null)\";",
  "echo \"@@STAT@@$(head -n1 /proc/stat 2>/dev/null)\";",
  "echo \"@@MEM@@$(free -m 2>/dev/null | awk \"NR==2{printf \\\"%s %s\\\",\\$3,\\$2} NR==3{printf \\\" %s %s\\\",\\$3,\\$2}\")\";",
  "echo \"@@IPS@@$(hostname -I 2>/dev/null || ip -4 -o addr show scope global 2>/dev/null | awk \"{print \\$4}\" | cut -d/ -f1 | tr \"\\n\" \" \")\";",
  "echo \"@@MX@@$(command -v alarm >/dev/null 2>&1 || [ -d /opt/mxone_install ] || [ -d /var/opt/eri_sn ] && echo 1 || echo 0)\";",
  "echo \"@@DISKS@@\";",
  "df -P -h 2>/dev/null | awk \"NR>1 && \\$1 ~ /^\\// {print \\$6\\\"|\\\"\\$3\\\"|\\\"\\$2\\\"|\\\"\\$5}\" | head -n 8;",
  "echo \"@@PROCS@@\";",
  "ps -eo pid=,pcpu=,pmem=,comm= --sort=-%cpu 2>/dev/null | head -n 6;",
  "echo \"@@FAILED@@\";",
  "systemctl --failed --no-legend --plain 2>/dev/null | awk \"{print \\$1}\" | head -n 6;",
  "'",
].join(" ");

function gaugeClass(pct: number): string {
  if (pct >= 88) return "crit";
  if (pct >= 70) return "warn";
  return "ok";
}

function fmtGb(mb: number): string {
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}

function cleanUptime(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  if (s.startsWith("up ")) {
    return s.replace(/^up\s+/, "")
      .replace(/\bweeks?\b/g, "sem")
      .replace(/\bdays?\b/g, "d")
      .replace(/\bhours?\b/g, "h")
      .replace(/\bminutes?\b/g, "m")
      .replace(/,\s*/g, " ");
  }
  const m = /up\s+([^,]+(?:,\s*\d+:\d+)?)/.exec(s);
  return m ? m[1].trim() : s.slice(0, 24);
}

/** Genera un sparkline SVG suave con área degradada para el historial de CPU. */
function cpuSparkline(samples: number[]): string {
  const w = 260, hh = 52;
  const pts = samples.length >= 2 ? samples : [samples[0] ?? 0, samples[0] ?? 0];
  const step = w / Math.max(1, pts.length - 1);
  const coords = pts.map((v, i) => {
    const x = +(i * step).toFixed(1);
    const y = +(hh - 4 - (Math.max(0, Math.min(100, v)) / 100) * (hh - 8)).toFixed(1);
    return [x, y] as const;
  });
  const line = coords.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x} ${y}`).join(" ");
  const area = `${line} L${coords[coords.length - 1][0]} ${hh} L0 ${hh} Z`;
  const last = coords[coords.length - 1];
  const latest = pts[pts.length - 1] ?? 0;
  const stroke = latest >= 88 ? "#f0524f" : latest >= 70 ? "#f59e0b" : "#3b82f6";
  return `<svg class="ck-spark" viewBox="0 0 ${w} ${hh}" preserveAspectRatio="none" aria-hidden="true">
    <defs>
      <linearGradient id="ckGrad" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${stroke}" stop-opacity="0.32"/>
        <stop offset="100%" stop-color="${stroke}" stop-opacity="0.01"/>
      </linearGradient>
    </defs>
    <path d="${area}" fill="url(#ckGrad)"/>
    <path d="${line}" fill="none" stroke="${stroke}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
    <circle cx="${last[0]}" cy="${last[1]}" r="3" fill="${stroke}"/>
  </svg>`;
}

export interface CockpitCallbacks {
  runCmd: (cmd: string, execute: boolean) => void;
  getSavedCmds: () => string[];
  addSavedCmd: () => void;
  openSftp: () => void;
  splitSftp: () => void;
  toggleRec: () => void;
  isRec: () => boolean;
  onLayoutChange: () => void;
}

const COCKPIT_KEY = "drakode.cockpit.open";

export class ServerCockpit {
  hudEl: HTMLElement;
  drawerEl: HTMLElement;
  private tab: "monitor" | "cmds" | "files" | "audit" = "monitor";
  private open = false;
  private timer = 0;
  private polling = false;
  private alive = false;
  private disposed = false;
  private prevCpu: { total: number; idle: number } | null = null;
  private cpuHistory: number[] = [];
  private data: Telemetry | null = null;
  private cmdQuery = "";
  private miniPath = "";
  private miniEntries: Entry[] = [];
  private miniLoading = false;
  private auditRunning = false;
  private auditTitle = "";
  private auditCards: { sev: "ok" | "warn" | "crit"; title: string; summary: string; raw: string }[] = [];

  // HUD refs
  private hudLeft: HTMLElement;
  private hudGauges: HTMLElement;
  private hudToggleBtn!: HTMLButtonElement;
  private drawerBody: HTMLElement;
  private segBtns: Record<"monitor" | "cmds" | "files" | "audit", HTMLButtonElement>;

  constructor(private conn: Conn, private cb: CockpitCallbacks) {
    // Abierto por defecto la primera vez para dar impacto inmediato (recordando preferencia del usuario).
    const saved = localStorage.getItem(COCKPIT_KEY);
    this.open = saved === null ? true : saved === "1";

    this.hudLeft = h("div.ck-hud-left");
    this.hudGauges = h("div.ck-hud-gauges");
    const sftpBtn = h("button.ck-hud-btn", {
      type: "button",
      "data-tip": "Abrir archivos SFTP de este servidor",
      onclick: () => this.cb.openSftp(),
    }, svg(I.folder), h("span", null, "SFTP"));
    const splitBtn = h("button.ck-hud-btn", {
      type: "button",
      "data-tip": "Dividir terminal + SFTP (Ctrl+\\)",
      onclick: () => this.cb.splitSftp(),
    }, svg(I.split));
    this.hudToggleBtn = h("button.ck-hud-btn.ck-toggle", {
      type: "button",
      "data-tip": "Mostrar u ocultar el Cockpit del servidor",
      onclick: () => this.setOpen(!this.open),
    }, svg(I.timeline), h("span", null, "Cockpit")) as HTMLButtonElement;

    this.hudEl = h("div.ck-hud", null,
      this.hudLeft,
      h("span.grow"),
      this.hudGauges,
      h("div.ck-hud-acts", null, sftpBtn, splitBtn, this.hudToggleBtn),
    );

    const mkSeg = (id: "monitor" | "cmds" | "files" | "audit", label: string) =>
      h("button", { type: "button", onclick: () => this.setTab(id) }, label) as HTMLButtonElement;
    this.segBtns = {
      monitor: mkSeg("monitor", "Monitor"),
      audit: mkSeg("audit", "Auditoría"),
      cmds: mkSeg("cmds", "Playbooks"),
      files: mkSeg("files", "Archivos"),
    };
    const seg = h("div.segmented.ck-seg", null, this.segBtns.monitor, this.segBtns.audit, this.segBtns.cmds, this.segBtns.files);
    const closeBtn = h("button.icon-btn", { type: "button", title: "Ocultar Cockpit", onclick: () => this.setOpen(false) });
    closeBtn.innerHTML = I.x;
    this.drawerBody = h("div.ck-body");
    this.drawerEl = h("aside.ck-drawer", { "aria-label": "Cockpit del servidor" },
      h("div.ck-head", null, seg, closeBtn),
      this.drawerBody,
    );

    this.syncOpenState();
    this.renderHud();
    this.renderDrawer();
  }

  start() {
    this.alive = true;
    this.poll();
    clearInterval(this.timer);
    this.timer = window.setInterval(() => {
      if (!this.alive || this.disposed || document.hidden || !this.hudEl.isConnected || this.hudEl.offsetParent === null) return;
      this.poll();
    }, 6000);
  }

  stop() {
    this.alive = false;
    clearInterval(this.timer);
    this.renderHud();
  }

  dispose() {
    this.disposed = true;
    this.stop();
  }

  setOpen(v: boolean) {
    this.open = v;
    localStorage.setItem(COCKPIT_KEY, v ? "1" : "0");
    this.syncOpenState();
    if (v && this.tab === "files" && !this.miniPath && this.alive) this.loadMiniDir(".");
    this.cb.onLayoutChange();
  }

  private syncOpenState() {
    this.drawerEl.classList.toggle("open", this.open);
    this.hudToggleBtn.classList.toggle("on", this.open);
  }

  setTab(t: "monitor" | "cmds" | "files" | "audit") {
    this.tab = t;
    if (t === "files" && this.alive && !this.miniEntries.length) this.loadMiniDir(this.miniPath || ".");
    this.renderDrawer();
  }

  /** Permite sincronizar el mini-SFTP con la carpeta actual de la terminal. */
  syncDir(dir: string) {
    if (!dir || dir === this.miniPath) return;
    if (this.open && this.tab === "files" && this.alive) this.loadMiniDir(dir);
  }

  private async poll() {
    if (this.polling || !this.alive || this.disposed) return;
    this.polling = true;
    const t0 = performance.now();
    try {
      const r = await api.sshExec(this.conn.id, PROBE_SCRIPT);
      if (this.disposed || !this.alive) return;
      const rttMs = Math.max(1, Math.round(performance.now() - t0));
      const parsed = this.parseProbe(r.output, rttMs);
      if (parsed) {
        this.data = parsed;
        this.cpuHistory.push(parsed.cpuPct);
        if (this.cpuHistory.length > 24) this.cpuHistory.shift();
        this.renderHud();
        if (this.open && this.tab === "monitor") this.renderDrawer();
      }
    } catch {
      /* si el equipo no tiene sh (p. ej. switch), el HUD sigue limpio sin molestar */
    } finally {
      this.polling = false;
    }
  }

  private parseProbe(out: string, rttMs: number): Telemetry | null {
    if (!out || !out.includes("@@HOST@@")) return null;
    const lines = out.split(/\r?\n/);
    let hostname = this.conn.name;
    let os = "Linux";
    let kernel = "";
    let uptime = "";
    let cores = 1;
    let load1 = "0.00", load5 = "0.00", load15 = "0.00";
    let cpuPct = 0;
    let memUsedMb = 0, memTotalMb = 0, swapUsedMb = 0, swapTotalMb = 0;
    let ips: string[] = [];
    let isMxone = this.conn.kind === "mxone";
    const disks: Telemetry["disks"] = [];
    const procs: Telemetry["procs"] = [];
    const failedUnits: string[] = [];

    let section: "" | "disks" | "procs" | "failed" = "";
    for (const raw of lines) {
      const l = raw.trim();
      if (!l) continue;
      if (l.startsWith("@@HOST@@")) { hostname = l.slice(8).trim() || hostname; section = ""; }
      else if (l.startsWith("@@OS@@")) { os = l.slice(6).replace(/"/g, "").trim() || os; section = ""; }
      else if (l.startsWith("@@KERN@@")) { kernel = l.slice(8).trim(); section = ""; }
      else if (l.startsWith("@@UP@@")) { uptime = cleanUptime(l.slice(6)); section = ""; }
      else if (l.startsWith("@@CORES@@")) { cores = Math.max(1, parseInt(l.slice(9), 10) || 1); section = ""; }
      else if (l.startsWith("@@LOAD@@")) {
        const p = l.slice(8).trim().split(/\s+/);
        if (p.length >= 3) { load1 = p[0]; load5 = p[1]; load15 = p[2]; }
        section = "";
      } else if (l.startsWith("@@STAT@@")) {
        const nums = l.slice(8).trim().split(/\s+/).slice(1).map((x) => parseInt(x, 10)).filter((n) => Number.isFinite(n));
        if (nums.length >= 4) {
          const idle = nums[3] + (nums[4] || 0);
          const total = nums.reduce((a, b) => a + b, 0);
          if (this.prevCpu && total > this.prevCpu.total) {
            const dt = total - this.prevCpu.total;
            const di = idle - this.prevCpu.idle;
            cpuPct = Math.max(0, Math.min(100, Math.round(((dt - di) / dt) * 100)));
          } else {
            // Primera lectura: aproximación con load1/cores hasta el siguiente tick.
            const l1 = parseFloat(load1) || 0;
            cpuPct = Math.max(0, Math.min(100, Math.round((l1 / cores) * 100)));
          }
          this.prevCpu = { total, idle };
        }
        section = "";
      } else if (l.startsWith("@@MEM@@")) {
        const p = l.slice(7).trim().split(/\s+/).map((x) => parseInt(x, 10) || 0);
        memUsedMb = p[0] || 0;
        memTotalMb = p[1] || 0;
        swapUsedMb = p[2] || 0;
        swapTotalMb = p[3] || 0;
        section = "";
      } else if (l.startsWith("@@IPS@@")) {
        ips = l.slice(7).trim().split(/\s+/).filter((x) => /^\d+\.\d+\.\d+\.\d+$/.test(x) && !x.startsWith("127."));
        section = "";
      } else if (l.startsWith("@@MX@@")) {
        if (l.slice(6).trim() === "1") isMxone = true;
        section = "";
      } else if (l === "@@DISKS@@") section = "disks";
      else if (l === "@@PROCS@@") section = "procs";
      else if (l === "@@FAILED@@") section = "failed";
      else if (section === "disks") {
        const parts = l.split("|");
        if (parts.length >= 4) {
          const pct = parseInt(parts[3], 10) || 0;
          disks.push({ mount: parts[0], used: parts[1], total: parts[2], pct });
        }
      } else if (section === "procs") {
        const m = /^(\d+)\s+([\d.]+)\s+([\d.]+)\s+(.+)$/.exec(l);
        if (m) procs.push({ pid: m[1], cpu: m[2], mem: m[3], cmd: m[4] });
      } else if (section === "failed") {
        if (l && !l.startsWith("●")) failedUnits.push(l);
      }
    }

    const memPct = memTotalMb > 0 ? Math.min(100, Math.round((memUsedMb / memTotalMb) * 100)) : 0;
    return { hostname, os, kernel, uptime, cores, load1, load5, load15, cpuPct, memUsedMb, memTotalMb, memPct, swapUsedMb, swapTotalMb, disks, ips, procs, failedUnits, isMxone, rttMs };
  }

  private renderHud() {
    clear(this.hudLeft);
    clear(this.hudGauges);
    const d = this.data;
    const isMx = d?.isMxone || this.conn.kind === "mxone";
    const kindLabel = isMx ? "MX-ONE" : this.conn.kind === "micollab" ? "MiCollab" : this.conn.kind === "micc" ? "MiCC" : "Linux";
    const shortOs = d ? d.os.replace(/\s*\(.*?\)/g, "").slice(0, 26) : "";

    this.hudLeft.append(...[
      h(`span.ck-dot${this.alive ? ".on" : ""}`),
      this.conn.production ? h("span.ck-pill.prod", null, "PROD") : null,
      h(`span.ck-pill${isMx ? ".mx" : ""}`, null, kindLabel),
      h("span.ck-host", { title: d ? `${d.os} · kernel ${d.kernel}` : this.conn.host }, d ? d.hostname : this.conn.name),
      shortOs ? h("span.ck-meta", null, shortOs) : null,
      d?.uptime ? h("span.ck-meta.hide-sm", null, `up ${d.uptime}`) : null,
      d ? h("span.ck-rtt", { title: "Latencia SSH" }, `${d.rttMs} ms`) : null,
    ].filter((x): x is HTMLElement => !!x));

    if (d) {
      const rootDisk = d.disks.find((x) => x.mount === "/") || d.disks[0];
      const gauge = (label: string, pct: number, text: string, tip: string) =>
        h("button.ck-gauge", { type: "button", title: tip, onclick: () => { this.tab = "monitor"; this.setOpen(true); } },
          h("span.ck-gl", null, label),
          h("span.ck-gbar", null, h(`i.${gaugeClass(pct)}`, { style: { width: `${pct}%` } })),
          h("span.ck-gv", null, text),
        );
      this.hudGauges.append(...[
        gauge("CPU", d.cpuPct, `${d.cpuPct}%`, `Carga: ${d.load1} / ${d.load5} / ${d.load15} (${d.cores} núcleos)`),
        d.memTotalMb ? gauge("RAM", d.memPct, `${d.memPct}%`, `${fmtGb(d.memUsedMb)} de ${fmtGb(d.memTotalMb)}`) : null,
        rootDisk ? gauge("DISCO", rootDisk.pct, `${rootDisk.pct}%`, `${rootDisk.mount}: ${rootDisk.used} / ${rootDisk.total}`) : null,
      ].filter((x): x is HTMLElement => !!x));
    }
  }

  private renderDrawer() {
    for (const k of ["monitor", "audit", "cmds", "files"] as const) {
      this.segBtns[k].setAttribute("aria-pressed", String(this.tab === k));
    }
    clear(this.drawerBody);
    if (this.tab === "monitor") this.renderMonitor();
    else if (this.tab === "audit") this.renderAudit();
    else if (this.tab === "cmds") this.renderCmds();
    else this.renderFiles();
  }

  private renderAudit() {
    const actions = h("div.ck-audit-head", null,
      h("button.btn.small.primary", {
        type: "button",
        disabled: this.auditRunning || !this.alive,
        onclick: () => this.runVisualAudit("linux"),
      }, svg(I.shield), this.auditRunning ? "Auditando…" : "Auditar Linux"),
      h("button.btn.small", {
        type: "button",
        disabled: this.auditRunning || !this.alive,
        onclick: () => this.runVisualAudit("mxone"),
      }, svg(I.bolt), "Auditar MX-ONE"),
    );
    this.drawerBody.appendChild(actions);

    if (!this.auditCards.length) {
      this.drawerBody.appendChild(h("div.ck-empty", null,
        "Lanza una auditoría visual de solo lectura en 1 clic: comprueba discos, memoria, servicios fallidos, puertos en escucha y errores recientes (o alarmas/rutas SIP en MX-ONE) con tarjetas OK / AVISO / CRÍTICO."));
      return;
    }

    const fullText = this.auditCards.map((c) => `[${c.sev.toUpperCase()}] ${c.title}: ${c.summary}\n${c.raw}`).join("\n\n");
    this.drawerBody.appendChild(h("div.ck-audit-bar", null,
      h("span.meta", null, this.auditTitle),
      h("span.grow"),
      h("button.btn.small", {
        type: "button",
        onclick: () => import("./agenttab").then((m) => m.openAgentWithContext(`${this.conn.name} · ${this.auditTitle}`, fullText)),
      }, svg(I.spark), "Enviar al Asistente"),
    ));

    for (const card of this.auditCards) {
      const det = h("pre.ck-audit-raw", { hidden: true }, card.raw || "(sin salida)");
      const el = h(`section.ck-card.ck-acard.${card.sev}`, null,
        h("div.ck-card-top", {
          style: { cursor: "pointer" },
          onclick: () => { det.hidden = !det.hidden; },
        },
        h(`span.ck-asev.${card.sev}`, null, card.sev === "ok" ? "OK" : card.sev === "warn" ? "AVISO" : "CRÍTICO"),
        h("span.ck-card-title", null, card.title),
        h("span.grow"),
        h("span.meta", null, "Detalle ▾"),
        ),
        h("div.ck-audit-sum", null, card.summary),
        det,
      );
      this.drawerBody.appendChild(el);
    }
  }

  private async runVisualAudit(kind: "linux" | "mxone") {
    if (this.auditRunning || !this.alive) return;
    this.auditRunning = true;
    this.auditTitle = kind === "mxone" ? "Auditoría MX-ONE" : "Auditoría Linux";
    this.renderDrawer();
    const cards: { sev: "ok" | "warn" | "crit"; title: string; summary: string; raw: string }[] = [];
    const run = async (cmd: string) => (await api.sshExec(this.conn.id, cmd).catch((e) => ({ code: 1, output: errMsg(e) }))).output.trim();
    try {
      if (kind === "linux") {
        const [diskOut, failOut, portsOut, errOut] = await Promise.all([
          run("df -PTh -x tmpfs -x devtmpfs -x squashfs 2>/dev/null | tail -n +2"),
          run("systemctl --failed --no-legend --plain 2>/dev/null | head -n 15"),
          run("ss -tlnp 2>/dev/null | head -n 20 || netstat -tln 2>/dev/null | head -n 20"),
          run("journalctl -p err -n 15 --no-pager 2>/dev/null || dmesg -l err,crit 2>/dev/null | tail -n 15"),
        ]);
        const hotDisks = diskOut.split(/\r?\n/).filter((l) => {
          const m = /(\d+)%/.exec(l);
          return m && parseInt(m[1], 10) >= 85;
        });
        cards.push({
          sev: hotDisks.length ? "crit" : "ok",
          title: "Almacenamiento y discos",
          summary: hotDisks.length ? `${hotDisks.length} partición(es) por encima del 85 %` : "Todas las particiones por debajo del 85 %",
          raw: diskOut,
        });
        const failedLines = failOut.split(/\r?\n/).filter((l) => l.trim() && !/0 loaded units/i.test(l));
        cards.push({
          sev: failedLines.length ? "crit" : "ok",
          title: "Servicios systemd",
          summary: failedLines.length ? `${failedLines.length} servicio(s) en estado failed` : "Sin servicios fallidos",
          raw: failOut || "0 servicios fallidos",
        });
        const portCount = Math.max(0, portsOut.split(/\r?\n/).filter(Boolean).length - 1);
        cards.push({
          sev: "ok",
          title: "Puertos TCP en escucha",
          summary: `${portCount} sockets escuchando`,
          raw: portsOut,
        });
        const errLines = errOut.split(/\r?\n/).filter(Boolean);
        cards.push({
          sev: errLines.length > 5 ? "warn" : "ok",
          title: "Errores recientes del sistema",
          summary: errLines.length ? `${errLines.length} líneas de error recientes` : "Sin errores recientes en journal/dmesg",
          raw: errOut || "Limpio",
        });
      } else {
        const [alarmOut, limOut, sipOut, diskOut] = await Promise.all([
          run("command -v alarm >/dev/null && alarm -p 2>&1 | head -n 40 || echo 'Comando alarm no disponible en este equipo'"),
          run("command -v lim_status >/dev/null && lim_status 2>&1 | head -n 25 || echo 'lim_status no disponible'"),
          run("command -v sip_route >/dev/null && sip_route -print 2>&1 | head -n 30 || echo 'sip_route no disponible'"),
          run("df -PTh -x tmpfs -x devtmpfs 2>/dev/null | tail -n +2"),
        ]);
        const hasCrit = /\b(CRITICAL|MAJOR)\b/i.test(alarmOut);
        cards.push({
          sev: hasCrit ? "crit" : /no disponible/i.test(alarmOut) ? "warn" : "ok",
          title: "Alarmas MX-ONE",
          summary: hasCrit ? "Se detectaron alarmas MAJOR/CRITICAL" : /no disponible/i.test(alarmOut) ? "No parece ser un nodo MX-ONE" : "Sin alarmas críticas visibles",
          raw: alarmOut,
        });
        cards.push({
          sev: /DOWN|FAIL|FAULT/i.test(limOut) ? "crit" : /no disponible/i.test(limOut) ? "warn" : "ok",
          title: "Estado de LIMs",
          summary: /no disponible/i.test(limOut) ? "Comando lim_status no encontrado" : "Salida de lim_status capturada",
          raw: limOut,
        });
        cards.push({
          sev: /DOWN|OUT/i.test(sipOut) ? "warn" : "ok",
          title: "Rutas SIP",
          summary: /no disponible/i.test(sipOut) ? "Comando sip_route no encontrado" : "Rutas SIP comprobadas",
          raw: sipOut,
        });
        cards.push({
          sev: /9\d%|100%/.test(diskOut) ? "crit" : "ok",
          title: "Discos del nodo",
          summary: /9\d%|100%/.test(diskOut) ? "Hay particiones por encima del 90 %" : "Espacio en disco correcto",
          raw: diskOut,
        });
      }
      this.auditCards = cards;
    } finally {
      this.auditRunning = false;
      this.renderDrawer();
    }
  }

  private renderMonitor() {
    const d = this.data;
    if (!d) {
      this.drawerBody.appendChild(h("div.ck-empty", null, this.alive ? "Recogiendo telemetría en vivo…" : "Esperando conexión SSH…"));
      return;
    }

    // 1. CPU + Sparkline en vivo
    const sparkWrap = h("div.ck-spark-wrap");
    sparkWrap.innerHTML = cpuSparkline(this.cpuHistory);
    const cpuCard = h("section.ck-card", null,
      h("div.ck-card-top", null,
        h("span.ck-card-title", null, "CPU"),
        h("span.ck-card-val", null, `${d.cpuPct}%`),
      ),
      sparkWrap,
      h("div.ck-card-foot", null,
        h("span", null, `${d.cores} ${d.cores === 1 ? "núcleo" : "núcleos"}`),
        h("span.mono", null, `load ${d.load1} · ${d.load5} · ${d.load15}`),
      ),
    );

    // 2. Memoria RAM & Swap
    const memCard = h("section.ck-card", null,
      h("div.ck-card-top", null,
        h("span.ck-card-title", null, "Memoria"),
        h("span.ck-card-val", null, `${d.memPct}%`),
      ),
      h("div.ck-bar-lg", null, h(`i.${gaugeClass(d.memPct)}`, { style: { width: `${d.memPct}%` } })),
      h("div.ck-card-foot", null,
        h("span.mono", null, `${fmtGb(d.memUsedMb)} / ${fmtGb(d.memTotalMb)}`),
        d.swapTotalMb > 0 ? h("span.mono", null, `swap ${fmtGb(d.swapUsedMb)}`) : h("span", null, "sin swap"),
      ),
    );

    // 3. MX-ONE Radar (si es MX-ONE)
    let mxCard: HTMLElement | null = null;
    if (d.isMxone || this.conn.kind === "mxone") {
      const mxQuick = [
        ["Alarmas", "alarm -p"],
        ["Estado", "status -system"],
        ["LIMs", "lim_status"],
        ["SIP", "sip_route -p"],
        ["Recursos", "resource_status"],
        ["Transporte", "trsp_status"],
      ];
      mxCard = h("section.ck-card.ck-mx-card", null,
        h("div.ck-card-top", null, h("span.ck-card-title", null, "Mitel MX-ONE · Acciones"), h("span.ck-pill.mx", null, "1 clic")),
        h("div.ck-mx-grid", null,
          ...mxQuick.map(([label, cmd]) => h("button.ck-mx-btn", {
            type: "button",
            title: cmd,
            onclick: () => this.cb.runCmd(cmd, true),
          }, label)),
        ),
      );
    }

    // 4. Almacenamiento
    const diskCard = h("section.ck-card", null,
      h("div.ck-card-top", null, h("span.ck-card-title", null, "Discos"), h("span.ck-card-sub", null, "clic para abrir")),
      h("div.ck-disks", null,
        ...d.disks.slice(0, 5).map((dk) => h("button.ck-disk", {
          type: "button",
          onclick: () => { this.tab = "files"; this.loadMiniDir(dk.mount); },
        },
          h("div.ck-disk-row", null, h("span.mono", null, dk.mount), h("span.mono.muted", null, `${dk.used} / ${dk.total} (${dk.pct}%)`)),
          h("div.ck-bar-sm", null, h(`i.${gaugeClass(dk.pct)}`, { style: { width: `${dk.pct}%` } })),
        )),
      ),
    );

    // 5. Red (IPs clicables) + Servicios systemd
    const netCard = d.ips.length ? h("section.ck-card", null,
      h("div.ck-card-top", null, h("span.ck-card-title", null, "Direcciones IP"), h("span.ck-card-sub", null, "clic para copiar")),
      h("div.ck-ips", null,
        ...d.ips.map((ip) => h("button.ck-ip-chip", {
          type: "button",
          onclick: () => { writeClip(ip); toast(`IP ${ip} copiada`, "info", 1500); },
        }, ip)),
      ),
    ) : null;

    const svcCard = h("section.ck-card", null,
      h("div.ck-card-top", null,
        h("span.ck-card-title", null, "Servicios systemd"),
        h(`span.ck-pill${d.failedUnits.length ? ".prod" : ".ok"}`, null, d.failedUnits.length ? `${d.failedUnits.length} fallidos` : "OK"),
      ),
      d.failedUnits.length
        ? h("div.ck-svcs", null, ...d.failedUnits.map((u) => h("button.ck-svc-err", {
            type: "button",
            title: `Ver log de ${u}`,
            onclick: () => this.cb.runCmd(`journalctl -u ${u} -n 40 --no-pager`, true),
          }, u)))
        : h("div.ck-card-foot", null, h("span", null, "Sin unidades en fallo"), h("button.ck-link", { type: "button", onclick: () => this.cb.runCmd("systemctl --type=service --state=running --no-pager | head -n 25", true) }, "Ver activos")),
    );

    // 5b. Túneles SSH en vivo (crear -L al vuelo sin desconectar)
    const tunListEl = h("div.ck-procs");
    const refreshTuns = () => {
      api.tunnelStates(this.conn.id).then((st) => {
        clear(tunListEl);
        if (!st.length) {
          tunListEl.appendChild(h("div.ck-card-foot", null, h("span", null, "Sin túneles activos")));
          return;
        }
        for (const t of st) {
          tunListEl.appendChild(h("button.ck-ip-chip", {
            type: "button",
            title: t.error || "Clic para copiar 127.0.0.1:" + t.port,
            onclick: () => { writeClip(`127.0.0.1:${t.port}`); toast(`127.0.0.1:${t.port} copiado`, "info", 1500); },
          }, `${t.ok ? "●" : "○"} ${t.label || `127.0.0.1:${t.port}`}`));
        }
      }).catch(() => {});
    };
    refreshTuns();
    const tunCard = h("section.ck-card", null,
      h("div.ck-card-top", null,
        h("span.ck-card-title", null, "Túneles SSH"),
        h("button.ck-link", {
          type: "button",
          onclick: async () => {
            const spec = await prompt("Nuevo túnel local (-L)", "Destino desde este servidor (ej. 127.0.0.1:8080 o 10.0.0.5:443)", "127.0.0.1:8080", { okLabel: "Abrir túnel" });
            if (!spec) return;
            const m = /^([^:\s]+):(\d+)$/.exec(spec.trim());
            if (!m) return toast("Formato esperado: host:puerto (ej. 127.0.0.1:8080)", "error");
            try {
              const lport = await api.tunnelLocal(this.conn.id, m[1], Number(m[2]));
              await writeClip(`127.0.0.1:${lport}`);
              toast(`Túnel activo: 127.0.0.1:${lport} → ${m[1]}:${m[2]} (copiado)`, "info", 5000);
              refreshTuns();
            } catch (e) {
              toast(errMsg(e), "error");
            }
          },
        }, "+ Túnel -L"),
      ),
      tunListEl,
    );

    // 6. Top procesos
    const procCard = d.procs.length ? h("section.ck-card", null,
      h("div.ck-card-top", null, h("span.ck-card-title", null, "Top procesos"), h("span.ck-card-sub", null, "CPU / RAM")),
      h("div.ck-procs", null,
        ...d.procs.map((p) => h("div.ck-proc", null,
          h("span.ck-proc-cmd.mono", { title: `PID ${p.pid}` }, p.cmd),
          h("span.ck-proc-stat.mono", null, `${p.cpu}% · ${p.mem}%`),
        )),
      ),
    ) : null;

    this.drawerBody.append(...[mxCard, cpuCard, memCard, diskCard, tunCard, svcCard, netCard, procCard].filter((x): x is HTMLElement => !!x));
  }

  private renderCmds() {
    const search = h("input.input.ck-search", {
      placeholder: "Filtrar comandos…",
      value: this.cmdQuery,
      spellcheck: false,
      oninput: () => {
        this.cmdQuery = search.value.trim().toLowerCase();
        this.renderCmdList(listHost);
      },
    }) as HTMLInputElement;
    const addBtn = h("button.btn.small", { type: "button", onclick: () => this.cb.addSavedCmd() }, "+ Nuevo");
    const listHost = h("div.ck-cmd-list");
    this.drawerBody.append(h("div.ck-cmd-top", null, search, addBtn), listHost);
    this.renderCmdList(listHost);
  }

  private renderCmdList(host: HTMLElement) {
    clear(host);
    const q = this.cmdQuery;
    const saved = this.cb.getSavedCmds().filter((c) => !q || c.toLowerCase().includes(q));
    if (saved.length) {
      host.appendChild(h("div.ck-sec", null, "Guardados en este equipo"));
      for (const cmd of saved) {
        host.appendChild(h("div.ck-cmd-row", null,
          h("button.ck-cmd-run", { type: "button", title: "Ejecutar (Mayús+clic: insertar sin Intro)", onclick: (e: MouseEvent) => this.cb.runCmd(cmd, !e.shiftKey) },
            h("span.ck-cmd-code.mono", null, cmd),
          ),
        ));
      }
    }
    const isMx = this.data?.isMxone || this.conn.kind === "mxone";
    const groups = isMx ? [...MXONE_PLAYBOOKS, ...LINUX_PLAYBOOKS] : LINUX_PLAYBOOKS;
    for (const g of groups) {
      const items = g.items.filter((x) => !q || x.label.toLowerCase().includes(q) || x.cmd.toLowerCase().includes(q) || x.desc.toLowerCase().includes(q));
      if (!items.length) continue;
      host.appendChild(h("div.ck-sec", null, g.title));
      for (const it of items) {
        host.appendChild(h("button.ck-play-item", {
          type: "button",
          title: `${it.cmd} (Mayús+clic: insertar sin ejecutar)`,
          onclick: (e: MouseEvent) => this.cb.runCmd(it.cmd, !e.shiftKey),
        },
          h("div.ck-play-head", null, h("span.ck-play-label", null, it.label), h("span.ck-play-arrow", null, "▶")),
          h("div.ck-play-cmd.mono", null, it.cmd),
        ));
      }
    }
  }

  private async loadMiniDir(path: string) {
    if (!this.alive || this.miniLoading) return;
    this.miniLoading = true;
    try {
      const real = path === "." ? (await api.sftpRealpath(this.conn.id, ".").catch(() => "/")) : path;
      this.miniPath = real || "/";
      this.miniEntries = await api.sftpList(this.conn.id, this.miniPath);
      this.miniEntries.sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : a.name.localeCompare(b.name, "es", { numeric: true })));
    } catch (e) {
      toast(errMsg(e), "error");
    } finally {
      this.miniLoading = false;
      if (this.tab === "files") this.renderDrawer();
    }
  }

  private renderFiles() {
    const quick = h("div.ck-fquick", null,
      ...(["~", "/", "/var/log", "/etc", "/tmp"] as const).map((p) =>
        h("button.pq-chip", { type: "button", onclick: () => this.loadMiniDir(p === "~" ? "." : p) }, p)),
      h("span.grow"),
      h("button.pq-chip", { type: "button", title: "Hacer cd a esta carpeta en la terminal", onclick: () => this.miniPath && this.cb.runCmd(`cd '${this.miniPath.replace(/'/g, `'\\''`)}'`, true) }, "cd →"),
    );
    const bar = h("div.ck-fpath", null,
      h("button.icon-btn", { type: "button", title: "Subir", onclick: () => this.miniPath && this.loadMiniDir(remoteParent(this.miniPath)) }, svg(I.arrowUp)),
      h("span.ck-fpath-txt.mono", { title: this.miniPath }, this.miniPath || "…"),
      h("button.icon-btn", { type: "button", title: "Refrescar", onclick: () => this.loadMiniDir(this.miniPath || ".") }, svg(I.refresh)),
    );
    const list = h("div.ck-flist");
    if (!this.miniEntries.length) {
      list.appendChild(h("div.ck-empty", null, this.miniLoading ? "Cargando carpeta…" : "Carpeta vacía"));
    } else {
      for (const e of this.miniEntries) {
        const isLog = !e.dir && /(\.log|\.out|syslog|messages|alarm)/i.test(e.name);
        const tailBtn = isLog ? h("button.ck-ftail", {
          type: "button",
          title: "Seguir log en directo (tail -F)",
          onclick: (ev: MouseEvent) => {
            ev.stopPropagation();
            import("./terminal").then((m) => m.openTail(this.conn.id, e.path));
          },
        }, "tail") : null;
        list.appendChild(h("button.ck-frow", {
          type: "button",
          title: e.path,
          onclick: () => {
            if (e.dir) this.loadMiniDir(e.path);
            else app.ws.openRemote(this.conn.id, this.conn.name, e.path);
          },
        },
          e.dir ? folderIcon(false) : fileIcon(e.name),
          h("span.ck-fname", null, e.name),
          tailBtn,
          h("span.ck-fsize.mono", null, e.dir ? "" : fmtSize(e.size)),
        ));
      }
    }
    this.drawerBody.append(quick, bar, list);
  }
}

/** Atajos rápidos para el dock inferior de la terminal según tipo de servidor. */
export function dockChipsFor(conn: Conn): { label: string; cmd: string }[] {
  if (conn.kind === "mxone") {
    return [
      { label: "alarm -p", cmd: "alarm -p" },
      { label: "status -system", cmd: "status -system" },
      { label: "lim_status", cmd: "lim_status" },
      { label: "df -h", cmd: "df -h" },
    ];
  }
  return [
    { label: "df -h", cmd: "df -h" },
    { label: "free -h", cmd: "free -h" },
    { label: "ss -tulpn", cmd: "ss -tulpn" },
    { label: "journalctl -p err", cmd: "journalctl -p err -n 20 --no-pager" },
  ];
}
