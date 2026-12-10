// 1.6: informe de errores de un clic. Junta lo útil para saber qué pasó
// (versión, Windows, tiempos, últimos errores y el registro de diagnóstico)
// y quita contraseñas, sesiones de Bitwarden, tokens y correos antes de
// guardarlo. Se guarda en Documentos\Drakode\informes y se copia al portapapeles.
import { writeClip } from "./clip";
import { api, slowCalls } from "./api";
import { app } from "./app";
import { startupTimes } from "./chrome";
import { extra, settings } from "./settings";
import { recentErrors, toast } from "./ui";
import { basename, errMsg, joinLocal } from "./util";

/** Borra lo que nunca debe salir en un informe. */
export function redact(text: string): string {
  return text
    // clave=valor / clave: valor con nombres de secretos
    .replace(/((?:pass(?:word)?|contrase(?:ñ|n)a|secret|token|session|api[_-]?key|clave|otp)["']?\s*[:=]\s*)(["']?)[^\s"',;]+/gi, "$1$2[oculto]")
    // BW_SESSION y similares
    .replace(/\b(BW_[A-Z_]+|BITWARDENCLI_[A-Z_]+)=\S+/g, "$1=[oculto]")
    // --passwordenv X / --password X / -p X tras bw
    .replace(/(--password(?:env|file)?\s+)\S+/gi, "$1[oculto]")
    // Bearer / Basic
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, "$1 [oculto]")
    // usuario:contraseña@equipo en URLs
    .replace(/(\w+:\/\/[^/\s:@]+:)[^@\s/]+@/g, "$1[oculto]@")
    // correos
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[correo]")
    // cadenas largas tipo clave (base64/hex de 40+)
    .replace(/\b[A-Za-z0-9+/]{40,}={0,2}/g, "[dato largo oculto]");
}

function stamp() {
  const d = new Date();
  const p = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export async function buildReport(): Promise<string> {
  const version = await api.version().catch(() => "?");
  const st = startupTimes();
  let diag = "";
  try {
    const p = await api.diagPath();
    const doc = await api.readText(p);
    diag = doc.text.split(/\r?\n/).slice(-300).join("\n");
  } catch (e) {
    diag = `(no se pudo leer: ${errMsg(e)})`;
  }
  const tabs = app.ws.allTabs().map((t) => `- ${t.kind === "custom" ? (t as any).type : "texto"}${t.live() === null ? "" : t.live() ? " (conectada)" : " (sin conectar)"}`);
  const conns = app.remote.conns;
  const by = (p: string) => conns.filter((c) => (c.protocol || "ssh") === p).length;
  const lines = [
    "INFORME DE ERRORES DE DRAKODE",
    `Fecha: ${new Date().toLocaleString("es-ES")}`,
    `Versión: ${version}`,
    `Sistema: ${navigator.userAgent}`,
    `Pantalla: ${screen.width}×${screen.height} · escala ${window.devicePixelRatio}`,
    st ? `Arranque: ${st.total} ms (interfaz ${st.ui} ms)` : "",
    "",
    "AJUSTES (resumen)",
    `Tema: ${settings.theme} · Mica: ${settings.mica} · Escritorio remoto: ${settings.rdpMode} · Webs: ${settings.webMode}`,
    `Árbol común: ${settings.teamFile ? "sí" : "no"} · Bitwarden: ${settings.bitwarden?.server || "-"}`,
    `Avanzado activado: ${Object.entries(settings.extras || {}).filter(([, v]) => v).map(([k]) => k).join(", ") || "nada"} · LSP: ${settings.lsp && extra("lsp")}`,
    `Conexiones: ${conns.length} (SSH ${by("ssh")}, escritorio ${by("rdp")}, web ${by("web")}; del equipo ${conns.filter((c) => c.shared).length}; conectadas ${app.remote.connected.size})`,
    "",
    "PESTAÑAS ABIERTAS",
    ...(tabs.length ? tabs : ["(ninguna)"]),
    "",
    "ÚLTIMOS ERRORES EN PANTALLA",
    ...(recentErrors.length ? recentErrors : ["(ninguno)"]),
    "",
    "LLAMADAS LENTAS",
    ...(slowCalls.length ? slowCalls.slice(-30) : ["(ninguna)"]),
    "",
    "REGISTRO DE DIAGNÓSTICO (últimas 300 líneas)",
    diag || "(vacío)",
  ];
  return redact(lines.filter((l, i) => l !== "" || lines[i - 1] !== "").join("\n"));
}

export async function bugReport() {
  try {
    const text = await buildReport();
    const dir = joinLocal(joinLocal(await api.documentsDir(), "Drakode"), "informes");
    await api.createDir(dir).catch(() => {});
    const path = joinLocal(dir, `informe-drakode-${stamp()}.txt`);
    await api.writeText(path, text + "\n", "utf-8", "CRLF");
    await writeClip(text).catch(() => {});
    toast(`Informe guardado en ${basename(path)} y copiado al portapapeles (sin contraseñas). Se abre la carpeta.`, "info", 7000);
    api.openWithSystem(dir).catch(() => {});
  } catch (e) {
    toast(errMsg(e), "error");
  }
}
