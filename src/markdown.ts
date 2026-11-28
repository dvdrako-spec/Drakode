// Vista previa de Markdown (marked + DOMPurify).
import { marked } from "marked";
import DOMPurify from "dompurify";

marked.setOptions({ gfm: true, breaks: false });

export function renderMarkdown(src: string): string {
  const raw = marked.parse(src, { async: false }) as string;
  // Las casillas de tareas se pueden marcar desde la vista previa.
  const html = raw.replace(/<input (checked="" )?disabled="" type="checkbox">/g, (_m, c) => `<input type="checkbox" ${c ? "checked" : ""} data-task>`);
  return DOMPurify.sanitize(html, { ADD_ATTR: ["data-task"] });
}

/** Posición (línea, 0-based) de la n-ésima casilla de tarea en el texto. */
export function taskLine(src: string, n: number): number {
  const lines = src.split("\n");
  let k = 0;
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) inFence = !inFence;
    if (inFence) continue;
    if (/^\s*(?:[-*+]|\d+[.)])\s+\[[ xX]\]/.test(lines[i])) {
      if (k === n) return i;
      k++;
    }
  }
  return -1;
}

export function wordCount(src: string): number {
  const m = src.match(/[\p{L}\p{N}]+/gu);
  return m ? m.length : 0;
}
