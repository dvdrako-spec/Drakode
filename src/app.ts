// Referencias compartidas entre módulos (se rellenan en main.ts).
import type { Workspace } from "./workspace";
import type { Sidebar } from "./sidebar";
import type { RemoteView } from "./remote";
import type { Toolbar } from "./toolbar";

export const app = {
  ws: null as unknown as Workspace,
  sidebar: null as unknown as Sidebar,
  remote: null as unknown as RemoteView,
  toolbar: null as unknown as Toolbar,
  /** "editor" | "remote" */
  mode: "editor" as "editor" | "remote",
  setMode: (_m: "editor" | "remote") => {},
  setTitle: (_t: string) => {},
  refreshChrome: () => {},
  /** Tiempos de arranque en ms: desde que arranca el proceso y desde que carga la interfaz. */
  startup: null as null | { total: number; ui: number },
};
