// 1.5.3: órdenes básicas del editor (como el Bloc de notas / Notepad++) y
// menú de clic derecho propio dentro del editor.
import { writeClip, readClip } from "./clip";
import { EditorSelection, Extension, Prec } from "@codemirror/state";
import { EditorView, highlightTrailingWhitespace, highlightWhitespace, keymap } from "@codemirror/view";
import { copyLineDown, deleteLine, moveLineDown, moveLineUp, redo, selectAll, toggleComment, undo } from "@codemirror/commands";
import { selectNextOccurrence, selectSelectionMatches } from "@codemirror/search";
import { app } from "./app";
import { settings } from "./settings";
import { contextMenu, MenuItem, toast } from "./ui";
import { TextTab } from "./workspace";
import { clearStyles, MARK_COLORS, markWithStyle, toggleBookmark, toggleEol } from "./npp";

function ro(v: EditorView) {
  if (v.state.readOnly) {
    toast("Este archivo es de solo lectura");
    return true;
  }
  return false;
}

/** MAYÚSCULAS / minúsculas sobre la selección (o la palabra del cursor). */
export function changeCase(v: EditorView, upper: boolean): boolean {
  if (ro(v)) return true;
  const st = v.state;
  const tr = st.changeByRange((r) => {
    let from = r.from, to = r.to;
    if (r.empty) {
      const w = st.wordAt(r.head);
      if (!w) return { range: r };
      from = w.from;
      to = w.to;
    }
    const text = st.sliceDoc(from, to);
    const out = upper ? text.toLocaleUpperCase("es") : text.toLocaleLowerCase("es");
    return { changes: { from, to, insert: out }, range: r.empty ? r : EditorSelection.range(from, from + out.length) };
  });
  v.dispatch(st.update(tr, { userEvent: "input.case", scrollIntoView: true }));
  return true;
}

/** Fecha y hora como en el Bloc de notas (F5): 03/12/2026 17:40. */
export function dateTimeText(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function insertDateTime(v: EditorView): boolean {
  if (ro(v)) return true;
  const text = dateTimeText();
  v.dispatch(v.state.replaceSelection(text), { userEvent: "input", scrollIntoView: true });
  return true;
}

/** Une las líneas seleccionadas (o la actual con la siguiente) con un espacio. */
export function joinLines(v: EditorView): boolean {
  if (ro(v)) return true;
  const st = v.state;
  const tr = st.changeByRange((r) => {
    const a = st.doc.lineAt(r.from);
    let b = st.doc.lineAt(r.to);
    if (b.number === a.number) {
      if (a.number === st.doc.lines) return { range: r };
      b = st.doc.line(a.number + 1);
    } else if (r.to === b.from) {
      b = st.doc.line(b.number - 1); // la selección acaba al principio de una línea
    }
    const parts: string[] = [];
    for (let n = a.number; n <= b.number; n++) {
      const t = st.doc.line(n).text;
      parts.push(n === a.number ? t.replace(/\s+$/, "") : t.trim());
    }
    const out = parts.filter((x, i) => i === 0 || x).join(" ");
    return { changes: { from: a.from, to: b.to, insert: out }, range: EditorSelection.cursor(a.from + out.length) };
  });
  v.dispatch(st.update(tr, { userEvent: "input.join", scrollIntoView: true }));
  return true;
}

/** Atajos propios del editor (por encima de los de CodeMirror). */
export function editKeys(): Extension {
  return Prec.high(keymap.of([
    { key: "Mod-l", run: deleteLine },                 // Notepad++: borrar línea
    { key: "Mod-u", run: (v) => changeCase(v, false) }, // Notepad++: minúsculas
    { key: "Mod-Shift-u", run: (v) => changeCase(v, true) },
    { key: "Mod-Alt-d", run: insertDateTime },
    { key: "Alt-j", run: selectNextOccurrence },       // seleccionar la siguiente igual (varios cursores)
    { key: "Mod-Alt-Shift-j", run: selectSelectionMatches },
    // 1.9: copiar, cortar y pegar por el portapapeles de Windows (con reintentos):
    // el del navegador fallaba a ratos. Sin selección, copia o corta la línea entera.
    { key: "Mod-c", run: (v) => clipCopy(v, false) },
    { key: "Mod-x", run: (v) => clipCopy(v, true) },
    { key: "Mod-v", run: clipPaste },
    { key: "Shift-Insert", run: clipPaste },
  ]));
}

function clipCopy(v: EditorView, cut: boolean): boolean {
  const st = v.state;
  const sel = st.selection.ranges.filter((r) => !r.empty);
  let text: string;
  if (sel.length) {
    text = sel.map((r) => st.sliceDoc(r.from, r.to)).join("\n");
    if (cut && !st.readOnly) v.dispatch(st.replaceSelection(""), { userEvent: "delete.cut" });
  } else {
    const line = st.doc.lineAt(st.selection.main.head);
    text = line.text + "\n";
    if (cut && !st.readOnly) v.dispatch({ changes: { from: line.from, to: Math.min(st.doc.length, line.to + 1) }, userEvent: "delete.cut" });
  }
  writeClip(text).then((ok) => { if (!ok) toast("No se pudo copiar al portapapeles. Vuelve a intentarlo.", "error"); });
  return true;
}

function clipPaste(v: EditorView): boolean {
  if (v.state.readOnly) return false;
  readClip().then((t) => {
    if (t === null) return toast("No se pudo leer el portapapeles. Vuelve a intentarlo.", "error");
    if (!t) return;
    v.dispatch(v.state.replaceSelection(t.replace(/\r\n/g, "\n")), { userEvent: "input.paste", scrollIntoView: true });
  });
  return true;
}

/** Mostrar espacios y tabulaciones (y marcar los espacios al final). */
export function whitespaceExt(): Extension {
  return settings.showWhitespace ? [highlightWhitespace(), highlightTrailingWhitespace()] : [];
}

/** Ctrl + rueda del ratón: tamaño de letra. */
export function zoomWheel(): Extension {
  return EditorView.domEventHandlers({
    wheel(e) {
      if (!e.ctrlKey) return false;
      e.preventDefault();
      import("./commands").then(({ commands }) => commands.setFontSize(settings.fontSize + (e.deltaY < 0 ? 1 : -1)));
      return true;
    },
  });
}

/** Menú de clic derecho dentro del editor. */
export function editorMenu(v: EditorView, x: number, y: number) {
  const t = app.ws.active;
  const text = t instanceof TextTab ? t : null;
  const readonly = v.state.readOnly;
  const hasSel = v.state.selection.ranges.some((r) => !r.empty);
  const run = (fn: (v: EditorView) => boolean) => () => {
    fn(v);
    v.focus();
  };
  const copySel = () => v.state.selection.ranges.filter((r) => !r.empty).map((r) => v.state.sliceDoc(r.from, r.to)).join("\n");
  const items: MenuItem[] = [
    { label: "Deshacer", key: "Ctrl+Z", disabled: readonly, action: run(undo) },
    { label: "Rehacer", key: "Ctrl+Y", disabled: readonly, action: run(redo) },
    { separator: true, label: "" },
    { label: "Cortar", key: "Ctrl+X", disabled: readonly || !hasSel, action: () => {
      writeClip(copySel()).catch(() => {});
      v.dispatch(v.state.replaceSelection(""), { userEvent: "delete.cut" });
      v.focus();
    } },
    { label: "Copiar", key: "Ctrl+C", disabled: !hasSel, action: () => { writeClip(copySel()).catch(() => {}); v.focus(); } },
    { label: "Pegar", key: "Ctrl+V", disabled: readonly, action: async () => {
      try {
        const clip = await readClip();
        if (clip === null) throw new Error("clip");
        v.dispatch(v.state.replaceSelection(clip), { userEvent: "input.paste", scrollIntoView: true });
      } catch {
        toast("No se pudo leer el portapapeles: usa Ctrl+V");
      }
      v.focus();
    } },
    { label: "Seleccionar todo", key: "Ctrl+A", action: run(selectAll) },
    { separator: true, label: "" },
    { label: "Comentar / descomentar", key: "Ctrl+/", disabled: readonly, action: run(toggleComment) },
    { label: "Duplicar línea", key: "Mayús+Alt+↓", disabled: readonly, action: run(copyLineDown) },
    { label: "Borrar línea", key: "Ctrl+L", disabled: readonly, action: run(deleteLine) },
    { label: "Subir línea", key: "Alt+↑", disabled: readonly, action: run(moveLineUp) },
    { label: "Bajar línea", key: "Alt+↓", disabled: readonly, action: run(moveLineDown) },
    { label: "Unir líneas", disabled: readonly, action: run(joinLines) },
    { separator: true, label: "" },
    { label: "MAYÚSCULAS", key: "Ctrl+Mayús+U", disabled: readonly, action: run((w) => changeCase(w, true)) },
    { label: "minúsculas", key: "Ctrl+U", disabled: readonly, action: run((w) => changeCase(w, false)) },
    { label: "Insertar fecha y hora", key: "Ctrl+Alt+D", disabled: readonly, action: run(insertDateTime) },
    { label: "Convertir texto…", disabled: readonly, action: () => import("./transform").then((m) => m.transformMenu(x, y)) },
    // 2.1: como Notepad++.
    { label: "Marcar con color", items: [
      ...MARK_COLORS.map(([c, name], i) => ({ label: `Marcar con ${name.toLowerCase()}`, swatch: c, action: () => markWithStyle(v, i) })),
      { separator: true, label: "" },
      { label: "Quitar todos los colores", action: () => clearStyles(v) },
    ] },
    { label: "Poner / quitar marcador", key: "Ctrl+F2", action: run(toggleBookmark) },
    { label: "Preguntar a la IA sobre esto…", action: () => import("./aiprompt").then((m) => m.askAI({ what: `Revisar un texto o archivo (${text?.lang.label || "texto"})`, context: hasSel ? copySel() : v.state.doc.toString().slice(0, 6000) })) },
    { separator: true, label: "" },
    { label: "Buscar", key: "Ctrl+F", action: () => app.ws.openFind(false) },
    { label: "Reemplazar", key: "Ctrl+H", disabled: readonly, action: () => app.ws.openFind(true) },
    { label: "Buscar en las pestañas abiertas…", action: () => app.ws.searchOpenTabs() },
    { label: "Ir a la línea…", key: "Ctrl+G", action: () => app.ws.askGoToLine() },
    { separator: true, label: "" },
    { label: `${settings.showWhitespace ? "✓ " : ""}Mostrar espacios y tabulaciones`, action: () => import("./commands").then((m) => m.commands.toggleWhitespace()) },
    { label: `${settings.showEol ? "✓ " : ""}Mostrar el fin de línea (CR LF)`, action: () => toggleEol() },
  ];
  if (text && text.source.kind !== "untitled") {
    items.push({ label: text.source.kind === "remote" ? "Recargar desde el servidor" : "Recargar desde el disco", action: () => app.ws.reloadManual(text) });
  }
  items.push({ label: "Imprimir…", action: () => printText(text?.title() || "Drakode", v.state.doc.toString()) });
  contextMenu(x, y, items);
}

/** Imprime solo el texto (sin la interfaz). */
export function printText(title: string, text: string) {
  const f = document.createElement("iframe");
  f.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
  document.body.appendChild(f);
  const d = f.contentDocument!;
  d.open();
  d.write("<!doctype html><html><head><meta charset='utf-8'><title></title><style>body{margin:0}h1{font:600 12pt Segoe UI,sans-serif;margin:0 0 8pt}pre{font:9.5pt Consolas,monospace;white-space:pre-wrap;word-break:break-all;margin:0}</style></head><body><h1></h1><pre></pre></body></html>");
  d.close();
  d.title = title;
  d.querySelector("h1")!.textContent = title;
  d.querySelector("pre")!.textContent = text;
  setTimeout(() => {
    f.contentWindow?.focus();
    f.contentWindow?.print();
    setTimeout(() => f.remove(), 1000);
  }, 50);
}
