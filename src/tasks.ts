// 1.9: tareas en segundo plano en un solo sitio (barra de título): desbloqueo
// de Bitwarden, transferencias, reconexiones… Texto corto y una barrita; con
// un clic se ven todas.
import { h, clear } from "./util";

export interface Task {
  id: string;
  label: string;
  detail?: string;
  /** 0..1, o null si no se sabe cuánto falta. */
  progress: number | null;
  /** Para cancelar (opcional). */
  cancel?: () => void;
}

const tasks = new Map<string, Task>();
const listeners: (() => void)[] = [];

function changed() {
  [...listeners].forEach((f) => f());
}

/** Avisa de cada cambio. Devuelve la función para dejar de avisar. */
export function onTasks(fn: () => void): () => void {
  listeners.push(fn);
  return () => {
    const i = listeners.indexOf(fn);
    if (i >= 0) listeners.splice(i, 1);
  };
}

export function allTasks(): Task[] {
  return [...tasks.values()];
}

/** Empieza (o actualiza) una tarea. */
export function setTask(t: Task) {
  tasks.set(t.id, { ...tasks.get(t.id), ...t });
  changed();
}

export function endTask(id: string) {
  if (tasks.delete(id)) changed();
}

/** Lista de tareas (dentro del popover). */
export function renderTaskList(host: HTMLElement) {
  clear(host);
  const list = allTasks();
  if (!list.length) {
    host.appendChild(h("div.pop-empty", null, "No hay nada en marcha"));
    return;
  }
  for (const t of list) {
    const pct = t.progress === null ? null : Math.round(t.progress * 100);
    host.appendChild(h("div.task-row", null,
      h("div.tr-line", null, h("span.tr-label", null, t.label), pct === null ? null : h("span.tr-detail", null, `${pct} %`),
        t.cancel ? h("button.btn.small", { onclick: () => t.cancel?.() }, "Cancelar") : null),
      t.detail ? h("div.tr-detail", null, t.detail) : null,
      h("div.bar", null, h("i", { style: { width: pct === null ? "100%" : `${pct}%`, opacity: pct === null ? "0.35" : "1" } }))));
  }
}
