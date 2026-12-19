// Archivos remotos (dos paneles tipo WinSCP) como una pestaña más.
import { app } from "./app";
import { h } from "./util";
import { CustomTab, StatusItem } from "./workspace";
import type { SessionRef } from "./tabs";

export class FilesTab extends CustomTab {
  type = "files" as const;
  el: HTMLElement;
  constructor() {
    super();
    this.el = h("div.files-tab", null, app.remote.toolbarEl, app.remote.el, app.remote.statusbar);
  }
  title() {
    const c = app.remote.current;
    return c ? `Archivos · ${c.name}` : "Archivos remotos";
  }
  connKindOf() {
    return "sftp" as const;
  }
  showsTransfers() {
    return true;
  }
  color() {
    return "#2f6870";
  }
  key() {
    return "files";
  }
  sessionRef(): SessionRef | null {
    const c = app.remote.current;
    return c && !c.temporary ? { type: "files", connId: c.id, title: this.title() } : null;
  }
  tabConn() {
    return app.remote.current;
  }
  onShow() {
    app.remote.render();
    app.remote.renderStatus();
  }
  status(): StatusItem[] {
    return [];
  }
}

/** Abre (o trae delante) la pestaña de archivos; con connId elige esa conexión. */
export async function openFiles(connId?: string) {
  let t = app.ws.find("files") as FilesTab | undefined;
  if (!t) {
    t = new FilesTab();
    app.ws.addTab(t);
  } else app.ws.activate(t);
  if (connId) await app.remote.selectConn(connId);
  t.group?.renderTabs();
  app.ws.changed();
}

export function filesActive(): boolean {
  return app.ws.active instanceof FilesTab;
}
