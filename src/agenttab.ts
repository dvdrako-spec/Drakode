// Asistente de diagnóstico y agentes opcionales (2.0):
// - 100% usable sin suscripciones: analizador offline MX-ONE/SIP/Linux + Ollama local gratis.
// - Detecta agentes CLI ya instalados (Gemini CLI, Claude Code, Codex) sin forzar ninguno.
// - Redacta contraseñas, tokens y claves privadas automáticamente antes de analizar.
import { api } from "./api";
import { app } from "./app";
import { writeClip } from "./clip";
import { I } from "./icons";
import { toast } from "./ui";
import { clear, errMsg, h, svg } from "./util";
import { CustomTab, StatusItem, TextTab } from "./workspace";

export interface DiagnosticHit {
  severity: "crit" | "warn" | "info";
  title: string;
  summary: string;
  causes: string[];
  commands: { label: string; cmd: string }[];
}

interface Rule {
  id: string;
  match: RegExp;
  hit: DiagnosticHit;
}

const RULES: Rule[] = [
  {
    id: "sip-503",
    match: /\bSIP\/2\.0\s+503\b|503\s+Service\s+Unavailable/i,
    hit: {
      severity: "crit",
      title: "SIP 503 Service Unavailable (Troncal o servicio congestionado)",
      summary: "El destino SIP (SBC, operador o servidor MX-ONE) rechaza la llamada por falta de canales, mantenimiento o fallo de troncal.",
      causes: [
        "Troncal SIP caída o fuera de servicio en MX-ONE / SBC",
        "Límite de canales simultáneos alcanzado en el operador o licencia",
        "Media Gateway (MGU) o recurso RTP no disponible en el LIM",
      ],
      commands: [
        { label: "Estado de rutas SIP (MX-ONE)", cmd: "sip_route -print" },
        { label: "Alarmas activas (MX-ONE)", cmd: "alarm -p" },
        { label: "Estado de media gateways", cmd: "media_gateway_start -p" },
      ],
    },
  },
  {
    id: "sip-401-403",
    match: /\bSIP\/2\.0\s+(401|403|407)\b|403\s+Forbidden/i,
    hit: {
      severity: "warn",
      title: "SIP 401/403/407 (Autenticación rechazada o política bloqueada)",
      summary: "Credenciales SIP inválidas, IP no autorizada en ACL del SBC o cabecera From/PAI no permitida por el operador.",
      causes: [
        "Contraseña o usuario digest incorrecto en extensión o troncal SIP",
        "IP origen no incluida en la lista blanca del SBC / operador",
        "Cabecera P-Asserted-Identity o numeración saliente no autorizada",
      ],
      commands: [
        { label: "Ver extensión SIP", cmd: "extension_profile -p" },
        { label: "Ver configuración de ruta SIP", cmd: "sip_route -print -route 1" },
      ],
    },
  },
  {
    id: "sip-408-504",
    match: /\bSIP\/2\.0\s+(408|504)\b|Request\s+Timeout|Server\s+Time-?out/i,
    hit: {
      severity: "crit",
      title: "SIP 408 / 504 (Sin respuesta del extremo remoto)",
      summary: "No llega respuesta SIP a tiempo. Habitual por firewall, NAT/ALG activado o caída de conectividad.",
      causes: [
        "Puerto SIP (5060/5061) bloqueado por firewall o SIP ALG interfiriendo",
        "El equipo destino está caído o sin ruta de retorno",
        "Fallo de resolución DNS SRV/A del proxy SIP",
      ],
      commands: [
        { label: "Comprobar puertos SIP en escucha", cmd: "ss -ulnp | grep -E '5060|5061'" },
        { label: "Capturar tráfico SIP (10 s)", cmd: "timeout 10 tcpdump -ni any port 5060 or port 5061 -c 40" },
      ],
    },
  },
  {
    id: "sip-404-480",
    match: /\bSIP\/2\.0\s+(404|480)\b|Not\s+Found|Temporarily\s+Unavailable/i,
    hit: {
      severity: "warn",
      title: "SIP 404 / 480 (Destino no encontrado o no registrado)",
      summary: "El número marcado no existe en el plan de numeración o la extensión no está registrada actualmente.",
      causes: [
        "Teléfono SIP desconectado o sin registro vigente",
        "Plan de numeración / análisis de dígitos sin ruta coincidente",
      ],
      commands: [
        { label: "Ver estado de extensiones", cmd: "extension -p" },
        { label: "Ver terminales registrados", cmd: "ip_extension -p" },
      ],
    },
  },
  {
    id: "mxone-alarm",
    match: /\b(CRITICAL|MAJOR)\b.*(alarm|lim|mx-?one|gateway|trunk)|\balarm\s+code\b/i,
    hit: {
      severity: "crit",
      title: "Alarma crítica o mayor detectada en MX-ONE",
      summary: "Se observan eventos de severidad MAJOR/CRITICAL que pueden afectar al servicio telefónico o a un LIM.",
      causes: [
        "Caída de nodo LIM, servicio interno o enlace de red",
        "Fallo de sincronización, almacenamiento o recurso de medios",
      ],
      commands: [
        { label: "Listar alarmas activas", cmd: "alarm -p" },
        { label: "Estado de los LIM", cmd: "lim_status" },
        { label: "Ver servicios del sistema", cmd: "systemctl --failed" },
      ],
    },
  },
  {
    id: "linux-disk-full",
    match: /No space left on device|ENOSPC|100%\s+\//i,
    hit: {
      severity: "crit",
      title: "Disco lleno (No space left on device)",
      summary: "Una partición está al 100 % o sin inodos libres. Los servicios y bases de datos dejarán de escribir.",
      causes: [
        "Logs sin rotar en /var/log o backups antiguos acumulados",
        "Archivos temporales o volcados core en /tmp o /var",
        "Inodos agotados por miles de archivos pequeños",
      ],
      commands: [
        { label: "Ver uso de disco e inodos", cmd: "df -hT && df -hi" },
        { label: "Carpetas más pesadas en /var", cmd: "du -xh --max-depth=2 /var 2>/dev/null | sort -hr | head -n 15" },
        { label: "Espacio usado por journald", cmd: "journalctl --disk-usage" },
      ],
    },
  },
  {
    id: "linux-oom",
    match: /Out of memory|oom-killer|Killed process|Cannot allocate memory/i,
    hit: {
      severity: "crit",
      title: "Memoria agotada (OOM Killer activado)",
      summary: "El kernel ha terminado un proceso para proteger el sistema al quedarse sin RAM ni Swap.",
      causes: [
        "Fuga de memoria en un servicio Java/Node/telefonía",
        "Pico de tráfico o procesos concurrentes por encima de la RAM disponible",
      ],
      commands: [
        { label: "Ver procesos con más RAM", cmd: "ps -eo pid,ppid,cmd,%mem,%cpu --sort=-%mem | head -n 15" },
        { label: "Revisar eventos OOM en dmesg", cmd: "dmesg -T | grep -i -E 'oom|killed process' | tail -n 20" },
        { label: "Ver memoria y swap", cmd: "free -h" },
      ],
    },
  },
  {
    id: "linux-perm",
    match: /Permission denied|EACCES|Operation not permitted|Read-only file system/i,
    hit: {
      severity: "warn",
      title: "Permisos insuficientes o sistema de archivos en solo lectura",
      summary: "El usuario actual no tiene permisos para la ruta/acción, o el disco se remontó en modo solo lectura por error de E/S.",
      causes: [
        "Propietario o permisos chmod incorrectos en el archivo o directorio",
        "Falta elevación (sudo) o política SELinux/AppArmor activa",
        "Si dice «Read-only file system»: error de disco o hipervisor",
      ],
      commands: [
        { label: "Comprobar montajes (ro/rw)", cmd: "mount | grep -E ' ro,|\\(ro,'" },
        { label: "Ver usuario y grupos", cmd: "id" },
      ],
    },
  },
  {
    id: "net-refused",
    match: /Connection refused|ECONNREFUSED|No route to host|Network is unreachable/i,
    hit: {
      severity: "warn",
      title: "Conexión rechazada o sin ruta hacia el destino",
      summary: "El servicio remoto no está escuchando en ese puerto o el tráfico no llega hasta el host.",
      causes: [
        "El demonio/servicio está detenido o ligado solo a 127.0.0.1",
        "Firewall local (firewalld/iptables/ufw) o VPN caída",
      ],
      commands: [
        { label: "Puertos TCP en escucha", cmd: "ss -tlnp" },
        { label: "Servicios fallidos", cmd: "systemctl --failed" },
        { label: "Tabla de rutas", cmd: "ip route" },
      ],
    },
  },
  {
    id: "tls-cert",
    match: /certificate has expired|x509:|SSL_ERROR|TLS handshake|self signed certificate|CERT_/i,
    hit: {
      severity: "warn",
      title: "Error de certificado TLS / SSL",
      summary: "El certificado está caducado, no coincide con el hostname o no está emitido por una CA de confianza.",
      causes: [
        "Certificado expirado o cadena intermedia incompleta",
        "Hora del sistema desincronizada (NTP)",
      ],
      commands: [
        { label: "Comprobar hora y sincronización NTP", cmd: "timedatectl status" },
        { label: "Inspeccionar certificado local (puerto 443)", cmd: "openssl s_client -connect 127.0.0.1:443 </dev/null 2>/dev/null | openssl x509 -noout -dates -subject" },
      ],
    },
  },
  {
    id: "systemd-fail",
    match: /Unit .* entered failed state|Failed to start|Main process exited, code=exited|segfault|core dumped/i,
    hit: {
      severity: "crit",
      title: "Fallo de servicio systemd o cierre inesperado de proceso",
      summary: "Un servicio ha fallado al arrancar o ha terminado abruptamente.",
      causes: [
        "Error de sintaxis en archivo de configuración recién editado",
        "Dependencia caída (base de datos, socket o puerto ya ocupado)",
      ],
      commands: [
        { label: "Ver unidades fallidas", cmd: "systemctl --failed" },
        { label: "Últimos errores del journal", cmd: "journalctl -p err -n 40 --no-pager" },
      ],
    },
  },
  {
    id: "dns-fail",
    match: /Temporary failure in name resolution|Could not resolve host|NXDOMAIN|SERVFAIL/i,
    hit: {
      severity: "warn",
      title: "Error de resolución DNS",
      summary: "El servidor no puede resolver nombres de dominio.",
      causes: [
        "Servidor DNS en /etc/resolv.conf inaccesible o mal configurado",
        "Servicio systemd-resolved detenido o interfaz VPN sin DNS",
      ],
      commands: [
        { label: "Ver DNS configurados", cmd: "cat /etc/resolv.conf" },
        { label: "Probar resolución DNS", cmd: "getent hosts google.com" },
      ],
    },
  },
];

/** Oculta contraseñas, tokens y claves privadas antes de mostrar o enviar contexto. */
export function redactSecrets(raw: string): { text: string; count: number } {
  let count = 0;
  let out = raw;
  const sub = (re: RegExp, repl: string) => {
    out = out.replace(re, () => {
      count++;
      return repl;
    });
  };
  sub(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[CLAVE PRIVADA REDACTADA]");
  sub(/(Authorization:\s*(?:Bearer|Basic)\s+)[^\s\r\n]+/gi, "$1[TOKEN_REDACTADO]");
  sub(/\b(password|passwd|pwd|secret|token|api_?key)(\s*[:=]\s*)([^\s'"`,;\r\n]+)/gi, "$1$2[REDACTADO]");
  return { text: out, count };
}

function runOfflineRules(text: string): DiagnosticHit[] {
  const hits: DiagnosticHit[] = [];
  for (const r of RULES) {
    if (r.match.test(text)) hits.push(r.hit);
  }
  return hits;
}

/** Inserta un comando en la última terminal SSH abierta (sin pulsar Intro). */
function insertIntoActiveTerminal(cmd: string) {
  const tabs = app.ws.allTabs().filter((t) => t instanceof CustomTab && t.type === "terminal") as unknown as { termId?: number; mode?: string; conn?: { name: string } }[];
  const target = tabs.find((t) => t.termId && t.mode === "ssh") || tabs.find((t) => t.termId);
  if (!target?.termId) {
    writeClip(cmd).catch(() => {});
    toast("No hay terminal abierta: comando copiado al portapapeles", "info", 2800);
    return;
  }
  api.termWrite(target.termId, cmd).then(() => {
    toast(`Insertado en «${target.conn?.name || "terminal"}» (revisa y pulsa Intro)`, "info", 2800);
  }).catch((e) => toast(errMsg(e), "error"));
}

type DetectedAgent = {
  id: string;
  name: string;
  kind: "cli" | "local_llm" | "offline";
  available: boolean;
  detail: string;
  free: boolean;
};

export class AgentTab extends CustomTab {
  type = "agent" as const;
  el: HTMLElement;
  private enginesEl: HTMLElement;
  private ctxInput: HTMLTextAreaElement;
  private qInput: HTMLInputElement;
  private outEl: HTMLElement;
  private redactBadge: HTMLElement;
  private ollamaUrlInput: HTMLInputElement;
  private ollamaModelInput: HTMLInputElement;
  private activeEngine: "offline" | "ollama" = "offline";
  private agents: DetectedAgent[] = [];
  private busy = false;
  private sourceLabel = "";

  constructor(source = "", initialContext = "") {
    super();
    this.sourceLabel = source;
    this.enginesEl = h("div.ag-engines");
    this.redactBadge = h("span.ag-shield", null, svg(I.shield), h("span", null, "Redacción de secretos activa"));
    this.ollamaUrlInput = h("input.input.ag-small", { value: "http://127.0.0.1:11434", spellcheck: false, placeholder: "URL de Ollama", "aria-label": "URL de Ollama" }) as HTMLInputElement;
    this.ollamaModelInput = h("input.input.ag-small", { value: "", spellcheck: false, placeholder: "Modelo (ej: qwen2.5-coder:7b)", "aria-label": "Modelo Ollama" }) as HTMLInputElement;
    this.ctxInput = h("textarea.input.ag-ctx", {
      rows: "7",
      spellcheck: false,
      placeholder: "Pega aquí un error de terminal, traza SIP, salida de MX-ONE o líneas de log… o usa los botones superiores para traerlo automáticamente.",
    }) as HTMLTextAreaElement;
    this.qInput = h("input.input.ag-q", {
      placeholder: "Pregunta opcional para Ollama (ej: «¿Por qué falla este registro SIP y cómo lo verifico?»)",
      spellcheck: false,
    }) as HTMLInputElement;
    this.qInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        this.runAnalysis();
      }
    });
    this.outEl = h("div.ag-out");

    const head = h("div.ag-head", null,
      h("div.ag-title-wrap", null,
        h("div.ag-icon", null, svg(I.spark)),
        h("div", null,
          h("h2", null, "Asistente y Diagnóstico"),
          h("p.meta", null, "Funciona sin suscripciones: analizador offline MX-ONE/Linux + Ollama local gratis + agentes CLI opcionales."),
        ),
      ),
      h("div.ag-head-actions", null,
        this.redactBadge,
        h("button.btn.small", { onclick: () => this.detectEngines() }, svg(I.refresh), "Detectar motores"),
      ),
    );

    const ctxTools = h("div.ag-ctx-tools", null,
      h("span.ag-sec-title", null, "Contexto a analizar"),
      h("span.grow"),
      h("button.btn.small", { onclick: () => this.pullFromActiveEditor() }, "Traer archivo abierto"),
      h("button.btn.small", { onclick: () => this.pullFromClipboard() }, "Pegar portapapeles"),
      h("button.btn.small", { onclick: () => { this.ctxInput.value = ""; this.sourceLabel = ""; clear(this.outEl); } }, "Limpiar"),
    );

    const ollamaBar = h("div.ag-ollama-bar", null,
      h("span.meta", null, "Ollama local:"),
      this.ollamaUrlInput,
      this.ollamaModelInput,
      h("button.btn.small", { onclick: () => this.detectEngines() }, "Comprobar"),
    );

    const askBar = h("div.ag-ask-bar", null,
      this.qInput,
      h("button.btn.primary", { onclick: () => this.runAnalysis("offline") }, "Diagnóstico offline"),
      h("button.btn.ag-ai-btn", { onclick: () => this.runAnalysis("ollama") }, svg(I.spark), "Preguntar a Ollama"),
    );

    this.el = h("div.agent-tab", null,
      head,
      this.enginesEl,
      ollamaBar,
      h("div.ag-card", null, ctxTools, this.ctxInput, askBar),
      this.outEl,
    );

    this.detectEngines();
    if (initialContext) {
      this.setContext(source, initialContext);
    } else {
      this.renderEmptyHint();
    }
  }

  title() {
    return this.sourceLabel ? `Diagnóstico · ${this.sourceLabel}` : "Asistente y Diagnóstico";
  }
  icon() {
    return I.spark;
  }
  key() {
    return "agent:main";
  }
  color() {
    return "#3b82f6";
  }
  status(): StatusItem[] {
    return [
      { text: this.activeEngine === "ollama" ? "Motor: Ollama local" : "Motor: Offline (sin suscripción)" },
      { text: "Redacción de secretos activa" },
    ];
  }

  setContext(source: string, raw: string) {
    this.sourceLabel = source;
    const { text, count } = redactSecrets(raw);
    this.ctxInput.value = text;
    if (count > 0) {
      this.redactBadge.classList.add("redacted");
      const sp = this.redactBadge.querySelector("span:last-child");
      if (sp) sp.textContent = `${count} secreto${count === 1 ? "" : "s"} redactado${count === 1 ? "" : "s"}`;
    }
    this.group?.renderTabs();
    this.runAnalysis("offline");
  }

  private renderEmptyHint() {
    clear(this.outEl);
    this.outEl.appendChild(h("div.ag-empty", null,
      h("h3", null, "Cero suscripciones obligatorias"),
      h("p", null, "1. Usa «Diagnóstico offline» en cualquier momento para detectar fallos de SIP, MX-ONE, discos llenos, OOM, TLS o servicios systemd y obtener comandos seguros con un clic."),
      h("p", null, "2. Si instalas Ollama (100 % gratis y privado en tu equipo), Drakode lo detecta automáticamente en 127.0.0.1:11434."),
      h("p", null, "3. Si ya tienes Gemini CLI, Claude Code o Codex instalados en tu sistema, puedes lanzarlos desde aquí en una terminal integrada."),
    ));
  }

  private async detectEngines() {
    clear(this.enginesEl);
    this.enginesEl.appendChild(h("div.meta", null, "Detectando motores locales…"));
    try {
      this.agents = await api.agentsDetect(this.ollamaUrlInput.value.trim() || undefined);
      const ol = this.agents.find((a) => a.id === "ollama");
      if (ol?.available && !this.ollamaModelInput.value.trim()) {
        const m = /modelos?:\s*([^,]+)/i.exec(ol.detail);
        if (m) this.ollamaModelInput.value = m[1].trim();
      }
      this.renderEngines();
    } catch (e) {
      clear(this.enginesEl);
      this.enginesEl.appendChild(h("div.meta", null, errMsg(e)));
    }
  }

  private renderEngines() {
    clear(this.enginesEl);
    for (const a of this.agents) {
      const badge = a.free ? h("span.ag-badge.free", null, "GRATIS") : h("span.ag-badge", null, "OPCIONAL");
      const statusDot = h(`span.ag-dot.${a.available ? "ok" : "off"}`);
      const actions = h("div.ag-eng-act");
      if (a.kind === "cli" && a.available) {
        actions.appendChild(h("button.btn.small", {
          onclick: () => this.launchCliAgent(a.id, a.name),
        }, "Abrir en terminal"));
      }
      const card = h(`div.ag-eng.${a.available ? "on" : "off"}`, null,
        h("div.ag-eng-top", null, statusDot, h("b", null, a.name), badge),
        h("div.ag-eng-det", null, a.detail),
        actions,
      );
      this.enginesEl.appendChild(card);
    }
  }

  private async launchCliAgent(bin: string, name: string) {
    const raw = this.ctxInput.value.trim();
    if (raw) {
      const { text } = redactSecrets(raw);
      await writeClip(text).catch(() => {});
    }
    const term = await import("./terminal");
    const t = await term.openLocalTerminal(app.sidebar.localRoot() || "");
    if (t?.termId) {
      setTimeout(() => {
        if (t.termId) api.termWrite(t.termId, `${bin}\r`).catch(() => {});
      }, 350);
    }
    toast(raw ? `${name} abierto · contexto redactado copiado al portapapeles` : `${name} abierto en terminal local`, "info", 3200);
  }

  private pullFromActiveEditor() {
    const t = app.ws.allTabs().find((x) => x instanceof TextTab) as TextTab | undefined;
    if (!t) return toast("No hay ningún archivo abierto en el editor");
    const sample = t.state.doc.toString().slice(0, 12000);
    this.setContext(t.title(), sample);
  }

  private async pullFromClipboard() {
    try {
      const txt = await navigator.clipboard.readText();
      if (!txt.trim()) return toast("El portapapeles está vacío");
      this.setContext("Portapapeles", txt.slice(0, 16000));
    } catch {
      toast("Pega directamente con Ctrl+V en el recuadro");
      this.ctxInput.focus();
    }
  }

  async runAnalysis(mode?: "offline" | "ollama") {
    const target = mode || this.activeEngine;
    this.activeEngine = target;
    const raw = this.ctxInput.value.trim();
    const q = this.qInput.value.trim();
    if (!raw && !q) {
      toast("Pega algún error, log o escribe una consulta primero");
      return;
    }
    const { text: safeCtx, count } = redactSecrets(raw);
    if (count > 0) {
      this.ctxInput.value = safeCtx;
      const sp = this.redactBadge.querySelector("span:last-child");
      if (sp) sp.textContent = `${count} secreto${count === 1 ? "" : "s"} redactado${count === 1 ? "" : "s"}`;
    }

    if (target === "offline") {
      this.renderOfflineResults(safeCtx);
      app.ws.renderStatus();
      return;
    }

    // Ollama local
    if (this.busy) return;
    const url = this.ollamaUrlInput.value.trim() || "http://127.0.0.1:11434";
    const model = this.ollamaModelInput.value.trim();
    if (!model) {
      toast("Indica un modelo de Ollama instalado (ej: qwen2.5-coder:7b o llama3.2)", "error", 4000);
      this.ollamaModelInput.focus();
      return;
    }
    this.busy = true;
    clear(this.outEl);
    this.outEl.appendChild(h("div.ag-loading", null, `Consultando a Ollama (${model}) en ${url}…`));
    app.ws.renderStatus();
    try {
      const prompt = [
        "Eres un ingeniero senior de sistemas Linux y telefonía Mitel MX-ONE / SIP.",
        "Responde en español, de forma concisa y estructurada: 1) Causa probable, 2) Comandos seguros de verificación (solo lectura si es posible), 3) Solución recomendada.",
        q ? `\nPregunta del técnico:\n${q}` : "",
        safeCtx ? `\nContexto / salida técnica:\n\`\`\`\n${safeCtx.slice(0, 10000)}\n\`\`\`` : "",
      ].filter(Boolean).join("\n");
      const answer = await api.ollamaAsk({ url, model, prompt });
      this.renderAiAnswer(model, answer);
    } catch (e) {
      clear(this.outEl);
      this.outEl.appendChild(h("div.ag-hit.crit", null,
        h("div.ag-hit-head", null, h("span.ag-sev.crit", null, "OLLAMA NO DISPONIBLE"), h("b", null, "No se pudo consultar al modelo local")),
        h("p", null, errMsg(e)),
        h("p.meta", null, "Asegúrate de tener Ollama iniciado (ollama serve) y el modelo descargado (ollama pull " + model + "). Mientras tanto, el Diagnóstico offline sigue funcionando sin IA."),
      ));
    } finally {
      this.busy = false;
    }
  }

  private renderOfflineResults(text: string) {
    clear(this.outEl);
    const hits = runOfflineRules(text);
    const lines = text.split(/\r?\n/).filter(Boolean).length;
    const errLines = text.split(/\r?\n/).filter((l) => /\b(error|fail|failed|crit|critical|major|denied|refused|timeout|503|403|408)\b/i.test(l));
    this.outEl.appendChild(h("div.ag-summary", null,
      h("span", null, `Análisis offline instantáneo · ${lines} líneas · ${errLines.length} líneas con señales de fallo`),
      h("span.grow"),
      h("span.ag-badge.free", null, `${hits.length} patrón${hits.length === 1 ? "" : "es"} detectado${hits.length === 1 ? "" : "s"}`),
    ));

    if (!hits.length) {
      this.outEl.appendChild(h("div.ag-empty", null,
        h("h3", null, "No coincide con patrones conocidos de fallo"),
        h("p", null, "No se detectaron errores típicos de SIP, MX-ONE, disco lleno, OOM, permisos, TLS o systemd en el texto analizado."),
        errLines.length ? h("pre.ag-excerpt", null, errLines.slice(0, 12).join("\n")) : null,
      ));
      return;
    }

    for (const hit of hits) {
      const cmds = h("div.ag-cmds", null,
        ...hit.commands.map((c) => h("div.ag-cmd", null,
          h("span.ag-cmd-lbl", null, c.label),
          h("code", null, c.cmd),
          h("button.btn.small", { onclick: () => { writeClip(c.cmd).catch(() => {}); toast("Comando copiado"); } }, "Copiar"),
          h("button.btn.small.primary", { onclick: () => insertIntoActiveTerminal(c.cmd) }, "Insertar en terminal"),
        )),
      );
      this.outEl.appendChild(h(`div.ag-hit.${hit.severity}`, null,
        h("div.ag-hit-head", null,
          h(`span.ag-sev.${hit.severity}`, null, hit.severity === "crit" ? "CRÍTICO" : hit.severity === "warn" ? "AVISO" : "INFO"),
          h("b", null, hit.title),
        ),
        h("p", null, hit.summary),
        h("ul.ag-causes", null, ...hit.causes.map((c) => h("li", null, c))),
        cmds,
      ));
    }
  }

  private renderAiAnswer(model: string, answer: string) {
    clear(this.outEl);
    this.outEl.appendChild(h("div.ag-summary", null,
      h("span", null, `Respuesta local de Ollama · ${model}`),
      h("span.grow"),
      h("button.btn.small", { onclick: () => { writeClip(answer).catch(() => {}); toast("Respuesta copiada"); } }, "Copiar todo"),
    ));
    // Separamos bloques de código ``` para añadir botones de Copiar / Insertar en terminal.
    const parts = answer.split(/```(?:[a-zA-Z0-9_-]+)?\n([\s\S]*?)```/g);
    const wrap = h("div.ag-ai-body");
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i].trim();
      if (!part) continue;
      if (i % 2 === 1) {
        const firstLine = part.split(/\r?\n/).find((l) => l.trim() && !l.trim().startsWith("#")) || part;
        wrap.appendChild(h("div.ag-code-block", null,
          h("pre", null, part),
          h("div.ag-code-act", null,
            h("button.btn.small", { onclick: () => { writeClip(part).catch(() => {}); toast("Bloque copiado"); } }, "Copiar"),
            h("button.btn.small.primary", { onclick: () => insertIntoActiveTerminal(firstLine.trim()) }, "Insertar 1.ª línea en terminal"),
          ),
        ));
      } else {
        wrap.appendChild(h("div.ag-prose", null, part));
      }
    }
    this.outEl.appendChild(wrap);
  }
}

export function openAgentTab(): AgentTab {
  const existing = app.ws.find("agent:main") as AgentTab | undefined;
  if (existing) {
    app.ws.activate(existing);
    return existing;
  }
  const t = new AgentTab();
  app.ws.addTab(t);
  return t;
}

export function openAgentWithContext(sourceTitle: string, contextText: string): AgentTab {
  const existing = app.ws.find("agent:main") as AgentTab | undefined;
  if (existing) {
    app.ws.activate(existing);
    existing.setContext(sourceTitle, contextText);
    return existing;
  }
  const t = new AgentTab(sourceTitle, contextText);
  app.ws.addTab(t);
  return t;
}
