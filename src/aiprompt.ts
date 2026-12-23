// 2.1: «Preguntar a la IA»: Drakode no lleva IA. Prepara un texto con el
// problema y su contexto, con IP, clientes, equipos, usuarios y correos
// cambiados por otros ficticios, para pegarlo en ChatGPT, Claude u otra.
import { hopConn } from "./route";
import type { Conn } from "./api";
import { app } from "./app";
import { anonymize } from "./anon";
import { writeClip } from "./clip";
import { h } from "./util";
import { modal, toast } from "./ui";

export interface AskAI {
  /** Qué se estaba haciendo («Conectar por SSH», «Comando en la terminal»…). */
  what: string;
  error?: string;
  /** Salida o texto relacionado (últimas líneas de la terminal, selección…). */
  context?: string;
  conn?: Conn | null;
}

const KIND: Record<string, string> = { mxone: "Mitel MX-ONE", linux: "Linux", windows: "Windows", router: "router / firewall", generic: "" };

export function buildPrompt(a: AskAI): string {
  const c = a.conn;
  const equipo = c ? [KIND[c.kind || ""] || "", (c.protocol || "ssh").toUpperCase()].filter(Boolean).join(" · ") : "";
  const parts = [
    "Soy técnico de sistemas y telefonía (Mitel MX-ONE, Linux y Windows). Trabajo con Drakode, un programa de conexiones SSH, escritorio remoto y web.",
    "Necesito la causa más probable de este problema y qué comprobar, paso a paso y por orden, con los comandos exactos si hacen falta.",
    "",
    `Qué estaba haciendo: ${a.what}`,
  ];
  if (equipo) parts.push(`Equipo: ${equipo}`);
  if (c && hopConn(c)) parts.push("Se llega al equipo pasando por otro SSH (bastión o el SSH del cliente).");
  if (a.error) parts.push(`Error: ${a.error.trim()}`);
  if (a.context?.trim()) parts.push("", "Salida o texto relacionado:", "```", a.context.trim().slice(-6000), "```");
  parts.push("", "Nota: las IP, nombres de cliente y de equipo, usuarios y correos están cambiados por privacidad.");
  return anonymize(parts.join("\n"), app.remote?.conns || []);
}

/** Enseña el texto (se puede retocar) y lo copia al portapapeles. */
export function askAI(a: AskAI) {
  const ta = h("textarea.input.ai-text", { spellcheck: "false" }) as HTMLTextAreaElement;
  ta.value = buildPrompt(a);
  const copy = async () => {
    const ok = await writeClip(ta.value);
    if (!ok) return toast("No se pudo copiar. Vuelve a intentarlo.", "error");
    close();
    toast("Copiado. Pégalo en ChatGPT, Claude u otra IA (Ctrl+V).", "info", 5000);
  };
  const d = h("div.dialog.ai-dialog", null,
    h("h2", null, "Preguntar a la IA"),
    h("p.desc", null, "Drakode no manda nada a ninguna IA: copia este texto para que lo pegues tú. Las IP, clientes, equipos, usuarios y correos ya están cambiados por otros ficticios. Revísalo antes de pegarlo."),
    ta,
    h("div.buttons", null, h("button.btn.btn-cancel", { onclick: () => close() }, "Cancelar"), h("button.btn.primary", { onclick: copy }, "Copiar el texto")));
  const close = modal(d);
  ta.focus();
}
