// 1.8: botón flotante «Captura» en terminal, escritorio remoto y web.
// Captura SOLO la sesión (no Drakode), la copia al portapapeles y la guarda en
// Documentos\Drakode\capturas\CLIENTE\equipo fecha.png. Sustituye a la
// «captura de página» web que estaba escondida en Ajustes › Avanzado.
import { api, Conn } from "./api";
import { clientKey } from "./cmdhistory";
import { toast } from "./ui";
import { errMsg } from "./util";

export type CaptureSource =
  | { kind: "web"; label: string }
  | { kind: "canvas"; canvas: HTMLCanvasElement }
  | { kind: "element"; el: HTMLElement };

async function grab(src: CaptureSource): Promise<string> {
  if (src.kind === "canvas") return src.canvas.toDataURL("image/png").split(",")[1] || "";
  if (src.kind === "web") return api.sessionCapture(src.label, null);
  const r = src.el.getBoundingClientRect();
  // Los botones flotantes y avisos no salen en la captura.
  document.body.classList.add("capturing");
  try {
    await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
    return await api.sessionCapture(null, { x: r.left, y: r.top, width: r.width, height: r.height });
  } finally {
    document.body.classList.remove("capturing");
  }
}

async function toClipboard(b64: string): Promise<boolean> {
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    await navigator.clipboard.write([new ClipboardItem({ "image/png": new Blob([bytes], { type: "image/png" }) })]);
    return true;
  } catch {
    return false;
  }
}

export async function captureSession(conn: Conn, src: CaptureSource) {
  try {
    const png = await grab(src);
    if (!png) throw new Error("La sesión aún no tiene imagen");
    const [copied, path] = await Promise.all([toClipboard(png), api.captureSave(clientKey(conn), conn.name || conn.host, png)]);
    const dir = path.replace(/[\\/][^\\/]+$/, "");
    toast(`${copied ? "Captura copiada al portapapeles y guardada" : "Captura guardada (no se pudo copiar al portapapeles)"} en ${path}`, "info", 6000, [
      "Abrir carpeta",
      () => api.openWithSystem(dir).catch((e) => toast(errMsg(e), "error")),
    ]);
  } catch (e) {
    toast(`No se pudo capturar: ${errMsg(e)}`, "error");
  }
}
